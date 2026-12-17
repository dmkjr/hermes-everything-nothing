// Behaviour of the Desktop half (desktop/plugin.js) against a stub SDK.
// Run: node --test tests/frontend/
//
import assert from 'node:assert'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

import { contribution, expand, find, loadPlugin, makeCtx, mount, PLUGIN_SOURCE, resetCalls, serve, sleep, textOf, view } from './harness.mjs'
import { calls, host, queries, server } from './stubs/sdk.mjs'
const plugin = await loadPlugin()

// Source without comments: the DOM rule test checks code, not prose.
const CODE = PLUGIN_SOURCE.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')

/** One test's registration: a fresh ctx plus its composer strip. */
function wire() {
  resetCalls()
  server.clear()
  const ctx = makeCtx()
  plugin.register(ctx)
  return { ctx, strip: contribution(ctx, 'composer.underside') }
}

let stamp = 0
const suggestion = (sessionId, alternatives = []) => ({ session_id: sessionId, text: `Sigue con ${sessionId}`, alternatives, timestamp: ++stamp })
const note = (sessionId, kind) => ({ session_id: sessionId, kind: kind, message: 'boom', timestamp: ++stamp })

const composer = ctx => mount(ctx)
const button = (ctx, label) => find(composer(ctx).tree, n => n.type === 'button' && n.props['aria-label'] === label)
const preview = ctx => button(ctx, 'useLabel')?.props.children ?? null

test('only imports the SDK, react and react/jsx-runtime', () => {
  const imports = [...PLUGIN_SOURCE.matchAll(/^import .* from '([^']+)'/gm)].map(m => m[1])
  assert.deepEqual(imports, ['@hermes/plugin-sdk', 'react', 'react/jsx-runtime'])
})

test('uses only SDK contributions and leaves app markup and keyboard events alone', () => {
  for (const banned of ['window.', 'document.', 'querySelector', '.closest(', 'data-slot', 'addEventListener',
    'setAttribute', 'dispatchEvent', 'CustomEvent', 'localStorage', 'hermes:composer', 'innerHTML', 'ArrowRight']) {
    assert.ok(!CODE.includes(banned), `plugin.js must not use ${banned}`)
  }
})

test('ships opt-in and contributes to composer.underside', () => {
  const ctx = makeCtx()
  plugin.register(ctx)
  assert.equal(plugin.id, 'everything-nothing')
  assert.equal(plugin.defaultEnabled, false)
  assert.ok(ctx.contributions.some(c => c.area === 'composer.underside'))
})

test('strip preview follows the focused chat', () => {
  const { ctx } = wire()
  view('A')
  serve('A', suggestion('A'))
  serve('B', suggestion('B', ['B alternativa']))
  assert.equal(preview(ctx), 'Sigue con A')
  assert.equal(queries.last.queryKey.join('|'), 'everything-nothing|suggestion|A')
  assert.equal(button(ctx, 'next'), null)
  view('B')
  assert.equal(preview(ctx), 'Sigue con B')
  assert.ok(textOf(composer(ctx).tree).includes('1/2'))
  view('A')
  assert.equal(preview(ctx), 'Sigue con A')
})

test('polls fast while a chat is fresh and slows down once it has settled', () => {
  const { ctx } = wire()
  view('A')
  serve('A', suggestion('A'))
  composer(ctx)
  assert.equal(queries.last.refetchOnMount, 'always')
  assert.equal(queries.last.retry, false)
  assert.equal(typeof queries.last.refetchInterval, 'function')
  assert.equal(queries.last.refetchInterval(), 2000, 'just finished a turn: poll every 2s')
  queries.last.refetchInterval()
  assert.equal(queries.last.refetchInterval(), 2000)
  // Polling never goes on when the chat is mid-turn.
  view('A', true)
  composer(ctx)
  assert.equal(queries.last.enabled, false)
})

test('a turn in this chat makes the previous fetch stale', () => {
  const { ctx } = wire()
  view('A')
  serve('A', suggestion('A'))
  assert.equal(preview(ctx), 'Sigue con A')
  view('A', true)
  composer(ctx)                        // the strip records when this chat was seen working
  view('A', false)
  server.set('A', { data: { suggestion: suggestion('A'), error: null }, dataUpdatedAt: 1000, error: null })
  assert.equal(composer(ctx).tree, null, 'a reply fetched before the turn is not shown')
  serve('A', suggestion('A'))          // a fresh answer arrives
  assert.equal(preview(ctx), 'Sigue con A')
})

test('a suggestion for another session is never shown', () => {
  const { ctx } = wire()
  view('A')
  serve('A', null)
  serve('B', suggestion('B'))
  assert.equal(composer(ctx).tree, null)
  assert.equal(preview(ctx), null)
})

test('strip controls wrap and the registered shortcut inserts the selected option once', async () => {
  const { ctx } = wire()
  view('A')
  serve('A', suggestion('A', ['second', 'third']))
  button(ctx, 'previous').props.onClick()
  assert.equal(preview(ctx), 'third')
  button(ctx, 'next').props.onClick()
  assert.equal(preview(ctx), 'Sigue con A')
  button(ctx, 'next').props.onClick()
  assert.equal(preview(ctx), 'second')
  const use = contribution(ctx, 'keybinds').data.run
  use()
  use()
  await sleep(0)
  assert.deepEqual(calls.insert, ['second'])
  assert.equal(composer(ctx).tree, null)
})

test('stale strip actions cannot insert into another chat or dismiss its suggestion', () => {
  const { ctx } = wire()
  view('A')
  serve('A', suggestion('A'))
  const accept = button(ctx, 'useLabel').props.onClick
  const dismiss = button(ctx, 'dismiss').props.onClick
  view('B')
  serve('B', suggestion('B'))
  composer(ctx)
  accept()
  dismiss()
  assert.deepEqual(calls.insert, [])
  assert.equal(preview(ctx), 'Sigue con B')
})

test('strip buttons insert or dismiss without sending', async () => {
  const { ctx } = wire()
  view('A')
  serve('A', suggestion('A'))
  button(ctx, 'useLabel').props.onClick()
  await sleep(0)
  assert.deepEqual(calls.insert, ['Sigue con A'])
  serve('A', suggestion('A'))
  button(ctx, 'dismiss').props.onClick()
  assert.equal(composer(ctx).tree, null)
  assert.equal(calls.insert.length, 1)
})

test('a legacy row without ranked choices stays hidden', () => {
  const { ctx } = wire()
  view('A')
  serve('A', { text: 'legacy', timestamp: 1 })
  assert.equal(composer(ctx).tree, null)
})

test('a failed generation shows a muted note that names the cause', () => {
  const { ctx } = wire()
  view('A')
  serve('A', null, note('A', 'auth'))
  const tree = composer(ctx).tree
  assert.equal(textOf(tree), 'failure.auth')
  assert.ok(find(tree, n => n.props?.role === 'status'), 'the note is announced as a status')
  assert.ok(find(tree, n => n.props?.className?.includes('text-(--ui-text-tertiary)')), 'the note is muted')
  assert.ok(find(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'dismiss'), 'the note is dismissible')
  assert.equal(preview(ctx), null, 'a failure never shows a reply')
})

test('an unknown failure kind falls back to the generic note', () => {
  const { ctx } = wire()
  view('A')
  serve('A', null, { session_id: 'A', kind: 'weird', timestamp: 1 })
  assert.equal(textOf(composer(ctx).tree), 'failure.other')
})

test('the failure note can be dismissed and stays dismissed', () => {
  const { ctx } = wire()
  view('A')
  serve('A', null, note('A', 'timeout'))
  const noteButton = find(composer(ctx).tree, n => n.type === 'button')
  noteButton.props.onClick()
  assert.ok(ctx.restCalls.some(([path, method]) => path.startsWith('/dismiss') && method === 'POST'), 'the dismiss is recorded on the backend')
  assert.equal(composer(ctx).tree, null, 'the note is gone for good')
})

test('a suggestion wins over a failure note', () => {
  const { ctx } = wire()
  view('A')
  serve('A', null, note('A', 'timeout'))
  composer(ctx)
  serve('A', suggestion('A'), note('A', 'timeout'))  // a late success beats the old failure
  assert.equal(preview(ctx), 'Sigue con A')
  assert.ok(!find(composer(ctx).tree, n => n.props?.role === 'status'), 'no failure note while a preview is showing')
})

test('a failure for another session is never shown', () => {
  const { ctx } = wire()
  view('A')
  serve('A', null, null)
  serve('B', null, note('B', 'other'))
  assert.equal(composer(ctx).tree, null)
})

test('the failure note is hidden while the chat works', () => {
  const { ctx } = wire()
  view('A')
  serve('A', null, note('A', 'rate_limit'))
  assert.ok(composer(ctx).tree)
  view('A', true)  // this chat is mid-turn
  assert.equal(composer(ctx).tree, null)
  view('A', false)
  serve('A', null, note('A', 'timeout'))  // a fresh fetch after the turn
  assert.ok(composer(ctx).tree)
})

test('registers a rebindable keybind and palette commands', () => {
  const { ctx } = wire()
  const keybind = ctx.contributions.find(c => c.area === 'keybinds')
  const palette = ctx.contributions.filter(c => c.area === 'palette')
  assert.ok(keybind?.data?.defaults, 'the keybind ships a default chord')
  assert.equal(keybind.data.category, 'composer')
  assert.equal(palette.length, 2)
  assert.ok(palette.every(c => typeof c.data.label === 'string' && typeof c.data.run === 'function'))
  assert.ok(palette.some(c => typeof c.data.detail === 'function'))
})

test('the keybind default does not collide with a built-in desktop binding', () => {
  const dir = '/Users/dmkjr/.hermes/hermes-agent/apps/desktop/src/lib/keybinds'
  const builtins = ['actions.ts', 'combo.ts', 'composer-focus-keys.ts', 'approval-keys.ts', 'handled-keys.ts']
    .map(name => readFileSync(join(dir, name), 'utf8'))
    .join('\n')
  assert.ok(!builtins.includes('mod+shift+y'), 'the plugin would shadow a built-in desktop binding')
  assert.ok(builtins.includes('mod+shift'), 'the desktop does use mod+shift chords, so the choice is deliberate')
})

test('the palette previews and uses the shown suggestion', async () => {
  const { ctx } = wire()
  view('A')
  serve('A', suggestion('A', ['Pregunta por el informe']))
  composer(ctx)
  const use = ctx.contributions.find(c => c.area === 'palette' && c.data.id === 'everything-nothing.use')
  assert.equal(use.data.label, 'useLabel')
  assert.equal(use.data.detail(), 'Sigue con A', 'the palette row previews what is shown')
  use.data.run()
  await sleep(0)
  assert.deepEqual(calls.insert, ['Sigue con A'])
  assert.ok(ctx.restCalls.some(([path, method]) => path.startsWith('/dismiss') && method === 'POST'), 'using it clears the backend row')
  assert.equal(composer(ctx).tree, null, 'the preview is gone once used')
})

test('the palette falls back to the clipboard when the host cannot insert', async () => {
  const { ctx } = wire()
  view('A')
  serve('A', suggestion('A'))
  composer(ctx)
  const hooks = host.composer
  delete host.composer
  ctx.contributions.find(c => c.area === 'palette' && c.data.id === 'everything-nothing.use').data.run()
  await sleep(0)
  assert.deepEqual(calls.clip, ['Sigue con A'])
  assert.deepEqual(calls.notify, [{ kind: 'info', message: 'copied' }])
  host.composer = hooks
})

test('palette dismiss clears the visible preview through the backend', () => {
  const { ctx } = wire()
  view('A')
  serve('A', suggestion('A'))
  composer(ctx)
  ctx.contributions.find(c => c.area === 'palette' && c.data.id === 'everything-nothing.dismiss').data.run()
  assert.ok(ctx.restCalls.some(([path, method]) => path.startsWith('/dismiss') && method === 'POST'), 'the dismiss is recorded on the backend')
  assert.equal(composer(ctx).tree, null, 'the preview is gone for good')
})

test('the keybind never acts on another chat’s suggestion', () => {
  const { ctx } = wire()
  view('A')
  serve('A', null)
  serve('B', suggestion('B'))
  ctx.contributions.find(c => c.area === 'keybinds').data.run()
  assert.equal(calls.insert.length, 0)
  assert.deepEqual(calls.notify, [{ kind: 'info', message: 'nothingToUse' }], 'it says there is nothing to use')
})

test('the keybind does nothing while the chat works, or with no suggestion', () => {
  const { ctx } = wire()
  view('A')
  serve('A', suggestion('A'))
  view('A', true)
  ctx.contributions.find(c => c.area === 'keybinds').data.run()
  assert.equal(calls.insert.length, 0)
  view('A', false)
  serve('A', null)
  ctx.contributions.find(c => c.area === 'keybinds').data.run()
  assert.equal(calls.insert.length, 0)
})

test('the keybind ignores a failure note', () => {
  const { ctx } = wire()
  view('A')
  serve('A', null, note('A', 'auth'))
  composer(ctx)
  ctx.contributions.find(c => c.area === 'keybinds').data.run()
  assert.equal(calls.insert.length, 0)
  assert.equal(calls.clip.length, 0)
})

