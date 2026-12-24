"""F107 approval shapes: one request, one decision, and what goes live.

These shapes mirror the frozen contracts: the engine's `approval_request` and
`approval` shapes (ufa/core/contracts/schemas/shapes.json) and the cloud app's
`approval` shape (docs/CONTRACT.md section 6). Every field is checked on the
way in and on the way out; nothing is filled in or guessed.
"""
from __future__ import annotations

import copy
import json
import re
from datetime import datetime, timezone

APPROVAL_KINDS = (
    "plan_build",
    "paid_asset_budget",
    "publish",
    "automation_write",
    "traffic_routing",
    "paid_launch",
    "report_delivery",
)
APPROVAL_STATUSES = ("pending", "approved", "changes_requested", "revoked", "superseded", "expired")
DECIDED_IN = ("chat", "command_center", "terminal", "app")
LOOK_RESULTS = ("passed", "round 2 of 3", "blocked", "not looked at")
OBJECT_KINDS = (
    "campaign", "offer", "audience_plan", "destination", "page", "code_block", "form", "field", "tag", "workflow",
    "ad_set", "creative", "picture", "quiz", "question", "report", "experiment", "decision", "approval", "release",
    "binding", "budget", "funnel", "contact_record", "job",
)
DECISION_STATUS = {
    "approve": "approved",
    "approved": "approved",
    "decline": "changes_requested",
    "changes_requested": "changes_requested",
}
SPEND_KINDS = ("paid_asset_budget", "paid_launch")
ASK_ACTORS = ("agent", "owner", "member", "worker")
ACTOR_KINDS = ("owner", "member", "support", "agent", "worker")

# \Z, not $: Python lets $ pass a closing line break, which the app and Command Center refuse.
ID_RE = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}\Z")
TIME_RE = re.compile(r"^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3]):[0-5]\d:[0-5]\dZ\Z")
LINE_RE = re.compile(r"^[^\r\n]{1,300}\Z")
PLAN_RE = re.compile(r"^[^\r\n]{1,2500}\Z")  # the whole words of what is approved
HTTPS_RE = re.compile(r"^https://[A-Za-z0-9.-]+(:[0-9]+)?([/?#][^\s]*)?\Z")
ACTION_RE = re.compile(r"^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+\Z")
CURRENCY_RE = re.compile(r"^[A-Z]{3}\Z")


class ApprovalError(Exception):
    """A refused approval operation; `code` names the refusal and `status` its HTTP class."""

    def __init__(self, code: str, status: int, message: str):
        super().__init__(message)
        self.code = code
        self.status = status
        self.message = message


def time_text(moment: datetime) -> str:
    return moment.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _is_id(value) -> bool:
    return isinstance(value, str) and bool(ID_RE.match(value))


def _is_time(value) -> bool:
    return isinstance(value, str) and bool(TIME_RE.match(value))


def _is_line(value) -> bool:
    return isinstance(value, str) and bool(LINE_RE.match(value))


def _only_keys(obj: dict, keys: tuple[str, ...]) -> None:
    extra = set(obj) - set(keys)
    if extra:
        raise ApprovalError("bad_request", 400, f"unexpected field {sorted(extra)[0]}")


def _require(obj, keys: tuple[str, ...], label: str) -> dict:
    if not isinstance(obj, dict):
        raise ApprovalError("bad_request", 400, f"{label} must be an object")
    missing = [key for key in keys if key not in obj]
    if missing:
        raise ApprovalError("bad_request", 400, f"{label}.{missing[0]} is required")
    _only_keys(obj, keys)
    return obj


REQUEST_KEYS = ("kind", "action", "object", "plan", "audience", "amount", "expires_at", "undo")
PLAN_ANSWERS_REENTRY = ("ONCE", "ALLOW-MULTIPLE")
APPROVAL_KEYS = (
    "approval_id", "company_id", "location_id", "run_id", "request", "status",
    "decided_by", "decided_at", "decided_in", "publish_detail",
)


def check_approval_request(raw) -> dict:
    carried = isinstance(raw, dict) and "plan_answers" in raw
    request = _require(raw, REQUEST_KEYS + (("plan_answers",) if carried else ()), "request")
    if request["kind"] not in APPROVAL_KINDS:
        raise ApprovalError("bad_request", 400, "request.kind is not one of the seven approval kinds")
    if not isinstance(request["action"], str) or not ACTION_RE.match(request["action"]):
        raise ApprovalError("bad_request", 400, "request.action must be a dotted action name")
    obj = request["object"]
    if not isinstance(obj, dict) or "kind" not in obj or "id" not in obj:
        raise ApprovalError("bad_request", 400, "request.object must be an object with kind and id")
    if set(obj) - {"kind", "id", "revision"}:
        raise ApprovalError("bad_request", 400, "request.object has an unexpected field")
    if obj["kind"] not in OBJECT_KINDS or not _is_id(obj["id"]):
        raise ApprovalError("bad_request", 400, "request.object is not a known object reference")
    if "revision" in obj and not (
        isinstance(obj["revision"], int) and not isinstance(obj["revision"], bool) and obj["revision"] >= 1
    ):
        raise ApprovalError("bad_request", 400, "request.object.revision must be a positive integer")
    if not isinstance(request["plan"], str) or not PLAN_RE.match(request["plan"]):
        raise ApprovalError("bad_request", 400, "request.plan must be one plain line of at most 2500 characters")
    for field in ("audience", "undo"):
        if not _is_line(request[field]):
            raise ApprovalError("bad_request", 400, f"request.{field} must be one plain line")
    if not _is_time(request["expires_at"]):
        raise ApprovalError("bad_request", 400, "request.expires_at must be a UTC time")
    amount = request["amount"]
    if amount is not None:
        amount_obj = _require(amount, ("amount_minor", "currency"), "request.amount")
        if (
            not isinstance(amount_obj["amount_minor"], int)
            or isinstance(amount_obj["amount_minor"], bool)
            or amount_obj["amount_minor"] < 0
            or not isinstance(amount_obj["currency"], str)
            or not CURRENCY_RE.match(amount_obj["currency"])
        ):
            raise ApprovalError("bad_request", 400, "request.amount is not a valid amount")
    if carried:
        answers = _require(request["plan_answers"], ("publish", "reentry"), "request.plan_answers")
        if answers["publish"] != "DRAFT" or answers["reentry"] not in PLAN_ANSWERS_REENTRY:
            raise ApprovalError("bad_request", 400, "request.plan_answers is not one of the two follow-up answers")
        if request["kind"] != "plan_build":
            raise ApprovalError("bad_request", 400, "plan_answers belongs only to a plan_build approval")
    return copy.deepcopy(request)


VERSION_KEYS = (
    "version", "version_name", "look", "look_lines", "narrow_picture_ref", "wide_picture_ref", "measured_checks",
)
PAGE_KEYS = ("page_id", "page_name", "address", "split", "versions")


def check_publish_page(raw) -> dict:
    page = _require(raw, PAGE_KEYS, "publish_detail.pages[]")
    if not _is_id(page["page_id"]) or not _is_line(page["page_name"]):
        raise ApprovalError("publish_records_missing", 409, "a stored page record has no valid id or name")
    if page["address"] is not None and (not isinstance(page["address"], str) or not HTTPS_RE.match(page["address"])):
        raise ApprovalError("publish_records_missing", 409, "a stored page record has no valid https address")
    if page["split"] is not None and not _is_line(page["split"]):
        raise ApprovalError("publish_records_missing", 409, "a stored page record has no valid split")
    versions = page["versions"]
    if not isinstance(versions, list) or not 1 <= len(versions) <= 2:
        raise ApprovalError("publish_records_missing", 409, "a stored page record needs one or two versions")
    for version in versions:
        item = _require(version, VERSION_KEYS, "publish_detail version")
        if item["version"] not in ("A", "B") or not _is_line(item["version_name"]):
            raise ApprovalError("publish_records_missing", 409, "a stored version has no valid letter or name")
        if item["look"] not in LOOK_RESULTS:
            raise ApprovalError("publish_records_missing", 409, "a stored version has no known look result")
        if not isinstance(item["look_lines"], list) or not all(_is_line(line) for line in item["look_lines"]):
            raise ApprovalError("publish_records_missing", 409, "a stored version has invalid look lines")
        for ref in ("narrow_picture_ref", "wide_picture_ref"):
            if item[ref] is not None and not _is_id(item[ref]):
                raise ApprovalError("publish_records_missing", 409, f"a stored version has an invalid {ref}")
        checks = item["measured_checks"]
        if not isinstance(checks, list):
            raise ApprovalError("publish_records_missing", 409, "a stored version has no measured checks list")
        for check in checks:
            entry = _require(check, ("check_name", "passed", "detail"), "measured check")
            if not _is_line(entry["check_name"]) or not isinstance(entry["passed"], bool):
                raise ApprovalError("publish_records_missing", 409, "a stored measured check is malformed")
            if entry["detail"] is not None and not _is_line(entry["detail"]):
                raise ApprovalError("publish_records_missing", 409, "a stored measured check detail is malformed")
    return copy.deepcopy(page)


def check_publish_detail(raw) -> dict:
    detail = _require(raw, ("pages",), "publish_detail")
    if not isinstance(detail["pages"], list) or not detail["pages"]:
        raise ApprovalError("publish_records_missing", 409, "publish_detail needs at least one stored page")
    return {"pages": [check_publish_page(page) for page in detail["pages"]]}


def build_publish_detail_from_stored(pages, object_ref: dict) -> dict:
    """The exact what-goes-live detail, copied from stored page records only."""
    if not isinstance(pages, list) or not pages:
        raise ApprovalError("publish_records_missing", 409, "The stored page records for this publish are not available.")
    stored = [check_publish_page(page) for page in pages]
    if object_ref.get("kind") == "page":
        object_id = str(object_ref.get("id", ""))
        stored = [page for page in stored if object_id == page["page_id"] or object_id.startswith(page["page_id"] + ":")]
    if not stored:
        raise ApprovalError("publish_records_missing", 409, "The stored page records do not name the page to publish.")
    return {"pages": stored}


def check_approval_record(raw) -> dict:
    record = _require(raw, APPROVAL_KEYS, "approval")
    if not all(_is_id(record[key]) for key in ("approval_id", "company_id", "location_id", "run_id")):
        raise ApprovalError("bad_request", 400, "approval ids must be opaque ids")
    check_approval_request(record["request"])
    if record["status"] not in APPROVAL_STATUSES:
        raise ApprovalError("bad_request", 400, "approval status is not a known status")
    decided = record["status"] in ("approved", "changes_requested")
    if decided:
        by = record["decided_by"]
        if not isinstance(by, dict) or set(by) != {"kind", "id"} or by["kind"] != "owner" or not _is_id(by["id"]):
            raise ApprovalError("bad_request", 400, "a decided approval names an owner")
        if not _is_time(record["decided_at"]) or record["decided_in"] not in DECIDED_IN:
            raise ApprovalError("bad_request", 400, "a decided approval names the time and the place")
    elif record["status"] == "pending":
        if record["decided_by"] is not None or record["decided_at"] is not None or record["decided_in"] is not None:
            raise ApprovalError("bad_request", 400, "a pending approval carries no decision")
    else:
        by = record["decided_by"]
        if by is not None and (
            not isinstance(by, dict) or set(by) != {"kind", "id"} or by["kind"] != "owner" or not _is_id(by["id"])
        ):
            raise ApprovalError("bad_request", 400, "decided_by must be an owner or null")
        if record["decided_at"] is not None and not _is_time(record["decided_at"]):
            raise ApprovalError("bad_request", 400, "decided_at must be a UTC time or null")
        if record["decided_in"] is not None and record["decided_in"] not in DECIDED_IN:
            raise ApprovalError("bad_request", 400, "decided_in is not a known place")
    kind = record["request"]["kind"]
    if kind == "publish":
        if record["publish_detail"] is None:
            raise ApprovalError("bad_request", 400, "a publish approval shows exactly what goes live and where")
        check_publish_detail(record["publish_detail"])
    elif record["publish_detail"] is not None:
        raise ApprovalError("bad_request", 400, "only a publish approval carries publish_detail")
    return copy.deepcopy(record)


def same_approval_request(left: dict, right: dict) -> bool:
    """True when two approval records name the same request and the same stored detail."""
    def scope(record: dict) -> str:
        return json.dumps(
            {key: record[key] for key in ("company_id", "approval_id", "location_id", "run_id", "request", "publish_detail")},
            sort_keys=True, separators=(",", ":"), ensure_ascii=False,
        )
    return scope(left) == scope(right)


def to_engine_approval(record: dict) -> dict:
    """The frozen engine `approval` shape (shapes.json): client_id, no publish_detail."""
    checked = check_approval_record(record)
    return {
        "approval_id": checked["approval_id"],
        "client_id": checked["company_id"],
        "location_id": checked["location_id"],
        "run_id": checked["run_id"],
        "request": copy.deepcopy(checked["request"]),
        "status": checked["status"],
        "decided_by": copy.deepcopy(checked["decided_by"]),
        "decided_at": checked["decided_at"],
        "decided_in": checked["decided_in"],
    }


def approval_display(record: dict) -> dict:
    """Everything an approval shows, read from the stored approval record itself."""
    checked = check_approval_record(record)
    request = checked["request"]
    obj = request["object"]
    target = f"{obj['kind']} {obj['id']}" + (f", revision {obj['revision']}" if "revision" in obj else "")
    amount = (
        f"{request['amount']['amount_minor']} {request['amount']['currency']} (minor units)"
        if request["amount"] is not None
        else None
    )
    pages = copy.deepcopy(checked["publish_detail"]["pages"] if checked["publish_detail"] else [])
    goes_live: list[str] = []
    for page in pages:
        goes_live.append(
            f"Goes live: {page['page_name']} ({page['page_id']}) at {page['address'] or 'a live address that is not known yet'}. "
            f"Split: {page['split'] or 'none'}."
        )
        for version in page["versions"]:
            lines = version["look_lines"]
            look = f"{version['look']} - {' '.join(lines)}" if lines else version["look"]
            look_text = look if look.endswith(".") else look + "."
            goes_live.append(f"Version {version['version']} ({version['version_name']}): Look: {look_text}")
            goes_live.append(
                f"Pictures: phone {version['narrow_picture_ref'] or 'none'}, "
                f"desktop {version['wide_picture_ref'] or 'none'}."
            )
            for check in version["measured_checks"]:
                detail = f" ({check['detail']})" if check["detail"] else ""
                goes_live.append(f"Check {check['check_name']}: {'Passed' if check['passed'] else 'Failed'}{detail}.")
    lines = [
        f"Plan: {request['plan']}",
        f"Audience: {request['audience']}",
        f"Action: {request['action']}",
        f"Object: {target}",
    ]
    if amount is not None:
        lines.append(f"Amount: {amount}")
    if "plan_answers" in request:
        times = "once only" if request["plan_answers"]["reentry"] == "ONCE" else "more than once"
        lines.append(f"Follow-up: only drafted, not switched on; one person can go through it {times}.")
    lines.extend([f"Expires: {request['expires_at']}", f"Undo: {request['undo']}", *goes_live])
    return {
        "approval_id": checked["approval_id"],
        "kind": request["kind"],
        "plan": request["plan"],
        "audience": request["audience"],
        "action": request["action"],
        "target": target,
        "undo": request["undo"],
        "expires_at": request["expires_at"],
        "amount": amount,
        "pages": pages,
        "goes_live": goes_live,
        "lines": lines,
    }
