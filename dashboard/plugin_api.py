"""Dashboard API for Everything Nothing.

Mounted by the backend at ``/api/plugins/everything-nothing/``. The desktop half
reaches it through ``ctx.rest`` (profile-routed, authenticated).

This router and the hooks in ``__init__.py`` can live in different
processes: a gateway serving several profiles runs a secondary profile's
plugin API in that profile's plugin host, while the profile's turns (and
their hooks) run in the gateway. So the endpoints read and write
``store.py``'s SQLite file, never the hook module's memory. The host imports
this file by path with no package, so both shared modules are loaded by path.
"""


import hashlib
import importlib.util
import sys
import time
from pathlib import Path

from fastapi import APIRouter, HTTPException, Query
from pydantic import BaseModel, StrictBool, StrictInt

router = APIRouter()


def _load_module(stem):
    path = Path(__file__).resolve().parents[1] / f"{stem}.py"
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


# Plain ``def`` handlers: SQLite is blocking I/O, so FastAPI runs them in a
# worker thread instead of on the event loop.


@router.get("/suggestion")
def get_suggestion(session_id: str = Query("")):
    """The session's pending suggestion, or, when the last attempt failed,
    the failure kind so the UI can say why."""
    return store.get(session_id)


@router.post("/dismiss")
def dismiss_suggestion(session_id: str = Query("")):
    if session_id:
        store.clear(session_id)
    return {"ok": True}


def _profile():
    from hermes_constants import get_hermes_home, profile_name_for_home

    return profile_name_for_home(get_hermes_home()) or "default"


def _check_profile(profile):
    if profile != _profile():
        raise HTTPException(409, "The active Hermes profile changed. Reopen the panel.")


@router.get("/settings")
def get_settings():
    from hermes_cli.config import load_config_readonly

    cfg = load_config_readonly()
    route = (cfg.get("auxiliary") or {}).get("next_prompt") or {}
    main = cfg.get("model") or {}
    if isinstance(main, str):
        main = {"default": main}
    return {
        "profile": _profile(),
        "settings": suggestions._get_settings(config=cfg),
        "model": route.get("model") or main.get("default") or main.get("model"),
        "provider": route.get("provider") or "auto",
    }


@router.get("/performance")
def get_performance():
    from hermes_cli.config import load_config_readonly

    config = load_config_readonly()
    compression = config.get("compression") or {}
    return {
        "profile": _profile(),
        "enabled": compression.get("enabled", True),
        "prune_at": compression.get("proactive_prune_tokens", 0),
        "protected_user_messages": compression.get("min_tail_user_messages", 1),
        "compaction": store.compaction_totals(),
    }


class SettingChange(BaseModel):
    profile: str
    key: str
    value: StrictBool | StrictInt | str


_CONCISION_CHOICES = ("Off", "Light", "Terse", "Fluff Eater")


@router.put("/settings")
def put_setting(change: SettingChange):
    from hermes_cli.plugins_state import save_plugin_setting

    _check_profile(change.profile)
    limits = {"max_context_messages": (2, 10), "cooldown_seconds": (0, 120)}
    flags = {"enabled", "local_fallback", "offer_follow_up_options", "local_explicit_choices"}
    key, value = change.key, change.value
    if key in flags:
        valid = type(value) is bool
    elif key in limits:
        low, high = limits[key]
        valid = type(value) is int and low <= value <= high
    elif key == "response_concision":
        valid = value in _CONCISION_CHOICES
    else:
        valid = False
    if not valid:
        raise HTTPException(422, "Invalid Everything Nothing setting.")
    try:
        save_plugin_setting("everything-nothing", (key,), value)
    except PermissionError:
        raise HTTPException(403, "Hermes manages this setting.") from None
    return get_settings()


class SuggestionTest(BaseModel):
    profile: str
    force_fallback: StrictBool = False


@router.post("/test-suggestion")
def test_suggestion(request: SuggestionTest):
    _check_profile(request.profile)
    from hermes_cli.config import load_config_readonly

    settings = suggestions._get_settings(config=load_config_readonly())
    llm = None
    if not request.force_fallback:
        # Same profile-scoped facade as ctx.llm, with the plugin's fixed identity.
        from agent.plugin_llm import PluginLlm

        llm = PluginLlm(plugin_id="everything-nothing")
    messages = [
        {"role": "user", "content": "Help me choose a drink for a short break."},
        {"role": "assistant", "content": "Would you prefer tea or coffee?"},
    ]
    start = time.perf_counter()
    result = suggestions._suggest(
        messages, settings, llm=llm, task=suggestions.AUX_TASK,
        force_fallback=request.force_fallback, test_model=True,
    )
    return {**result, "latency_ms": round((time.perf_counter() - start) * 1000, 2)}
