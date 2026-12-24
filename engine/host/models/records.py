"""Connection records, stored company state and report shapes for F99.

A connection record carries a name, a kind, an address and the NAME of its key in
Vault.  It never carries the key value.  Every read and write names its company.
"""
from __future__ import annotations

import copy
import json
import re
from datetime import datetime, timezone
from typing import Any, Dict, Mapping, Optional, Protocol

CONNECTION_KINDS = ("9router_style", "provider_style")

# The two wire formats: chat completions and messages.
WIRE_FORMAT_BY_KIND = {
    "9router_style": "openai_chat",
    "provider_style": "anthropic_messages",
}

LOOK_ROLE = "look"
LOOK_CHECK_STOP = "no model here can see pictures"
MAX_ATTEMPTS = 3

CONNECTION_FIELDS = (
    "connection_id",
    "company_id",
    "connection_name",
    "kind",
    "address",
    "key_name",
)

ID_RE = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$")
KEY_NAME_RE = re.compile(r"^[A-Z][A-Z0-9_]{1,79}$")
ADDRESS_RE = re.compile(r"^https?://[^\s@]+$")
TIME_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$")


class ModelsError(Exception):
    """Base class for F99 refusals and failures."""


class InvalidInput(ModelsError):
    """A record or call broke the contract; nothing was stored."""


class ModelRequestError(ModelsError):
    """One connection gave no usable answer.  `reason` is plain words, never a value."""

    def __init__(self, code: str, reason: str, *, attempts: int = 1):
        super().__init__(reason)
        self.code = code
        self.reason = reason
        self.attempts = attempts


class LookCheckStopped(ModelsError):
    """The look check stops because no model that passed the sight test is connected."""


def utc_now() -> datetime:
    return datetime.now(timezone.utc)


def time_text(when: Optional[datetime] = None) -> str:
    """UTC to the second, the contract's one time form."""
    when = when or utc_now()
    if when.tzinfo is None:
        when = when.replace(tzinfo=timezone.utc)
    return when.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def check_id(value: Any, field: str) -> str:
    if not isinstance(value, str) or not ID_RE.match(value):
        raise InvalidInput(f"{field} is not a plain id")
    return value


def check_line(value: Any, field: str, max_length: int = 200) -> str:
    if not isinstance(value, str) or not value.strip():
        raise InvalidInput(f"{field} must be words, not empty")
    if len(value) > max_length or "\n" in value or "\r" in value:
        raise InvalidInput(f"{field} must be one line of at most {max_length} characters")
    return value


def check_connection(record: Mapping[str, Any]) -> Dict[str, Any]:
    """The one door for a connection record: exact fields, no key value."""
    if not isinstance(record, dict):
        raise InvalidInput("a connection record is an object")
    extra = [field for field in record if field not in CONNECTION_FIELDS]
    if extra:
        raise InvalidInput(
            f"a connection record has no field {extra[0]!r}; "
            "a key is kept in Vault and only its name goes in key_name"
        )
    missing = [field for field in CONNECTION_FIELDS if field not in record]
    if missing:
        raise InvalidInput(f"a connection record is missing {missing[0]!r}")
    kind = record["kind"]
    if kind not in CONNECTION_KINDS:
        raise InvalidInput("kind must be 9router_style or provider_style")
    address = record["address"]
    if not isinstance(address, str) or not ADDRESS_RE.match(address):
        raise InvalidInput("address must be an http or https address with no spaces or sign-in")
    key_name = record["key_name"]
    if key_name is not None and (not isinstance(key_name, str) or not KEY_NAME_RE.match(key_name)):
        raise InvalidInput("key_name must be a Vault name like MODEL_API_KEY, never a key value")
    return {
        "connection_id": check_id(record["connection_id"], "connection_id"),
        "company_id": check_id(record["company_id"], "company_id"),
        "connection_name": check_line(record["connection_name"], "connection_name", 120),
        "kind": kind,
        "address": address,
        "key_name": key_name,
    }


def model_connection_shape(connection: Mapping[str, Any], role: str, model: str) -> Dict[str, Any]:
    """The engine's `model_connection` shape: how to reach the model for one role."""
    conn = check_connection(dict(connection))
    return {
        "role": check_id(role, "role"),
        "address": conn["address"],
        "wire_format": WIRE_FORMAT_BY_KIND[conn["kind"]],
        "key_name": conn["key_name"],
        "model": check_line(model, "model"),
        "local": False,
    }


def new_state(company_id: str) -> Dict[str, Any]:
    return {
        "company_id": check_id(company_id, "company_id"),
        "connections": {},
        "chosen_connection_id": None,
        "fallback": None,
        "models": {},
        "proofs": {},
        "sight_proofs": {},
    }


class ModelStore(Protocol):
    """Where a company's connection state is kept.  F95's cloud adapter fits this."""

    def load(self, company_id: str) -> Dict[str, Any]:
        ...

    def save(self, company_id: str, state: Dict[str, Any]) -> None:
        ...


class MemoryStore:
    """A stand-in store for tests and callers before an adapter is wired."""

    def __init__(self) -> None:
        self._states: Dict[str, str] = {}

    def load(self, company_id: str) -> Dict[str, Any]:
        raw = self._states.get(company_id)
        return json.loads(raw) if raw is not None else new_state(company_id)

    def save(self, company_id: str, state: Dict[str, Any]) -> None:
        self._states[company_id] = json.dumps(state, sort_keys=True)


def load_company_state(store: ModelStore, company_id: str) -> Dict[str, Any]:
    company_id = check_id(company_id, "company_id")
    raw = store.load(company_id)
    if not isinstance(raw, dict):
        raise InvalidInput("the store did not return a company state")
    state = copy.deepcopy(raw)
    for key, value in new_state(company_id).items():
        state.setdefault(key, value)
    if state.get("company_id") != company_id:
        raise InvalidInput("the store returned another company's state")
    return state


def connection_entry(connection: Mapping[str, Any], proof: Optional[Mapping[str, Any]], chosen: bool) -> Dict[str, Any]:
    proof = proof or {}
    return {
        "connection_id": connection["connection_id"],
        "connection_name": connection["connection_name"],
        "kind": connection["kind"],
        "healthy": bool(proof.get("passed", False)),
        "chosen": bool(chosen),
        "last_passed_at": proof.get("last_passed_at"),
    }


def check_convert_and_flow(value: Any) -> Dict[str, Any]:
    if not isinstance(value, dict) or set(value) != {"state", "last_worked_at", "note"}:
        raise InvalidInput("a Convert & Flow state has state, last_worked_at and note")
    if value["state"] not in ("linked", "not_linked", "needs_attention"):
        raise InvalidInput("Convert & Flow state must be linked, not_linked or needs_attention")
    last_worked = value["last_worked_at"]
    if last_worked is not None and (not isinstance(last_worked, str) or not TIME_RE.match(last_worked)):
        raise InvalidInput("last_worked_at must be a UTC time to the second or null")
    note = value["note"]
    if note is not None:
        note = check_line(note, "note")
    return {"state": value["state"], "last_worked_at": last_worked, "note": note}


def connection_report_shape(entries: Any, convert_and_flow: Any, checked_at: str) -> Dict[str, Any]:
    """The app contract's `connection-report` shape (F64).  No key or value in it."""
    if not isinstance(entries, list):
        raise InvalidInput("model_connections is a list")
    if sum(1 for entry in entries if entry.get("chosen")) > 1:
        raise InvalidInput("at most one model connection is chosen")
    if not isinstance(checked_at, str) or not TIME_RE.match(checked_at):
        raise InvalidInput("checked_at must be a UTC time to the second")
    return {
        "checked_at": checked_at,
        "model_connections": copy.deepcopy(entries),
        "convert_and_flow": check_convert_and_flow(convert_and_flow),
        "browser": {"lane": "cloud_browser"},
    }
