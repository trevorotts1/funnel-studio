"""F100 — one turn entry (engine/api/turn.py).

The Python function entry for one turn of the app's own agent: the runner (or
the Vercel function once F98's keeper runs turn jobs) calls `handler(request,
deps)` with the stored turn's request and the connected dependencies:

    request   company_id, chat_id, turn_id, owner_message, pack_dir, and the
              optional run_id, working_mode, header_line, campaign, notes,
              conversation, max_commands, max_model_calls, max_tokens
    deps      model (F99 ModelConnections), engine (the F95 registry/dispatcher
              bridge), emit (chat event sink), and optionally state_store,
              queue_long_work, clock; when none are given,
              engine/host/compose.py makes them from the request

This entry holds no funnel rule: the instruction text, the tool list and every
command come from the pack and the engine.  It returns the turn outcome for the
keeper's job row: done, waiting (owner, model or approval), or failed, always
as a plain JSON object.  A missing or unreadable pack returns a failed outcome
in plain words; a request that cannot be read never reaches a model or a
command.
"""
from __future__ import annotations

import os
from typing import Any, Dict, Mapping, Optional

from engine.api.command import EngineEntryError, pack_root
from engine.host.compose import build_turn_deps
from engine.host.conductor import Conductor, ConductorError, MemoryTurnStateStore

REQUIRED_DEPS = ("model", "engine", "emit")
OPTIONAL_DEPS = ("state_store", "queue_long_work", "clock")
ALLOWED_DEPS = REQUIRED_DEPS + OPTIONAL_DEPS
PACK_DIR_ENV = "UFA_PACK_ROOT"

# In-memory stand-in so two calls in one warm process can resume a turn; the
# runner passes F95's durable state store for restarts between processes.
_STAND_IN_STATE_STORE = MemoryTurnStateStore()


class TurnEntryError(Exception):
    """The turn entry was called without its connected dependencies."""


def _failed_outcome(reason: str, request: Any) -> Dict[str, Any]:
    def text(key: str) -> Optional[str]:
        value = request.get(key) if isinstance(request, Mapping) else None
        return value if isinstance(value, str) else None

    return {
        "state": "failed",
        "waiting_on": None,
        "reason": reason,
        "turn_id": text("turn_id") or text("job_id"),
        "company_id": text("company_id"),
        "chat_id": text("chat_id"),
        "commands_run": 0,
        "approval_id": None,
        "question_id": None,
        "choices": None,
        "long_job_id": None,
        "final_text": None,
    }


def handler(request: Mapping[str, Any], deps: Optional[Mapping[str, Any]] = None) -> Dict[str, Any]:
    """Run one turn of the app's own agent and return its outcome."""
    payload: Any = dict(request) if isinstance(request, Mapping) else request
    if deps is None:
        try:
            deps = build_turn_deps(request)
            payload["pack_dir"] = str(pack_root())
        except (ConductorError, EngineEntryError) as error:
            raise TurnEntryError(str(error)) from None
    if not isinstance(deps, Mapping):
        raise TurnEntryError("the turn entry needs its model, engine and event sink connected")
    extra = sorted(key for key in deps if key not in ALLOWED_DEPS)
    if extra:
        raise TurnEntryError(f"the turn entry has no dependency named {extra[0]!r}")
    missing = [key for key in REQUIRED_DEPS if key not in deps]
    if missing:
        raise TurnEntryError(f"the turn entry is missing {missing[0]!r}")

    if isinstance(payload, dict) and not payload.get("pack_dir"):
        pack_dir = os.environ.get(PACK_DIR_ENV)
        if pack_dir:
            payload["pack_dir"] = pack_dir

    kwargs = {key: deps[key] for key in ALLOWED_DEPS if key in deps}
    kwargs.setdefault("state_store", _STAND_IN_STATE_STORE)
    try:
        return Conductor(**kwargs).run_turn(payload)
    except ConductorError as error:
        return _failed_outcome(str(error), payload)
