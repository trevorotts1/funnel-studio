"""F103: the Convert & Flow sign-in state, reported without any value.

The report carries the stored state (`linked`, `not_linked`, `needs_attention`), when it last
worked and its note, and never a token or any other value. When the sign-in is missing or dead,
the toolbox asks Skill 6's own auth entry (`tools/ghl_auth.py` in the pack) in its unattended
night mode for its plain instruction. No browser is started and no login form is opened.
"""
from __future__ import annotations

import re
from pathlib import Path
from typing import Any, Dict, Mapping, Optional

SIGNIN_STATES = ("linked", "not_linked", "needs_attention")
SNAPSHOT_FIELDS = ("state", "last_worked_at", "note")
TIME_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$")
UNATTENDED_ENV = "GHL_NIGHT_MODE"


class SignInError(Exception):
    """The sign-in state is not one the report can show without a value."""


def normalise_state(snapshot: Any) -> Dict[str, Any]:
    """Check a `convert_and_flow` snapshot: state, last_worked_at and note only, never a value."""
    if not isinstance(snapshot, Mapping):
        raise SignInError("the Convert & Flow sign-in state must be a record")
    extra = sorted(set(snapshot) - set(SNAPSHOT_FIELDS))
    if extra:
        raise SignInError("the Convert & Flow sign-in state must hold state, last_worked_at and note only")
    state = snapshot.get("state")
    if state not in SIGNIN_STATES:
        raise SignInError(f"the Convert & Flow sign-in state must be one of {', '.join(SIGNIN_STATES)}")
    last_worked_at = snapshot.get("last_worked_at")
    if last_worked_at is not None:
        if not isinstance(last_worked_at, str) or not TIME_RE.match(last_worked_at):
            raise SignInError("last_worked_at must be a UTC time or null")
    note = snapshot.get("note")
    if note is not None and not isinstance(note, str):
        raise SignInError("note must be text or null")
    return {"state": state, "last_worked_at": last_worked_at, "note": note}


def signin_report(snapshot: Any) -> Dict[str, Any]:
    """The state report without any value: state, linked, last_worked_at and note."""
    clean = normalise_state(snapshot)
    return {
        "state": clean["state"],
        "linked": clean["state"] == "linked",
        "last_worked_at": clean["last_worked_at"],
        "note": clean["note"],
    }


def _message_of(result: Any) -> str:
    if isinstance(result, Mapping):
        value = result.get("client_message")
    else:
        value = getattr(result, "client_message", None)
    return value.strip() if isinstance(value, str) else ""


def skill6_plain_instruction(pack: Any, *, out_path: Any, auth_env: Optional[Mapping[str, str]] = None,
                             seed_runner: Any = None, session: str = "funnel-studio-signin") -> str:
    """Skill 6's own plain instruction for a missing or dead sign-in, from its auth entry point.

    Skill 6's auth ladder is run in its unattended night mode, so the password/2FA fallback is
    never imported and no browser or login form is opened. For a dead token the caller passes
    the sign-in settings in `auth_env` and a `seed_runner` (the test seam Skill 6's own auth
    module exposes); for a missing token no token is passed and nothing is started.
    """
    module = pack.load_skill_module(6, "tools/ghl_auth.py")
    env = {str(k): str(v) for k, v in dict(auth_env or {}).items()}
    env[UNATTENDED_ENV] = "1"
    out = Path(out_path)
    out.parent.mkdir(parents=True, exist_ok=True)
    try:
        out.parent.chmod(0o700)
    except OSError:
        pass
    try:
        result = module.run(session, str(out), env, seed_runner=seed_runner)
    except Exception as exc:  # noqa: BLE001 - Skill 6's auth entry stopped
        raise SignInError("Skill 6's sign-in check stopped: " + type(exc).__name__) from None
    message = _message_of(result)
    if not message:
        raise SignInError("Skill 6 gave no plain sign-in instruction")
    return message
