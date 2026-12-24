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
from functools import lru_cache
from typing import Any, Callable, Dict, List, Optional, Tuple

from engine.host.store_conn import CloudStoreHost

from .records import (
    ASK_ACTORS,
    HTTPS_RE,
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


def _line(value: Any) -> Optional[str]:
    text = " ".join(value.split()) if isinstance(value, str) else ""
    return text[:300] or None


def _first(values: Any, good: Any) -> Any:
    return next((value for value in values if good(value)), None)


def _look(receipt: Any) -> str:
    receipt = receipt if isinstance(receipt, dict) else {}
    status = receipt.get("status")
    if status == "passed":
        return "round 2 of 3" if (receipt.get("round") or 1) >= 2 else "passed"
    return "blocked" if status and status != "no_sight" else "not looked at"


def _picture(pictures: Any, view: str, kept_ref: str) -> Optional[str]:
    """The picture's own media id, or the reference the app's file route reads a kept file by (lib/engine-files.ts)."""
    of_view = [p for p in pictures or [] if isinstance(p, dict) and p.get("view") == view]
    refs = [p.get(key) for p in of_view for key in ("media_id", "media_ref", "ref", "file")]
    if any(isinstance(p.get("file"), str) for p in of_view):
        refs.append(kept_ref)
    return _first(refs, lambda ref: isinstance(ref, str) and ID_RE.match(ref))


# A finish that was begun and never confirmed: sent with no answer yet, no answer at all, or handed to the owner to do by hand.
FINISH_NOT_CONFIRMED = ("stopping", "unknown", "operator_required")
SPLIT_NOT_SETTLED = ("Not settled: a finish of this test was begun and is not confirmed, so the split may be running "
                     "or stopped; read the live page")


# The other finisher, split.finish (ufa/experiments/native_split), stores no record unless the stop is confirmed, so
# its own stored command is read: the engine store's `commands` rows, whose texts are JSON with sorted keys and no spaces.
SPLIT_FINISH_COMMANDS_SQL = ("SELECT client_id, command_text, result_text FROM commands WHERE client_id = %s AND run_id = %s "
                             "AND command_text LIKE %s ORDER BY seq")
SPLIT_FINISH_COMMANDS = '%"action":"split.finish"%'


def _stored_json(text: Any) -> Dict[str, Any]:
    try:
        parsed = json.loads(text) if isinstance(text, str) else None
    except ValueError:
        parsed = None
    return parsed if isinstance(parsed, dict) else {}


def _split_finish_not_settled(commands: Any, experiment_id: Any) -> bool:
    """A split.finish of this test that was begun and has no result, or whose result is neither done nor a refusal:
    Skill 6 was asked to stop the split and nobody stored how far it came. A refusal sent nothing; a done either
    stored the stop (`split_finish`) or only handed over the by-hand step. (`splitFinishNotSettled` in approvals.ts.)"""
    for row in commands:
        command = _stored_json(row["command_text"])
        inputs = command.get("inputs")
        if command.get("action") == "split.finish" and isinstance(inputs, dict) and inputs.get("experiment_id") == experiment_id:
            if _stored_json(row["result_text"]).get("state") not in ("done", "refused"):
                return True
    return False


def _split(store: Any, company_id: str, location_id: str, run_id: str, page_key: str,
           commands: Any = ()) -> Optional[str]:
    """The split of one page, from its one open test (`storedSplit` in apps/web/src/lib/approvals.ts).

    A verified or restored test, or a stopped split, is over; a test closed to analysis still splits
    visitors until a finish stops it, and a finish Skill 6 refused leaves it running. An unresolved test,
    or a finish that is not confirmed (the pack's ufa/experiments/finish writes `test_finish`, never
    `split_finish`), is neither: nobody knows until the live page is read."""
    def stored(kind: str) -> List[Dict[str, Any]]:
        return [record for record in store.find(company_id, kind, run_id=run_id) if record.get("location_id") == location_id]

    tests = [test for test in stored("experiment") if (test.get("route") or {}).get("page_key") == page_key
             and test.get("state") not in ("none", "verified", "restored")]
    if not tests:
        return None
    record_id = f"{run_id}:{tests[-1]['experiment_id']}"

    def body(kind: str) -> Dict[str, Any]:
        return next((record["body"] for record in stored(kind) if record.get("record_id") == record_id), {})

    if body("split_finish").get("stopped") is True:
        return None
    finish = body("test_finish")
    # Skill 6 answers failed only once its recipe ran and stopped part way; a refusal sent nothing.
    failed_after_sending = finish.get("state") == "failed" and finish.get("child_state") != "refused"
    if (tests[-1]["state"] == "unresolved" or finish.get("state") in FINISH_NOT_CONFIRMED or failed_after_sending
            or _split_finish_not_settled(commands, tests[-1]["experiment_id"])):
        return SPLIT_NOT_SETTLED
    shares = body("split_run")
    if "control_traffic" in shares and "variant_traffic" in shares:
        return (f"Running now: version A gets {shares['control_traffic']} percent, "
                f"version B gets {shares['variant_traffic']} percent")
    if tests[-1]["state"] == "planned":
        return "Test planned between version A and version B; it starts only with its own yes"
    return "A test is open on this page, but its split is not stored"


def _live_address(store: Any, company_id: str, location_id: str, run_id: str, page_key: str) -> Optional[str]:
    """The page's own Convert & Flow address, from the stored destinations (`storedLiveAddress` in
    apps/web/src/lib/approvals.ts). None when none holds one, or when two disagree."""
    found = {page.get("address") for record in store.find(company_id, "destination", run_id=run_id)
             if record.get("location_id") == location_id for page in record["pages"] if page["page_key"] == page_key}
    found = {address for address in found if isinstance(address, str) and HTTPS_RE.match(address)}
    return found.pop() if len(found) == 1 else None


class StoredPublishPages:
    """What a publish would put live, read from the engine's own stored records.

    The same records and the same rules as `publishPagesFromStoredRecords` in
    apps/web/src/lib/approvals.ts, so both doors show the owner the same detail.
    """

    def __init__(self, store: Callable[[], Any], host: Any = None):
        self.store, self.host = store, host

    def _split_finish_commands(self, company_id: str, run_id: str) -> List[Dict[str, Any]]:
        """The campaign's stored split.finish commands, oldest first, each with its result text (None while it has none)."""
        connection = self.host.store_connection()
        try:
            found = connection.execute(SPLIT_FINISH_COMMANDS_SQL, (company_id, run_id, SPLIT_FINISH_COMMANDS)).fetchall()
        finally:
            connection.close()
        return [row if isinstance(row, dict) else {"command_text": row[1], "result_text": row[2]} for row in found]

    def load_publish_pages(self, company_id: str, location_id: str, run_id: str) -> List[Dict[str, Any]]:
        pages: Dict[str, Dict[str, Dict[str, Any]]] = {}
        store = self.store()
        for kind in ("skill06_current", "page_revision", "skill06_publish"):
            for record in store.find(company_id, kind, run_id=run_id):
                body = record.get("body")
                if record.get("location_id") != location_id or not isinstance(body, dict):
                    continue
                parts = str(record.get("record_id") or "").removeprefix(f"{run_id}:").split(":")
                version = body.get("version") or (parts[1] if len(parts) > 1 else None)
                page_key = body.get("page_key") or parts[0]
                if version in ("A", "B") and isinstance(page_key, str) and ID_RE.match(page_key):
                    pages.setdefault(page_key, {}).setdefault(version, {})[kind] = body
        checks = {record["record_id"]: record["body"] for record in store.find(company_id, "page_checks", run_id=run_id)
                  if record.get("location_id") == location_id}
        for page_key, versions in pages.items():
            for version, bodies in versions.items():
                # A publish puts the installed revision live, so its picture, look and checks are shown, not a later draft's.
                installed = bodies.get("skill06_current", {}).get("page_revision")
                if not isinstance(installed, int):
                    continue
                record_id = f"{run_id}:{page_key}:{version}"
                record = store.get(company_id, "page_revision", record_id, revision=installed)
                if record:
                    bodies["page_revision"] = record["body"]
                bodies["page_checks"] = checks.get(f"{record_id}:r{installed}") or {}
        shown = [(key, self._page(run_id, key, pages[key])) for key in sorted(pages)]
        commands = self._split_finish_commands(company_id, run_id) if shown and self.host is not None else ()
        return [{**page, "address": page["address"] or _live_address(store, company_id, location_id, run_id, key),
                 "split": _split(store, company_id, location_id, run_id, key, commands)} for key, page in shown if page]

    @staticmethod
    def _page(run_id: str, page_key: str, versions: Dict[str, Dict[str, Any]]) -> Optional[Dict[str, Any]]:
        installed = {letter: versions[letter] for letter in ("A", "B") if "skill06_current" in versions.get(letter, {})}
        if not installed:
            return None
        shown = []
        for letter, bodies in installed.items():
            current, revision = bodies["skill06_current"], bodies.get("page_revision", {})
            receipt = revision.get("look_receipt") if isinstance(revision.get("look_receipt"), dict) else {}
            checked = bodies.get("page_checks") or revision
            number = current.get("page_revision")
            kept = f"{run_id}:{page_key}:{letter}:r{number}" if isinstance(number, int) else ""
            shown.append({
                "version": letter,
                "version_name": _line(current.get("version_name")) or _line(revision.get("version_name"))
                or f"Version {letter}",
                "look": _look(receipt),
                "look_lines": [line for field in ("failing_lines", "automatic_fails")
                               for line in map(_line, receipt.get(field) or []) if line],
                "narrow_picture_ref": _picture(current.get("pictures"), "phone", f"{kept}:live_phone")
                or _picture(revision.get("pictures"), "phone", f"{kept}:phone"),
                "wide_picture_ref": _picture(current.get("pictures"), "desktop", f"{kept}:live_desktop")
                or _picture(revision.get("pictures"), "desktop", f"{kept}:desktop"),
                "measured_checks": [
                    {"check_name": _line(check["check_name"]), "passed": check["passed"], "detail": _line(check.get("detail"))}
                    for check in checked.get("measured_checks") or []
                    if isinstance(check, dict) and isinstance(check.get("passed"), bool) and _line(check.get("check_name"))
                ],
            })
        bodies = next(iter(installed.values()))
        current, published = bodies["skill06_current"], bodies.get("skill06_publish", {})
        seo = current.get("seo") if isinstance(current.get("seo"), dict) else {}
        return {
            "page_id": f"{run_id}:{page_key}",
            "page_name": _first(map(_line, (current.get("page_name"), current.get("title"), current.get("funnel_name"),
                                            seo.get("title"))), bool) or page_key,
            # The preview address is the draft's own link, never where the page goes live.
            "address": _first((published.get("address"),), lambda value: isinstance(value, str) and HTTPS_RE.match(value)),
            "versions": shown,
        }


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

    def __init__(self, approvals: CloudApprovals, *, now: Any = None, inner: Any = None, store: Any = None):
        self.approvals = approvals
        self.store = store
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
        self._emit(command, record)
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

    def _emit(self, command: Dict[str, Any], record: Dict[str, Any]) -> None:
        """One `approval` event per ask, in the chat it came from; the app emits the decision's own."""
        if self.store is None or record["status"] != "pending":
            return
        store = self.store()
        event_id = f"approval:{hashlib.sha256(record['approval_id'].encode('utf-8')).hexdigest()[:32]}"
        if any(event["event_id"] == event_id for event in store.events(record["company_id"], record["run_id"])):
            return
        store.emit({
            "schema_version": "1.0",
            "client_id": record["company_id"],
            "workspace_id": command["workspace_id"],
            "location_id": record["location_id"],
            "run_id": record["run_id"],
            "event_id": event_id,
            "occurred_at": time_text(self.now()),
            "event_type": "approval",
            "body": {"approval": record},
            **({"origin": command["origin"]} if command.get("origin") else {}),
        })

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


def cloud_approvals_module(host: Any, *, store: Any = None, now: Any = None,
                           inner: Any = None) -> Optional[CloudApprovalsModule]:
    """The engine's approvals module writing one Funnel Studio approval record through `host`'s worker connection.

    `store` gives the engine's own store, where a publish ask reads its page records and an ask keeps its event;
    on the cloud host it is the pinned engine's store over the same connection.
    """
    if host is None or not callable(getattr(host, "store_connection", None)):
        return None
    if store is None and isinstance(host, CloudStoreHost):
        store = lru_cache(maxsize=1)(lambda: _pinned_store(host, now or _utcnow))
    publish_source = StoredPublishPages(store, host) if store is not None else None
    approvals = CloudApprovals(SupabaseApprovalStore(host), publish_source=publish_source, now=now)
    return CloudApprovalsModule(approvals, now=now, inner=inner, store=store)


def _pinned_store(host: Any, now: Any) -> Any:
    from ufa.core.store import Store  # type: ignore

    return Store(host=host, now=now)
