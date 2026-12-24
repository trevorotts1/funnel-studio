"""F95: the one Python function entry for a light engine command.

A click in the editor or a number read reaches this function.  It holds no
funnel rule: it finds the pinned engine in the unpacked pack, opens the
engine's own store over the cloud connection for one company, and hands the
engine's Command to the engine's own dispatcher.  The command, its action and
its inputs are not interpreted here.
"""
from __future__ import annotations

import json
import os
import sys
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler
from pathlib import Path
from typing import Any, Callable, Mapping, Optional

_REPO_ROOT = Path(__file__).resolve().parents[2]
if (_REPO_ROOT / "engine").is_dir() and str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))

from engine import fetch_pack  # noqa: E402
from engine.host.approvals import cloud_approvals_module  # noqa: E402
from engine.host.compose import EngineHost, NeedsSandbox, company_files, composed_dispatcher, queue_for_sandbox  # noqa: E402

PACK_DIR_ENV = "UFA_PACK_ROOT"
DSN_ENV = "UFA_WORKER_DB_URL"
TICK_ACTION = "engine.tick"  # the app's keeper is the one clock; this is what it asks for
HAND_OVER_ACTION = "engine.hand_over"  # the app's door asks for it when the company goes back to its box (F116)
_CACHED_PACK_ROOT: Optional[Path] = None


class EngineEntryError(Exception):
    """The function could not reach the pinned engine or the cloud store."""


def pack_root(root: Optional[os.PathLike | str] = None) -> Path:
    """The unpacked pack folder: UFA_PACK_ROOT when set, else the pinned pack fetched outside the repository."""
    global _CACHED_PACK_ROOT
    if root is not None:
        candidate = Path(root)
        if not (candidate / "86-ultimate-funnel-ai").is_dir():
            raise EngineEntryError("the pack folder has no 86-ultimate-funnel-ai folder")
        return candidate
    env_root = os.environ.get(PACK_DIR_ENV)
    if env_root:
        candidate = Path(env_root)
        if not (candidate / "86-ultimate-funnel-ai").is_dir():
            raise EngineEntryError(f"{PACK_DIR_ENV} does not point at an unpacked pack")
        return candidate
    if _CACHED_PACK_ROOT is not None and _CACHED_PACK_ROOT.is_dir():
        return _CACHED_PACK_ROOT
    result = fetch_pack.ensure_pack(source=os.environ.get("UFA_PACK_SOURCE"))
    _CACHED_PACK_ROOT = Path(result["root"])
    return _CACHED_PACK_ROOT


def engine_imports(root: Optional[os.PathLike | str] = None):
    """Import the pinned engine's dispatcher and store from the unpacked pack."""
    pack = pack_root(root)
    engine_dir = pack / "86-ultimate-funnel-ai"
    if str(engine_dir) not in sys.path:
        sys.path.insert(0, str(engine_dir))
    try:
        from ufa.campaign.commands import Dispatcher  # type: ignore
        from ufa.core.store import Store  # type: ignore
    except ImportError as exc:
        raise EngineEntryError(f"the pinned engine could not be imported from the pack: {type(exc).__name__}") from None
    return Dispatcher, Store


def make_dispatcher(*, pack_root_path: Optional[os.PathLike | str] = None, dsn: Optional[str] = None,
                    company_id: Optional[str] = None, host: Any = None, modules: Any = (),
                    now: Optional[Callable[[], Any]] = None, dispatcher_kwargs: Optional[Mapping[str, Any]] = None):
    """Build the pinned engine's dispatcher over the cloud store connection for one company."""
    Dispatcher, Store = engine_imports(pack_root_path)
    clock = now or (lambda: datetime.now(timezone.utc))
    if host is None:  # the CloudStoreHost of one company, with its files
        host = EngineHost(dsn=dsn if dsn is not None else os.environ.get(DSN_ENV), company_id=company_id, files=company_files())
    settings = dict(dispatcher_kwargs or {})
    module_list = list(modules)
    if not module_list and not settings:
        dispatcher = composed_dispatcher(host, clock)
        if dispatcher is not None:
            return dispatcher
    store = Store(host=host, now=clock)
    # The app-on cloud host answers approvals with the one Funnel Studio record, replacing the box's CC child.
    inner = next((module for module in module_list if getattr(module, "module", None) == "approvals"), None)
    bridge = cloud_approvals_module(host, now=clock, inner=inner)
    if bridge is not None:
        module_list = [module for module in module_list if module is not inner] + [bridge]
        for module in module_list:
            if getattr(getattr(module, "approvals", None), "module", None) == "approvals":
                module.approvals = bridge
        authority = settings.get("authority")
        if authority is not None and hasattr(authority, "approvals"):
            authority.approvals = bridge
    return Dispatcher(store, clock, host=host, modules=module_list, **settings)


def handle_command(payload: Any, *, dispatcher_factory: Optional[Callable[[], Any]] = None,
                   pack_root_path: Optional[os.PathLike | str] = None, dsn: Optional[str] = None,
                   host: Any = None, modules: Any = (), now: Optional[Callable[[], Any]] = None) -> dict:
    """Hand one engine Command to the engine's dispatcher and return its Result; the tick answers what it ran."""
    wrapper = payload if isinstance(payload, Mapping) else None
    command = wrapper.get("command") if wrapper is not None and isinstance(wrapper.get("command"), Mapping) else payload
    if not isinstance(command, Mapping):
        return {"ok": False, "error": "the request must be an engine Command object"}
    client_id = command.get("client_id")
    if not isinstance(client_id, str) or not client_id.strip() or not isinstance(command.get("action"), str) or not command.get("action"):
        return {"ok": False, "error": "the command must name a client_id and an action"}
    if wrapper is not None and wrapper.get("company_id") is not None and wrapper.get("company_id") != client_id:
        return {"ok": False, "error": "the request company_id does not match the command's client_id"}
    try:
        if dispatcher_factory is not None:
            dispatcher = dispatcher_factory()
        else:
            dispatcher = make_dispatcher(
                pack_root_path=pack_root_path, dsn=dsn, company_id=client_id, host=host, modules=modules, now=now,
            )
    except EngineEntryError as exc:
        return {"ok": False, "error": str(exc)}
    except Exception as exc:  # a missing pack or connection never prints a secret or an internal value
        return {"ok": False, "error": f"the engine could not be started: {type(exc).__name__}"}
    try:
        if command["action"] == TICK_ACTION:
            dispatcher.host.composed = False  # timed work never becomes a heavy job: what is not here is simply not known
            return {"ok": True, "summary": dispatcher.engine.scheduler.tick(client_id)}
        if command["action"] == HAND_OVER_ACTION:
            return hand_over(dispatcher, client_id, command["inputs"]["move_file"])
        result = dispatcher.submit(dict(command))
    except NeedsSandbox:
        result = queue_for_sandbox(dispatcher, command)
    except Exception as exc:  # the engine's own refusal or contract failure is reported plainly
        return {"ok": False, "error": f"the engine refused the command: {type(exc).__name__}"}
    if not isinstance(result, dict):
        return {"ok": False, "error": "the engine returned no Result"}
    return result


def hand_over(dispatcher: Any, client_id: str, move_file: Mapping[str, Any]) -> dict:
    """The engine gives up every campaign of the file, or says why not; nothing is changed by a no."""
    from ufa.core.contracts.interfaces import Refusal  # type: ignore

    if move_file["company_id"] != client_id:
        return {"ok": False, "error": "the move file names another company"}
    try:
        dispatcher.engine.move.hand_over(move_file)
    except Refusal as why:
        return {"state": "refused", "message": str(why)}
    return {"state": "done"}


def _json_response(result: Mapping[str, Any]) -> tuple[int, bytes]:
    status = 400 if result.get("ok") is False else 200
    body = json.dumps(result, sort_keys=True, ensure_ascii=False).encode("utf-8")
    return status, body


def make_app(*, dispatcher_factory: Optional[Callable[[], Any]] = None,
             pack_root_path: Optional[os.PathLike | str] = None, dsn: Optional[str] = None,
             host: Any = None, modules: Any = (), now: Optional[Callable[[], Any]] = None):
    """A WSGI entry for hosts that mount this module as a WSGI application."""

    def app(environ: dict, start_response: Callable):
        method = str(environ.get("REQUEST_METHOD", "GET")).upper()
        if method != "POST":
            status, body = _json_response({"ok": False, "error": "POST only"})
            status = 405
        else:
            try:
                length = int(environ.get("CONTENT_LENGTH") or 0)
            except ValueError:
                length = -1
            raw = environ.get("wsgi.input").read(length) if length > 0 else b""
            if length < 0:
                status, body = _json_response({"ok": False, "error": "bad Content-Length"})
            else:
                try:
                    payload = json.loads(raw.decode("utf-8")) if raw else None
                except (UnicodeDecodeError, ValueError):
                    payload = None
                if payload is None:
                    status, body = _json_response({"ok": False, "error": "the request body must be JSON"})
                else:
                    result = handle_command(
                        payload, dispatcher_factory=dispatcher_factory, pack_root_path=pack_root_path,
                        dsn=dsn, host=host, modules=modules, now=now,
                    )
                    status, body = _json_response(result)
        reason = {200: "OK", 400: "Bad Request", 405: "Method Not Allowed"}.get(status, "Error")
        start_response(f"{status} {reason}", [
            ("Content-Type", "application/json; charset=utf-8"),
            ("Content-Length", str(len(body))),
            ("Cache-Control", "no-store"),
        ])
        return [body]

    return app


app = make_app()


class handler(BaseHTTPRequestHandler):
    """The classic Vercel Python function entry: one POST of an engine Command."""

    def log_message(self, format: str, *args: Any) -> None:  # request lines may carry company facts
        return

    def _answer(self, status: int, body: bytes) -> None:
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:
        status, body = _json_response({"ok": False, "error": "POST only"})
        self._answer(405, body)

    def do_POST(self) -> None:
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = -1
        raw = self.rfile.read(length) if length > 0 else b""
        if length < 0:
            status, body = _json_response({"ok": False, "error": "bad Content-Length"})
            self._answer(status, body)
            return
        try:
            payload = json.loads(raw.decode("utf-8")) if raw else None
        except (UnicodeDecodeError, ValueError):
            payload = None
        if payload is None:
            status, body = _json_response({"ok": False, "error": "the request body must be JSON"})
        else:
            status, body = _json_response(handle_command(payload))
        self._answer(status, body)
