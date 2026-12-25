"""The engine's one address in the cloud app: POST /api/engine, for this app's own server only.

scripts/prepare-engine.mjs puts the engine's code and the pinned pack in api/_engine at build time.
The body is { op, company_id, ... }; every answer is JSON, and only a crash is logged: its kind and place, never its words.
"""
from __future__ import annotations

import hmac
import json
import os
import sys
from http.server import BaseHTTPRequestHandler
from pathlib import Path

ENGINE_DIR = Path(__file__).resolve().parent / "_engine"
os.environ["UFA_PACK_ROOT"] = str(ENGINE_DIR / "pack")
if str(ENGINE_DIR) not in sys.path:
    sys.path.insert(0, str(ENGINE_DIR))

NOT_FOR_THE_TURN = ("op", "pack_dir")


class BadRequest(Exception):
    """The body does not say what this address needs."""


def _command(company_id, body):
    from engine.api.command import handle_command

    result = handle_command({"company_id": company_id, "command": body.get("command")})
    if result.get("ok") is False:
        raise BadRequest(result["error"])
    return result


def _turn(company_id, body):
    from engine.api.turn import TurnEntryError, handler as run_turn

    try:
        return run_turn({key: value for key, value in body.items() if key not in NOT_FOR_THE_TURN})
    except TurnEntryError as why:
        raise BadRequest(str(why)) from None


def _test_model(company_id, body):
    from engine.host.compose import model_connections
    from engine.host.models.records import InvalidInput
    from engine.host.page_models import words_for

    connection = body.get("connection")
    if not isinstance(connection, dict):
        raise BadRequest("the request names no connection")
    connection = {**connection, "company_id": company_id}
    try:
        model = body.get("model") or connection.get("model")
        proof = model_connections(company_id, [connection], {connection.get("key_name"): body.get("secret")}).test_connection(
            company_id, connection.get("connection_id"), model=model)
        return {**proof, "reason": words_for(model)[1]} if proof["passed"] else proof  # it answers, which says nothing about pages
    except InvalidInput as why:
        raise BadRequest(str(why)) from None


def _records(company_id, body):
    from engine.api.command import make_dispatcher

    kinds = body.get("kinds")
    if not isinstance(kinds, list) or not kinds or not all(isinstance(kind, str) for kind in kinds):
        raise BadRequest("the request names no kinds")
    store = make_dispatcher(company_id=company_id).store
    return {"records": [record for kind in kinds for record in store.find(company_id, kind, run_id=body.get("run_id"))]}


def _emit(company_id, body):
    from engine.api.command import make_dispatcher
    from engine.host.compose import emit_named

    if not isinstance(body.get("event_type"), str) or not isinstance(body.get("body"), dict):
        raise BadRequest("the request names no event_type and body")
    dispatcher = make_dispatcher(company_id=company_id)
    from ufa.core.contracts.records import ContractError

    try:
        return {"event": emit_named(dispatcher, company_id, body["event_type"], body["body"],
                                    run_id=body.get("run_id"), origin=body.get("origin"))}
    except ContractError as why:
        raise BadRequest(str(why)) from None


def _abilities(company_id, body):
    """What the company's account allows today (F02), the pack's own skills (F103) and whether Figma is linked (F106)."""
    from engine.api.command import make_dispatcher

    dispatcher = make_dispatcher(company_id=company_id)
    dispatcher.host.composed = False  # a read never becomes a heavy job: what only the sandbox can tell is not known here
    engine, bindings = dispatcher.engine, dispatcher.store.find(company_id, "binding")
    return {
        "capability_report": engine.access.report(company_id, bindings[0]["binding_id"]) if len(bindings) == 1 else None,
        "pack_skills": json.loads((ENGINE_DIR / "skills.json").read_text(encoding="utf-8")),
        "design_linked": engine.design_import.figma.linked(),
    }


def _connect(company_id, body):
    from engine.api.command import make_dispatcher
    from engine.host.compose import connect_account

    account = body.get("account")
    if not isinstance(account, dict) or not isinstance(account.get("location_id"), str):
        raise BadRequest("the request names no account")
    dispatcher = make_dispatcher(company_id=company_id)
    from ufa.core.contracts.records import ContractError

    try:
        return connect_account(dispatcher, company_id, account)
    except ContractError as why:
        raise BadRequest(str(why)) from None


OPS = {"command": _command, "turn": _turn, "test_model": _test_model, "records": _records, "emit": _emit, "abilities": _abilities, "connect": _connect}


def answer(raw):
    """(status, answer) for one body whose sender is already known."""
    try:
        body = json.loads(raw)
    except ValueError:
        body = None
    if not isinstance(body, dict):
        return 400, {"ok": False, "error": "the request body must be a JSON object"}
    op, company_id = OPS.get(body.get("op")), body.get("company_id")
    if op is None or not isinstance(company_id, str) or not company_id.strip():
        return 400, {"ok": False, "error": "the request must name a known op and a company_id"}
    try:
        return 200, op(company_id, body)
    except BadRequest as why:
        return 400, {"ok": False, "error": str(why)}
    except Exception as why:  # the kind of fault only: its words may hold a company's facts
        from engine.host.crash import log_crash

        log_crash(f"the engine address, {body['op']}", why)
        return 500, {"ok": False, "error": f"the engine could not answer: {type(why).__name__}"}


class handler(BaseHTTPRequestHandler):
    def log_message(self, *args):  # no request is logged
        return

    def _say(self, status, value):
        data = json.dumps(value, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        self._say(405, {"ok": False, "error": "POST only"})

    def do_POST(self):
        secret = os.environ.get("UFA_ENGINE_SECRET")
        if not secret:
            return self._say(503, {"ok": False, "error": "the engine address is not set up"})
        given = self.headers.get("Authorization") or ""
        if not hmac.compare_digest(given.encode("utf-8"), f"Bearer {secret}".encode("utf-8")):
            return self._say(401, {"ok": False, "error": "not signed in"})
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        self._say(*answer(self.rfile.read(max(length, 0))))
