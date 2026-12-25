"""F99 model connection: records, the stored choice, fallback, turns, proofs and sight.

`ModelConnections` is the one way a company's model connections are added, chosen,
tested and used for a turn.  A connection failure never moves a request to another
connection unless the owner stored that fallback by name; otherwise the caller gets
a waiting result with a plain reason.
"""
from __future__ import annotations

import base64
import copy
import secrets
import time
from typing import Any, Callable, Dict, List, Mapping, Optional, Tuple

from . import sight, wire
from .records import (
    ID_RE,
    LOOK_CHECK_STOP,
    LOOK_ROLE,
    InvalidInput,
    LookCheckStopped,
    MemoryStore,
    ModelRequestError,
    ModelStore,
    check_connection,
    check_id,
    check_line,
    connection_entry,
    connection_report_shape,
    load_company_state,
    model_connection_shape,
    time_text,
    utc_now,
)

TEST_TOOL_NAME = "check_connection"
TEST_TOOL = {
    "name": TEST_TOOL_NAME,
    "description": "Confirms the connection can call one tool.",
    "input_schema": {
        "type": "object",
        "properties": {"status": {"type": "string"}},
        "required": ["status"],
    },
}
TEST_QUESTION = "Call the check_connection tool once with status set to ok. Reply with that tool call only."
SIGHT_QUESTION = "Read the code word in this picture and reply with only the code word."


class ModelConnections:
    """The company's model connections: records with no key, stored choices and proofs."""

    def __init__(
        self,
        store: Optional[ModelStore] = None,
        *,
        secret_reader: Optional[Callable[[str], Any]] = None,
        clock: Optional[Callable[[], Any]] = None,
        sleep: Optional[Callable[[float], Any]] = None,
        timeout: float = 30,
    ) -> None:
        self.store: ModelStore = store if store is not None else MemoryStore()
        self.secret_reader = secret_reader
        self.clock = clock or utc_now
        self.sleep = sleep if sleep is not None else time.sleep
        self.timeout = timeout

    def _state(self, company_id: str) -> Dict[str, Any]:
        return load_company_state(self.store, company_id)

    def _save(self, state: Dict[str, Any]) -> None:
        self.store.save(state["company_id"], state)

    def _now_text(self) -> str:
        return time_text(self.clock())

    def add_connection(
        self,
        company_id: str,
        *,
        connection_name: str,
        kind: str,
        address: str,
        key_name: Optional[str] = None,
        connection_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Store one connection record.  The key's value is never part of it."""
        state = self._state(company_id)
        if connection_id is None:
            connection_id = "conn_" + secrets.token_hex(6)
            while connection_id in state["connections"]:
                connection_id = "conn_" + secrets.token_hex(6)
        else:
            connection_id = check_id(connection_id, "connection_id")
        if connection_id in state["connections"]:
            raise InvalidInput(f"connection {connection_id!r} is already in this company")
        record = check_connection({
            "connection_id": connection_id,
            "company_id": state["company_id"],
            "connection_name": connection_name,
            "kind": kind,
            "address": address,
            "key_name": key_name,
        })
        state["connections"][connection_id] = record
        self._save(state)
        return copy.deepcopy(record)

    def list_connections(self, company_id: str) -> List[Dict[str, Any]]:
        state = self._state(company_id)
        return [copy.deepcopy(state["connections"][cid]) for cid in sorted(state["connections"])]

    def choose_connection(self, company_id: str, connection_id: str) -> Dict[str, Any]:
        """Store the one chosen connection.  Nothing else is switched or changed."""
        state = self._state(company_id)
        connection_id = check_id(connection_id, "connection_id")
        connection = state["connections"].get(connection_id)
        if connection is None:
            raise InvalidInput(f"connection {connection_id!r} is not in this company")
        state["chosen_connection_id"] = connection_id
        self._save(state)
        return copy.deepcopy(connection)

    def allow_fallback(self, company_id: str, connection_id: str, *, owner_id: str, model: Optional[str] = None) -> Dict[str, Any]:
        """Store a named fallback the owner allowed.  Without this no other connection is used."""
        state = self._state(company_id)
        connection_id = check_id(connection_id, "connection_id")
        owner_id = check_id(owner_id, "owner_id")
        if connection_id not in state["connections"]:
            raise InvalidInput(f"connection {connection_id!r} is not in this company")
        if model is not None:
            model = check_line(model, "model")
        fallback = {
            "connection_id": connection_id,
            "model": model,
            "allowed_by": owner_id,
            "allowed_at": self._now_text(),
        }
        state["fallback"] = fallback
        self._save(state)
        return copy.deepcopy(fallback)

    def set_role_model(self, company_id: str, role: str, model: str) -> None:
        """Which model fills a role.  It is a setting, never a name in this code."""
        state = self._state(company_id)
        role = check_id(role, "role")
        state["models"][role] = check_line(model, "model")
        self._save(state)

    def route_for(self, company_id: str, role: str) -> Optional[Dict[str, Any]]:
        """The engine's `model_connection` shape for one role, or None when not set."""
        state = self._state(company_id)
        role = check_id(role, "role")
        chosen_id = state.get("chosen_connection_id")
        connection = state["connections"].get(chosen_id) if chosen_id else None
        model = state["models"].get(role)
        if not isinstance(connection, dict) or not isinstance(model, str) or not model:
            return None
        return model_connection_shape(connection, role, model)

    def _entries(self, state: Mapping[str, Any]) -> List[Dict[str, Any]]:
        chosen_id = state.get("chosen_connection_id")
        entries = []
        for connection_id in sorted(state["connections"]):
            connection = state["connections"][connection_id]
            entries.append(connection_entry(connection, state["proofs"].get(connection_id), connection_id == chosen_id))
        return entries

    def model_connections_report(self, company_id: str) -> List[Dict[str, Any]]:
        """The model_connections list of the app contract's `connection-report`."""
        return self._entries(self._state(company_id))

    def connection_report(self, company_id: str, convert_and_flow: Mapping[str, Any], *, now: Optional[Any] = None) -> Dict[str, Any]:
        """The whole `connection-report` shape; callers pass Convert & Flow's state."""
        state = self._state(company_id)
        when = now if now is not None else self.clock()
        return connection_report_shape(self._entries(state), convert_and_flow, time_text(when))

    def _fallback(self, state: Mapping[str, Any], role_model: str) -> Optional[Tuple[Dict[str, Any], str]]:
        fallback = state.get("fallback")
        if not isinstance(fallback, dict):
            return None
        allowed_by = fallback.get("allowed_by")
        if not isinstance(allowed_by, str) or not ID_RE.match(allowed_by):
            return None
        connection_id = fallback.get("connection_id")
        raw = state["connections"].get(connection_id)
        if not isinstance(raw, dict):
            return None
        try:
            connection = check_connection(raw)
            model = check_line(fallback.get("model") if fallback.get("model") is not None else role_model, "model")
        except InvalidInput:
            return None
        return connection, model

    @staticmethod
    def _waiting(reason: str, *, connection_id: Optional[str] = None, attempts: int = 0) -> Dict[str, Any]:
        return {
            "state": "waiting",
            "waiting_on": "model",
            "connection_id": connection_id,
            "reason": reason,
            "attempts": attempts,
        }

    def turn(
        self, company_id: str, role: str, messages: Any, tools: Any = (), *, max_tokens: int = 65536
    ) -> Dict[str, Any]:
        """Run one turn on the chosen connection, or wait with a plain reason."""
        company_id = check_id(company_id, "company_id")
        role = check_id(role, "role")
        wire.check_turn_input(messages, tools)
        state = self._state(company_id)
        chosen_id = state.get("chosen_connection_id")
        if not chosen_id:
            return self._waiting("No model connection is chosen for this company.")
        raw = state["connections"].get(chosen_id)
        if not isinstance(raw, dict):
            return self._waiting("The chosen model connection is no longer in this company.", connection_id=chosen_id)
        try:
            connection = check_connection(raw)
        except InvalidInput:
            return self._waiting("The chosen model connection record is not valid.", connection_id=chosen_id)
        model = state["models"].get(role)
        if not isinstance(model, str) or not model:
            return self._waiting(f"No model is set for the role '{role}'.", connection_id=chosen_id)

        try:
            result = wire.complete_turn(
                connection, model, messages, tools,
                secret_reader=self.secret_reader, sleep=self.sleep, timeout=self.timeout,
                max_tokens=max_tokens,
            )
        except ModelRequestError as first:
            chosen_reason = f"The model connection '{connection['connection_name']}' did not answer: {first.reason}"
            fallback = self._fallback(state, model)
            if fallback is None:
                return self._waiting(chosen_reason, connection_id=chosen_id, attempts=first.attempts)
            fallback_connection, fallback_model = fallback
            try:
                result = wire.complete_turn(
                    fallback_connection, fallback_model, messages, tools,
                    secret_reader=self.secret_reader, sleep=self.sleep, timeout=self.timeout,
                    max_tokens=max_tokens,
                )
            except ModelRequestError as second:
                reason = (
                    f"{chosen_reason} "
                    f"The owner-allowed fallback '{fallback_connection['connection_name']}' also did not answer: {second.reason}"
                )
                return self._waiting(reason, connection_id=chosen_id, attempts=first.attempts + second.attempts)
            result["state"] = "done"
            result["fallback_used"] = True
            result["notice"] = (
                f"The chosen connection '{connection['connection_name']}' failed, so the owner-allowed "
                f"fallback '{fallback_connection['connection_name']}' was used."
            )
            return result

        result["state"] = "done"
        result["fallback_used"] = False
        result["notice"] = None
        return result

    def test_connection(self, company_id: str, connection_id: str, *, model: Optional[str] = None, role: Optional[str] = None) -> Dict[str, Any]:
        """Ask one test question that needs one tool call; store it as the last proof."""
        state = self._state(company_id)
        connection_id = check_id(connection_id, "connection_id")
        raw = state["connections"].get(connection_id)
        if raw is None:
            raise InvalidInput(f"connection {connection_id!r} is not in this company")
        connection = check_connection(raw)
        now = self._now_text()
        previous = state["proofs"].get(connection_id) or {}
        proof: Dict[str, Any] = {
            "kind": "test_question_tool_call",
            "passed": False,
            "at": now,
            "reason": None,
            "tool_name": None,
            "attempts": 0,
            "last_passed_at": previous.get("last_passed_at"),
        }
        if role is not None:
            role = check_id(role, "role")
        if model is None:
            model = state["models"].get(role or "agent")
        if not isinstance(model, str) or not model:
            proof["reason"] = "No model is set for this connection test."
        else:
            model = check_line(model, "model")
            messages = [{"role": "user", "content": TEST_QUESTION}]
            try:
                result = wire.complete_turn(
                    connection, model, messages, [TEST_TOOL],
                    secret_reader=self.secret_reader, sleep=self.sleep, timeout=self.timeout,
                )
            except ModelRequestError as err:
                proof["reason"] = f"The test question failed: {err.reason}"
                proof["attempts"] = err.attempts
            else:
                proof["attempts"] = result["attempts"]
                calls = result["tool_calls"]
                if calls:
                    proof["tool_name"] = calls[0]["name"]
                if len(calls) == 1 and calls[0]["name"] == TEST_TOOL_NAME:
                    proof["passed"] = True
                    proof["last_passed_at"] = now
                elif not calls:
                    proof["reason"] = "The model answered without calling the test tool."
                elif len(calls) > 1:
                    proof["reason"] = "The model called more than one tool."
                else:
                    proof["reason"] = "The model called a different tool."
        state["proofs"][connection_id] = proof
        self._save(state)
        return copy.deepcopy(proof)

    def sight_test(self, company_id: str, *, role: str = LOOK_ROLE, code_word: Optional[str] = None) -> Dict[str, Any]:
        """Show a picture with a code word; the model must read the whole word back."""
        state = self._state(company_id)
        role = check_id(role, "role")
        now = self._now_text()
        word = sight.make_code_word() if code_word is None else sight.check_code_word(code_word)
        chosen_id = state.get("chosen_connection_id")
        raw = state["connections"].get(chosen_id) if chosen_id else None
        connection = None
        if isinstance(raw, dict):
            try:
                connection = check_connection(raw)
            except InvalidInput:
                connection = None
        model = state["models"].get(role)
        proof: Dict[str, Any] = {
            "role": role,
            "connection_id": connection["connection_id"] if connection else None,
            "model": model if isinstance(model, str) else None,
            "passed": False,
            "at": now,
            "reason": None,
            "code_word": word,
            "answer": None,
            "attempts": 0,
        }
        if connection is None:
            proof["reason"] = "No model connection is chosen for this company."
        elif not isinstance(model, str) or not model:
            proof["reason"] = f"No model is set for the role '{role}'."
        else:
            encoded = base64.b64encode(sight.make_code_picture_png(word)).decode("ascii")
            messages = [{
                "role": "user",
                "content": [
                    {"type": "text", "text": SIGHT_QUESTION},
                    {"type": "image", "media_type": "image/png", "data": encoded},
                ],
            }]
            try:
                result = wire.complete_turn(
                    connection, model, messages, (),
                    secret_reader=self.secret_reader, sleep=self.sleep, timeout=self.timeout,
                    max_tokens=16384,  # one word, but a model that thinks first spends thousands on it
                )
            except ModelRequestError as err:
                proof["reason"] = f"The sight test failed: {err.reason}"
                proof["attempts"] = err.attempts
            else:
                proof["attempts"] = result["attempts"]
                proof["answer"] = result["text"].strip()
                if sight.code_word_matches(proof["answer"], word):
                    proof["passed"] = True
                else:
                    proof["reason"] = "The model did not read the code word back."
        state["sight_proofs"][role] = proof
        self._save(state)
        return copy.deepcopy(proof)

    def look_check_gate(self, company_id: str, *, role: str = LOOK_ROLE) -> bool:
        """Stop the look check unless a model that passed the sight test is connected now."""
        state = self._state(company_id)
        role = check_id(role, "role")
        chosen_id = state.get("chosen_connection_id")
        connection = state["connections"].get(chosen_id) if chosen_id else None
        model = state["models"].get(role)
        proof = state["sight_proofs"].get(role)
        if (
            not isinstance(connection, dict)
            or not isinstance(model, str)
            or not model
            or not isinstance(proof, dict)
            or not proof.get("passed")
            or proof.get("connection_id") != connection.get("connection_id")
            or proof.get("model") != model
        ):
            raise LookCheckStopped(LOOK_CHECK_STOP)
        return True
