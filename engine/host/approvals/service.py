"""F107 — the cloud side of the engine's approval interface.

One request makes one approval record and one row in "waiting on you"
(approval_queue). Only an owner decides; member, support, the agent and the
worker are refused. A second decision — from the app or from Command Center's
mirror — returns the first decision back and the approved action runs once. A
mirror decision is accepted only with a fresh 60-second pass for that owner,
used once. A publish approval carries the exact what-goes-live detail built
from stored page records.

Nothing here reaches a live service: the store, pass verifier, publish records
and action runner are injected; the memory stand-ins below are for tests.
"""
from __future__ import annotations

import copy
import hashlib
import json
import threading
import uuid
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple

from .records import (
    ACTOR_KINDS,
    ASK_ACTORS,
    DECIDED_IN,
    DECISION_STATUS,
    ID_RE,
    SPEND_KINDS,
    ApprovalError,
    approval_display,
    build_publish_detail_from_stored,
    check_approval_record,
    check_approval_request,
    time_text,
    to_engine_approval,
)

Record = Dict[str, Any]
PASS_KEYS = ("company_id", "owner_id", "pass_id", "issued_at", "expires_at", "audience", "box_id", "signature")


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


def _is_id(value: Any) -> bool:
    return isinstance(value, str) and bool(ID_RE.match(value))


def _same_request(left: Record, right: Record) -> bool:
    def scope(record: Record) -> str:
        return json.dumps(
            {key: record[key] for key in ("company_id", "approval_id", "location_id", "run_id", "request", "publish_detail")},
            sort_keys=True, separators=(",", ":"), ensure_ascii=False,
        )
    return scope(left) == scope(right)


class MemoryApprovalStore:
    """Stand-in for the approvals table and approval_queue view (F94's migration)."""

    def __init__(self, now: Optional[Callable[[], datetime]] = None):
        self._rows: Dict[Tuple[str, str], Record] = {}
        self._created: Dict[Tuple[str, str], str] = {}
        self._lock = threading.RLock()
        self._now = now or _utcnow

    def insert(self, company_id: str, record: Record) -> Tuple[Record, bool]:
        if not _is_id(company_id):
            raise ApprovalError("bad_request", 400, "a company id is needed")
        checked = check_approval_record(record)
        if checked["company_id"] != company_id:
            raise ApprovalError("bad_request", 400, "the approval belongs to another company")
        key = (company_id, checked["approval_id"])
        with self._lock:
            existing = self._rows.get(key)
            if existing is not None:
                if _same_request(existing, checked):
                    return copy.deepcopy(existing), False
                raise ApprovalError("conflict", 409, "This approval id already belongs to another request.")
            self._rows[key] = copy.deepcopy(checked)
            self._created[key] = time_text(self._now())
            return copy.deepcopy(checked), True

    def get(self, company_id: str, approval_id: str) -> Optional[Record]:
        with self._lock:
            found = self._rows.get((company_id, approval_id))
            return copy.deepcopy(found) if found is not None else None

    def list_all(self, company_id: str) -> List[Record]:
        with self._lock:
            return [copy.deepcopy(record) for (cid, _), record in self._rows.items() if cid == company_id]

    def list_waiting(self, company_id: str) -> List[Record]:
        with self._lock:
            rows = []
            for (cid, _), record in self._rows.items():
                if cid != company_id or record["status"] != "pending":
                    continue
                rows.append({
                    "company_id": cid,
                    "approval_id": record["approval_id"],
                    "location_id": record["location_id"],
                    "run_id": record["run_id"],
                    "request": copy.deepcopy(record["request"]),
                    "status": "pending",
                    "created_at": self._created[(cid, record["approval_id"])],
                })
            return rows

    def decide(
        self, company_id: str, approval_id: str, status: str,
        decided_by: Record, decided_at: str, decided_in: str,
    ) -> Tuple[Optional[Record], Optional[Record]]:
        key = (company_id, approval_id)
        with self._lock:
            found = self._rows.get(key)
            if found is None:
                return None, None
            if found["status"] != "pending":
                return None, copy.deepcopy(found)
            updated = check_approval_record({
                **found, "status": status, "decided_by": copy.deepcopy(decided_by),
                "decided_at": decided_at, "decided_in": decided_in,
            })
            self._rows[key] = updated
            return copy.deepcopy(updated), None


class MemoryPublishSource:
    """Stand-in for the company's stored page publication records."""

    def __init__(self):
        self._pages: Dict[Tuple[str, str, str], List[Record]] = {}

    def seed(self, company_id: str, location_id: str, run_id: str, pages: Sequence[Record]) -> None:
        self._pages[(company_id, location_id, run_id)] = copy.deepcopy(list(pages))

    def pages(self, company_id: str, location_id: str, run_id: str) -> List[Record]:
        return copy.deepcopy(self._pages.get((company_id, location_id, run_id), []))


class MemoryPassVerifier:
    """Stand-in for F96's pass check: fresh for 60 seconds, this audience, one use."""

    def __init__(self, audience: str = "https://app.example.test"):
        self.audience = audience
        self._passes: Dict[str, Record] = {}
        self._used: set[str] = set()
        self._lock = threading.Lock()

    def add_pass(self, pass_value: Record) -> Record:
        checked = dict(pass_value)
        if set(checked) != set(PASS_KEYS):
            raise ApprovalError("pass_malformed", 400, "The pass is not in the pass shape.")
        self._passes[str(checked["pass_id"])] = copy.deepcopy(checked)
        return copy.deepcopy(checked)

    def __call__(self, pass_value: Any, now: datetime) -> Dict[str, Any]:
        return self.verify(pass_value, now)

    def verify(self, pass_value: Any, now: datetime) -> Dict[str, Any]:
        if not isinstance(pass_value, dict) or set(pass_value) != set(PASS_KEYS):
            return {"ok": False, "code": "pass_malformed", "status": 400, "message": "The pass is not in the pass shape."}
        stored = self._passes.get(str(pass_value["pass_id"]))
        if stored is None or stored != pass_value:
            return {"ok": False, "code": "pass_wrong_signature", "status": 401, "message": "The pass was changed or its signature is invalid."}
        if pass_value["audience"] != self.audience:
            return {"ok": False, "code": "pass_wrong_audience", "status": 401, "message": "The pass was made for another address."}
        try:
            issued = datetime.strptime(pass_value["issued_at"], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
            expires = datetime.strptime(pass_value["expires_at"], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
        except (TypeError, ValueError):
            return {"ok": False, "code": "pass_malformed", "status": 400, "message": "The pass is not in the pass shape."}
        if expires - issued != timedelta(seconds=60):
            return {"ok": False, "code": "pass_malformed", "status": 400, "message": "A pass is good for 60 seconds."}
        current = now.astimezone(timezone.utc)
        if current < issued:
            return {"ok": False, "code": "pass_not_yet_valid", "status": 401, "message": "The pass is not valid yet."}
        if current >= expires:
            return {"ok": False, "code": "pass_late", "status": 401, "message": "The pass is late: it is good for 60 seconds and has expired."}
        with self._lock:
            if pass_value["pass_id"] in self._used:
                return {"ok": False, "code": "pass_used", "status": 409, "message": "This pass was used before."}
            self._used.add(pass_value["pass_id"])
        return {
            "ok": True,
            "owner_id": pass_value["owner_id"],
            "company_id": pass_value["company_id"],
            "pass_id": pass_value["pass_id"],
        }


@dataclass
class DecisionResult:
    approval: Record
    replayed: bool
    action_ran: bool


class CloudApprovals:
    """The cloud approvals record and decision used by the engine host."""

    def __init__(
        self,
        store: Any,
        *,
        publish_source: Any = None,
        action_runner: Optional[Callable[[Record], Any]] = None,
        pass_verifier: Optional[Callable[[Any, datetime], Dict[str, Any]]] = None,
        is_owner: Optional[Callable[[str, str], bool]] = None,
        now: Optional[Callable[[], datetime]] = None,
    ):
        self.store = store
        self.publish_source = publish_source
        self.action_runner = action_runner
        self.pass_verifier = pass_verifier
        self.is_owner = is_owner
        self._now = now or _utcnow
        self._ran_actions: set[str] = set()
        self._action_lock = threading.Lock()

    # ---- asking -----------------------------------------------------------------------------------
    def ask(
        self,
        company_id: str,
        location_id: str,
        run_id: str,
        request: Record,
        *,
        approval_id: Optional[str] = None,
        request_key: Optional[str] = None,
        actor_kind: str = "agent",
        publish_source: Any = None,
    ) -> Record:
        if actor_kind not in ASK_ACTORS:
            raise ApprovalError("not_allowed", 403, "This caller cannot ask for an approval.")
        if not all(_is_id(value) for value in (company_id, location_id, run_id)):
            raise ApprovalError("bad_request", 400, "company, location and run ids must be opaque ids")
        checked = check_approval_request(request)
        current = self._now()
        now_text = time_text(current)
        if checked["expires_at"] <= now_text:
            raise ApprovalError("approval_expired", 400, "This approval request has already run out.")
        if checked["amount"] is not None and checked["kind"] not in SPEND_KINDS:
            raise ApprovalError("bad_request", 400, f"A {checked['kind']} approval never carries an amount.")
        if checked["kind"] == "paid_asset_budget" and (checked["amount"] is None or checked["amount"]["amount_minor"] <= 0):
            raise ApprovalError("bad_request", 400, "A paid_asset_budget approval needs a positive amount.")
        if approval_id is None:
            if request_key is not None:
                if not _is_id(request_key):
                    raise ApprovalError("bad_request", 400, "request_key must be an opaque id")
                digest = hashlib.sha256(f"ufa-approval:1:{company_id}:{request_key}".encode("utf-8")).hexdigest()
                approval_id = f"apr_{digest[:24]}"
            else:
                approval_id = f"apr_{uuid.uuid4().hex}"
        if not _is_id(approval_id):
            raise ApprovalError("bad_request", 400, "approval_id must be an opaque id")

        detail = None
        if checked["kind"] == "publish":
            source = publish_source if publish_source is not None else self.publish_source
            if source is None:
                raise ApprovalError("publish_records_missing", 409, "The stored page records for this publish are not available.")
            loader = getattr(source, "load_publish_pages", None) or source.pages
            stored_pages = loader(company_id, location_id, run_id)
            detail = build_publish_detail_from_stored(stored_pages, checked["object"])

        record = check_approval_record({
            "approval_id": approval_id,
            "company_id": company_id,
            "location_id": location_id,
            "run_id": run_id,
            "request": checked,
            "status": "pending",
            "decided_by": None,
            "decided_at": None,
            "decided_in": None,
            "publish_detail": detail,
        })
        stored, _created = self.store.insert(company_id, record)
        return stored

    def waiting_on_you(self, company_id: str) -> List[Record]:
        return self.store.list_waiting(company_id)

    def list_all(self, company_id: str) -> List[Record]:
        return self.store.list_all(company_id)

    # ---- reading (the engine's frozen `approval` shape) --------------------------------------------
    def read(self, client_id: str, approval_id: str) -> Optional[Record]:
        if not _is_id(client_id):
            raise ApprovalError("bad_request", 400, "a client id is needed")
        if not _is_id(approval_id):
            return None
        record = self.store.get(client_id, approval_id)
        return to_engine_approval(record) if record is not None else None

    def detail(self, client_id: str, approval_id: str) -> Optional[Record]:
        record = self._load(client_id, approval_id)
        if record["request"]["kind"] == "publish":
            if record["publish_detail"] is None:
                raise ApprovalError("publish_records_missing", 409, "This publish approval has no stored detail.")
            return copy.deepcopy(record["publish_detail"])
        return None

    def display(self, client_id: str, approval_id: str) -> Record:
        return approval_display(self._load(client_id, approval_id))

    def _load(self, company_id: str, approval_id: str) -> Record:
        if not _is_id(company_id) or not _is_id(approval_id):
            raise ApprovalError("bad_request", 400, "valid ids are needed")
        record = self.store.get(company_id, approval_id)
        if record is None:
            raise ApprovalError("not_found", 404, "That approval is not in this company.")
        return check_approval_record(record)

    # ---- one decision ------------------------------------------------------------------------------
    def decide(
        self,
        company_id: str,
        approval_id: str,
        decision: str,
        actor: Record,
        *,
        decided_in: str = "app",
    ) -> DecisionResult:
        if decided_in not in DECIDED_IN:
            raise ApprovalError("bad_request", 400, "decided_in is not a known place.")
        if not isinstance(actor, dict) or actor.get("kind") not in ACTOR_KINDS:
            raise ApprovalError("owner_only", 403, "Only the signed-in owner can decide an approval.")
        if actor["kind"] != "owner" or not _is_id(actor.get("id")):
            raise ApprovalError("owner_only", 403, "Only the signed-in owner can decide an approval.")
        if self.is_owner is not None and not self.is_owner(company_id, actor["id"]):
            raise ApprovalError("owner_only", 403, "Only the signed-in owner can decide an approval.")
        status = DECISION_STATUS.get(decision)
        if status is None:
            raise ApprovalError("bad_request", 400, "A decision is approve or decline.")
        existing = self._load(company_id, approval_id)
        if existing["status"] != "pending":
            return DecisionResult(existing, True, False)
        current = self._now()
        if existing["request"]["expires_at"] <= time_text(current):
            raise ApprovalError("approval_expired", 409, "This approval has run out.")

        decided_at = time_text(current)
        updated, raced = self.store.decide(
            company_id, approval_id, status, {"kind": "owner", "id": actor["id"]}, decided_at, decided_in,
        )
        if updated is None:
            if raced is None:
                raise ApprovalError("not_found", 404, "That approval is not in this company.")
            return DecisionResult(check_approval_record(raced), True, False)
        checked = check_approval_record(updated)

        should_run = False
        if status == "approved":
            with self._action_lock:
                if approval_id not in self._ran_actions:
                    self._ran_actions.add(approval_id)
                    should_run = True
        # shortcut: the winning decision calls the runner once; a crash between
        # the saved decision and the runner needs the engine's durable job to
        # claim it by approval_id. Upgrade when F95/F98's action job lands.
        if should_run and self.action_runner is not None:
            try:
                self.action_runner(copy.deepcopy(checked))
            except Exception as exc:  # the decision is stored; never run twice on retry
                raise ApprovalError("action_failed", 500, "The decision was saved, but the action could not run.") from exc
        return DecisionResult(checked, False, should_run and self.action_runner is not None)

    # ---- a decision from Command Center's mirror ----------------------------------------------------
    def mirror_decide(
        self,
        company_id: str,
        approval_id: str,
        decision: str,
        pass_value: Any,
        *,
        request_key: Optional[str] = None,
    ) -> DecisionResult:
        if request_key is not None and not _is_id(request_key):
            raise ApprovalError("bad_request", 400, "request_key must be an opaque id")
        if self.pass_verifier is None:
            raise ApprovalError("pass_unverifiable", 503, "The pass cannot be checked right now.")
        verified = self.pass_verifier(pass_value, self._now())
        if not isinstance(verified, dict) or not verified.get("ok"):
            result = verified if isinstance(verified, dict) else {}
            raise ApprovalError(
                str(result.get("code", "pass_refused")),
                int(result.get("status", 401)),
                str(result.get("message", "The pass was refused.")),
            )
        if verified.get("company_id") != company_id:
            raise ApprovalError("wrong_company", 403, "The pass names another company.")
        owner_id = verified.get("owner_id")
        if not _is_id(owner_id):
            raise ApprovalError("pass_malformed", 400, "The pass names no owner.")
        return self.decide(
            company_id, approval_id, decision, {"kind": "owner", "id": owner_id}, decided_in="command_center",
        )
