"""Everything Nothing: reply style, templates and composer suggestions.

The reply-style (Fluff Eater) half lives in the pre_llm_call hook; the
suggestion half ranks safe follow-up replies after each turn and serves them
to the Desktop composer through ``dashboard/plugin_api.py``. Both halves talk
through ``store.py`` because the hooks and the dashboard API can run in
different processes.
"""

from __future__ import annotations

import contextvars
import hashlib
import importlib.util
import json
import logging
import sys
import threading
import time
from pathlib import Path
from typing import Dict

logger = logging.getLogger(__name__)

_UI_PLATFORMS = frozenset({"", "desktop", "tui"})

# ── state ────────────────────────────────────────────────────────────────

def _load_module(stem):
    path = Path(__file__).resolve().with_name(f"{stem}.py")
    name = f"everything_nothing_{stem}_" + hashlib.sha256(str(path).encode("utf-8")).hexdigest()[:12]
    module = sys.modules.get(name)
    if module is None:
        spec = importlib.util.spec_from_file_location(name, path)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        sys.modules[name] = module
    return module


store = _load_module("store")
suggestions = _load_module("suggestions")

# session_id → turn counter, bumped when the user sends a message. A
# generator launched for an older turn must not publish over a newer one.
# Per process is enough: a session's pre and post hooks run in the same one.
_turn_seq: Dict[str, int] = {}
_last_suggestion_time: Dict[str, float] = {}
_lock = threading.Lock()
_llm_task = None
_ctx = None


# Fluff Eater levels, keyed by the string values the config schema offers.
# The legacy numeric form (0-3) is also accepted for old profiles.
_CONCISION = {
    "Light": "Lead with the answer. Remove filler, repeated points, and ceremonial intros. Use normal sentences.",
    "Terse": "Use short, direct sentences or bullets. Omit routine process detail and repeated conclusions.",
    "Fluff Eater": "Use compact phrases and familiar abbreviations. Drop filler and optional articles wherever clarity survives.",
}
_CONCISION_BY_NUMBER = {1: "Light", 2: "Terse", 3: "Fluff Eater"}
_CONCISION_GUARD = (
    "Keep every material fact, caveat, and requested detail. Preserve code, commands, quotations, "
    "and error strings exactly. Use full language for warnings, approvals, and complex steps. "
    "An explicit user request for a different style or level of detail takes precedence."
)


# ── persistence ──────────────────────────────────────────────────────────

def _import_legacy_store(ctx) -> None:
    """0.3.0 kept suggestions in ``suggestions.json`` under ``ctx.state.data_dir``,
    a path the REST half cannot derive. Move what is still pending into the
    store once, then set the file aside so a dismissed one never comes back."""
    try:
        legacy = Path(ctx.state.data_dir) / "suggestions.json"
    except Exception:
        return
    if not legacy.is_file():
        return
    try:
        entries = json.loads(legacy.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        logger.warning("everything-nothing: ignoring unreadable %s: %s", legacy, exc)
        entries = {}
    imported = store.import_legacy(entries) if isinstance(entries, dict) else 0
    try:
        legacy.replace(legacy.with_name("suggestions.json.migrated"))
    except OSError as exc:
        logger.warning("everything-nothing: could not set %s aside: %s", legacy, exc)
        return
    logger.info("everything-nothing: moved %d saved suggestion(s) to %s", imported, store.DB_FILE)


def clear_suggestion(session_id: str) -> None:
    """Drop a session's suggestion and failure note (used, dismissed, or superseded)."""
    store.clear(session_id)


def _generate_suggestion(session_id: str, seq: int, messages: list, settings: dict) -> None:
    outcome = suggestions._suggest(messages, settings, llm=getattr(_ctx, "llm", None), task=_llm_task)
    ranked, failure = outcome["options"], outcome["failure"]

    # Under the lock, so the user's next message (pre_llm_call) cannot slip
    # between the staleness check and the write.
    with _lock:
        if _turn_seq.get(session_id, 0) != seq:
            return  # the user already moved on; this suggestion is stale
        if not ranked:
            if failure:
                store.put_failure(session_id, failure)
            else:
                store.clear(session_id)
            return
        suggestion = store.put_suggestion(session_id, ranked[0], ranked[1:])
        if suggestion is None:
            return
        _last_suggestion_time[session_id] = suggestion["timestamp"]
    logger.info("everything-nothing: stored suggestion for session %s", session_id)


# ── hooks ────────────────────────────────────────────────────────────────

def _on_pre_llm_call(**kwargs) -> dict | None:
    """Clear stale suggestions and apply the profile's optional reply style."""
    session_id = kwargs.get("session_id") or ""
    if not session_id:
        return
    with _lock:
        _turn_seq[session_id] = _turn_seq.get(session_id, 0) + 1
        store.clear(session_id)
    if kwargs.get("parent_session_id") or kwargs.get("platform") not in _UI_PLATFORMS:
        return None
    level = suggestions._get_settings(_ctx).get("response_concision", "Off")
    if isinstance(level, int):  # legacy numeric form: 0 off, 1 light, 2 terse, 3 Fluff Eater
        level = _CONCISION_BY_NUMBER.get(level, "Off")
    guidance = _CONCISION.get(level) if isinstance(level, str) else None
    if guidance:
        return {"context": f"Everything Nothing reply style: {guidance} {_CONCISION_GUARD}"}
    return None


def _on_post_llm_call(**kwargs) -> None:
    """Fired once per completed turn (agent/turn_finalizer.py)."""
    settings = suggestions._get_settings(_ctx)
    if not settings["enabled"]:
        return
    session_id = kwargs.get("session_id") or ""
    messages = kwargs.get("conversation_history") or []
    if not session_id or len(messages) < 2:
        return
    # Only surfaces that render the suggestion; messaging turns (Telegram, …)
    # would spend an LLM call on a suggestion nobody can see.
    if (kwargs.get("platform") or "") not in _UI_PLATFORMS:
        return
    if time.time() - _last_suggestion_time.get(session_id, 0) < settings["cooldown_seconds"]:
        return
    with _lock:
        seq = _turn_seq.get(session_id, 0)
    # The worker must inherit this profile's secret/home scope, or ctx.llm
    # fails with UnscopedSecretError.
    _spawn(_generate_suggestion, session_id, seq, list(messages), settings)


def _spawn(target, *args) -> None:
    try:
        from agent.memory_provider import spawn_context_thread
    except ImportError:  # older hosts: same thing by hand
        ctx_copy = contextvars.copy_context()
        threading.Thread(target=ctx_copy.run, args=(target, *args), daemon=True).start()
        return
    spawn_context_thread(target, name="everything-nothing", args=args).start()


def _on_post_compaction(**event) -> None:
    """Observe Hermes' committed compactions without copying conversation data."""
    before, after = event.get("before_tokens"), event.get("after_tokens")
    reclaimed = max(0, before - after) if type(before) is int and type(after) is int else None
    store.record_compaction(reclaimed, proactive=event.get("reason") == "proactive_prune")


# ── registration ─────────────────────────────────────────────────────────

def register(ctx):
    global _ctx, _llm_task
    _ctx = ctx
    _import_legacy_store(ctx)  # register() runs in the owning profile's home scope
    # Own auxiliary slot: runs on the main model by default, but the user can
    # point `auxiliary.next_prompt` at a cheaper/faster model.
    try:
        ctx.register_auxiliary_task(
            suggestions.AUX_TASK,
            display_name="Next Prompt",
            description="Ranks safe replies shown below the composer.",
        )
        _llm_task = suggestions.AUX_TASK
    except (AttributeError, ValueError):
        _llm_task = None  # older host: plain main-model call
    ctx.register_hook("pre_llm_call", _on_pre_llm_call)
    ctx.register_hook("post_llm_call", _on_post_llm_call)
    try:
        ctx.register_hook("post_compaction", _on_post_compaction)
    except (ValueError, KeyError):
        logger.debug("everything-nothing: this Hermes version does not expose compaction metrics")
    logger.info("everything-nothing: registered (%d saved suggestion(s) in %s)", store.count(), store.DB_FILE)
