"""FA-5: the engine's approvals module over the one Funnel Studio approval record.

The pack's `approval.ask` action is carried out by `CloudApprovalsModule`, which
asks `CloudApprovals` to write `public.approvals` through the worker's own cloud
connection (store_conn, company set for the transaction).  The worker may read
and insert pending rows only: the walls in 0002_walls.sql give no update to the
worker, so a decision is still the signed-in owner's alone.

The module answers the engine's `result`, `approval` and `command` contracts as
the pack defines them when the pack is on sys.path, and keeps the same shapes
when it is not (the offline tests).
"""
from __future__ import annotations

import hashlib
import json
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional, Tuple

from .records import (
    ASK_ACTORS,
    ID_RE,
    ApprovalError,
    check_approval_record,
    same_approval_request,
    time_text,
)
from .service import CloudApprovals, _utcnow

APPROVAL_MODULE = "approvals"
ASK_ACTION = "approval.ask"
APPROVAL_COLUMNS = (
    "company_id", "approval_id", "location_id", "run_id", "request", "status",
    "decided_by", "decided_at", "decided_in", "publish_detail",
)
SELECT_COLUMNS = ", ".join(APPROVAL_COLUMNS)
QUEUE_COLUMNS = ("company_id", "approval_id", "location_id", "run_id", "request", "status", "created_at")

INSERT_SQL = (
    f"INSERT INTO public.approvals ({SELECT_COLUMNS}) "
    "VALUES (%s::uuid, %s, %s, %s, %s::jsonb, %s, %s::jsonb, %s::timestamptz, %s, %s::jsonb) "
    f"RETURNING {SELECT_COLUMNS}"
)
SELECT_ONE_SQL = (
    f"SELECT {SELECT_COLUMNS} FROM public.approvals "
    "WHERE company_id = %s::uuid AND approval_id = %s LIMIT 1"
)
LIST_SQL = (
    f"SELECT {SELECT_COLUMNS} FROM public.approvals "
    "WHERE company_id = %s::uuid ORDER BY created_at ASC, approval_id ASC"
)
WAITING_SQL = (
    f"SELECT {', '.join(QUEUE_COLUMNS)} FROM public.approval_queue "
    "WHERE company_id = %s::uuid ORDER BY created_at ASC, approval_id ASC"
)


def _json_text(value: Any) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def _json_value(value: Any) -> Any:
    if isinstance(value, (bytes, bytearray)):
        value = value.decode("utf-8", "replace")
    if isinstance(value, str):
        try:
            return json.loads(value)
        except ValueError:
            return value
    return value


def _time_value(value: Any) -> Optional[str]:
    if value is None:
        return None
    if isinstance(value, datetime):
        moment = value if value.tzinfo is not None else value.replace(tzinfo=timezone.utc)
        return time_text(moment)
    text = str(value).strip()
    if not text:
        return None
    try:
        moment = datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        return text
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)
    return time_text(moment)


def _row_data(row: Any) -> Dict[str, Any]:
    if isinstance(row, dict):
        return dict(row)
    keys = row.keys() if callable(getattr(row, "keys", None)) else ()
    return {name: row[name] for name in keys}


def _record_from_row(row: Any) -> Dict[str, Any]:
    data = _row_data(row)
    return {
        "approval_id": data["approval_id"],
        "company_id": str(data["company_id"]),
        "location_id": data["location_id"],
        "run_id": data["run_id"],
        "request": _json_value(data["request"]),
        "status": data["status"],
        "decided_by": _json_value(data["decided_by"]),
        "decided_at": _time_value(data["decided_at"]),
        "decided_in": data["decided_in"],
        "publish_detail": _json_value(data["publish_detail"]),
    }


def _queue_row_from_row(row: Any) -> Dict[str, Any]:
    data = _row_data(row)
    return {
        "company_id": str(data["company_id"]),
        "approval_id": data["approval_id"],
        "location_id": data["location_id"],
        "run_id": data["run_id"],
        "request": _json_value(data["request"]),
        "status": data["status"],
        "created_at": _time_value(data["created_at"]),
    }


def _is_unique_violation(exc: BaseException) -> bool:
    if getattr(exc, "sqlstate", None) == "23505" or getattr(exc, "pgcode", None) == "23505":
        return True
    if type(exc).__name__ == "UniqueViolation":
        return True
    text = str(exc).lower()
    return "duplicate key" in text or "unique constraint" in text


class SupabaseApprovalStore:
    """F94's `public.approvals` table and `approval_queue` view over the worker cloud connection."""

    def __init__(self, host: Any):
        self.host = host

    def insert(self, company_id: str, record: Dict[str, Any]) -> Tuple[Dict[str, Any], bool]:
        checked = check_approval_record(record)
        if checked["company_id"] != company_id:
            raise ApprovalError("bad_request", 400, "the approval belongs to another company")
        params = (
            company_id,
            checked["approval_id"],
            checked["location_id"],
            checked["run_id"],
            _json_text(checked["request"]),
            checked["status"],
            None if checked["decided_by"] is None else _json_text(checked["decided_by"]),
            checked["decided_at"],
            checked["decided_in"],
            None if checked["publish_detail"] is None else _json_text(checked["publish_detail"]),
        )
        connection = self.host.store_connection()
        try:
            row = connection.execute(INSERT_SQL, params).fetchone()
        except Exception as exc:
            if not _is_unique_violation(exc):
                raise
            existing = self.get(company_id, checked["approval_id"])
            if existing is None:
                raise
            if same_approval_request(existing, checked):
                return check_approval_record(existing), False
            raise ApprovalError("conflict", 409, "This approval id already belongs to another request.") from None
        finally:
            connection.close()
        stored = _record_from_row(row) if row is not None else self.get(company_id, checked["approval_id"])
        if stored is None:
            raise ApprovalError("unavailable", 503, "The approval was not stored.")
        return check_approval_record(stored), True

    def get(self, company_id: str, approval_id: str) -> Optional[Dict[str, Any]]:
        connection = self.host.store_connection()
        try:
            row = connection.execute(SELECT_ONE_SQL, (company_id, approval_id)).fetchone()
        finally:
            connection.close()
        return _record_from_row(row) if row is not None else None

    def list_all(self, company_id: str) -> List[Dict[str, Any]]:
        connection = self.host.store_connection()
        try:
            rows = connection.execute(LIST_SQL, (company_id,)).fetchall()
        finally:
            connection.close()
        return [_record_from_row(row) for row in rows]

    def list_waiting(self, company_id: str) -> List[Dict[str, Any]]:
        connection = self.host.store_connection()
        try:
            rows = connection.execute(WAITING_SQL, (company_id,)).fetchall()
        finally:
            connection.close()
        return [_queue_row_from_row(row) for row in rows]

    def decide(self, company_id: str, approval_id: str, status: str, decided_by: Dict[str, Any],
               decided_at: str, decided_in: str) -> Tuple[Optional[Dict[str, Any]], Optional[Dict[str, Any]]]:
        raise ApprovalError("not_allowed", 403, "Only the signed-in owner can decide an approval; the worker never writes one.")


def _clip(text: Any, limit: int = 300) -> str:
    line = " ".join(str(text or "").split())
    return line if len(line) <= limit else line[:limit - 3].rstrip() + "..."


def _engine_exception(name: str, message: str) -> Exception:
    try:
        from ufa.core.contracts import interfaces  # type: ignore
    except ImportError:
        return ValueError(message)
    cls = getattr(interfaces, name, None)
    if isinstance(cls, type) and issubclass(cls, Exception):
        return cls(message)
    return ValueError(message)


def _actor_kind(command: Dict[str, Any]) -> str:
    principal = command.get("principal")
    kind = principal.get("kind") if isinstance(principal, dict) else None
    return kind if kind in ASK_ACTORS else "agent"


def _failure_code(error: ApprovalError) -> str:
    if error.code in ("not_allowed", "owner_only", "wrong_company"):
        return "not_authorized"
    if error.code == "conflict":
        return "conflict"
    if error.code == "publish_records_missing":
        return "missing_prerequisite"
    if error.code in ("bad_request", "approval_expired"):
        return "invalid_input"
    if error.status >= 500:
        return "unavailable"
    return "provider_refused"


class CloudApprovalsModule:
    """The engine's `approvals` module on the one Funnel Studio approval record."""

    module = APPROVAL_MODULE

    def __init__(self, approvals: CloudApprovals, *, now: Any = None, inner: Any = None):
        self.approvals = approvals
        self.now = now or _utcnow
        self.inner = inner

    def handle(self, command: Dict[str, Any]) -> Dict[str, Any]:
        try:
            from ufa.core.contracts import records as pack_records  # type: ignore
        except ImportError:
            pack_records = None
        if pack_records is not None:
            pack_records.check("command", command)
        if not isinstance(command, dict) or command.get("action") != ASK_ACTION:
            return self._result(
                command if isinstance(command, dict) else {}, "refused",
                "This is not something this part can do.",
                failure_code="unsupported", recovery_action="Ask for it in another way.",
            )
        inputs = command.get("inputs")
        request = inputs.get("request") if isinstance(inputs, dict) else None
        if not isinstance(request, dict) or any(
            not isinstance(command.get(key), str) or not command.get(key)
            for key in ("client_id", "workspace_id", "location_id", "run_id", "command_id", "request_key")
        ):
            return self._result(
                command, "refused", "Send a valid approval request.",
                failure_code="invalid_input", recovery_action="Correct the approval request and send it again.",
            )
        try:
            record = self.approvals.ask(
                command["client_id"], command["location_id"], command["run_id"], request,
                request_key=command["request_key"], actor_kind=_actor_kind(command),
            )
        except ApprovalError as exc:
            failure = _failure_code(exc)
            recovery = ("Ask again with a fresh request." if exc.code in ("conflict", "approval_expired")
                        else "Correct the approval request and send it again.")
            return self._result(
                command, "failed" if exc.status >= 500 else "refused", _clip(exc.message or "The approval could not be asked."),
                failure_code=failure, retry="never", recovery_action=recovery,
            )
        action, target = record["request"]["action"], record["request"]["object"]["id"]
        if record["status"] == "approved":
            line, status = f"The owner has already said yes to {action} for {target}.", "approved"
        else:
            line, status = f"Asked the owner for a yes to {action} for {target}.", "pending"
        return self._result(
            command, "done", _clip(line),
            details={"approval_id": record["approval_id"], "status": status},
            object_refs=[{"kind": "approval", "id": record["approval_id"]}],
        )

    def read(self, client_id: str, approval_id: str) -> Optional[Dict[str, Any]]:
        if not isinstance(client_id, str) or not client_id.strip() or not ID_RE.match(client_id):
            raise _engine_exception("NoClient", "no client is named")
        return self.approvals.read(client_id, approval_id)

    def read_for_write_gate(self, client_id: str, run_id: str, approval_id: str) -> Dict[str, Any]:
        """The owner's current yes as the engine hands it to Skill 44, from the one Funnel Studio record.

        The box's own adapter would look for this approval in Command Center, where a cloud approval never is.
        """
        approval = self.read(client_id, approval_id)
        if approval is None or approval["run_id"] != run_id:
            raise _engine_exception("NotAuthorized", "there is no such approval for this client and campaign")
        request = approval["request"]
        status = approval["status"]
        if status == "approved" and request["expires_at"] <= time_text(self.now()):
            status = "expired"
        if status != "approved":
            raise _engine_exception("NotAuthorized", f"the approval is {status}; a write needs the owner's current yes")
        bound = {"client_id": client_id, "location_id": approval["location_id"], "run_id": run_id, "request": request}
        answers = request.get("plan_answers")
        return {
            "approval_id": approval_id,
            "action": request["action"],
            "object_key": request["object"]["id"],
            "plan_sha256": hashlib.sha256(_json_text(bound).encode("utf-8")).hexdigest(),
            "scope": [f"publish:{answers['publish']}", f"reentry:{answers['reentry']}"] if answers else [],
        }

    def __getattr__(self, name: str) -> Any:
        inner = self.__dict__.get("inner")
        if inner is None:
            raise AttributeError(name)
        return getattr(inner, name)

    def _result(self, command: Dict[str, Any], state: str, message: str, *, details: Any = None,
                object_refs: Any = None, failure_code: Any = None, retry: Any = None,
                recovery_action: Any = None) -> Dict[str, Any]:
        at = time_text(self.now())
        try:
            from ufa.core.contracts import records as pack_records  # type: ignore
        except ImportError:
            pack_records = None
        if pack_records is not None:
            return pack_records.result_for(
                command, state, message, at, failure_code=failure_code, retry=retry,
                recovery_action=recovery_action, details=dict(details or {}),
                object_refs=list(object_refs or []),
            )
        return {
            "schema_version": "1.0",
            "client_id": command.get("client_id"),
            "workspace_id": command.get("workspace_id"),
            "location_id": command.get("location_id"),
            "run_id": command.get("run_id"),
            "command_id": command.get("command_id"),
            "request_key": command.get("request_key"),
            "action": command.get("action"),
            "state": state,
            "object_refs": list(object_refs or []),
            "prior_version": None,
            "observed_version": None,
            "evidence": None,
            "observed_at": at,
            "failure_code": failure_code,
            "retry": retry or "never",
            "recovery_action": recovery_action,
            "message": message,
            "details": dict(details or {}),
        }


def cloud_approvals_module(host: Any, *, now: Any = None, inner: Any = None) -> Optional[CloudApprovalsModule]:
    """The engine's approvals module writing one Funnel Studio approval record through `host`'s worker connection."""
    if host is None or not callable(getattr(host, "store_connection", None)):
        return None
    approvals = CloudApprovals(SupabaseApprovalStore(host), now=now)
    return CloudApprovalsModule(approvals, now=now, inner=inner)
