"""F99 model connection tests: stand-in servers on loopback only, no network beyond it."""
from __future__ import annotations

import base64
import copy
import inspect
import json
import struct
import sys
import threading
import unittest
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[3]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from engine.host.models import (  # noqa: E402
    CONNECTION_FIELDS,
    LOOK_CHECK_STOP,
    MAX_ATTEMPTS,
    InvalidInput,
    LookCheckStopped,
    MemoryStore,
    ModelConnections,
    check_connection,
)
from engine.host.models import ModelRequestError, sight, wire  # noqa: E402

TOOLS = [{
    "name": "make_page",
    "description": "Make a page.",
    "input_schema": {
        "type": "object",
        "properties": {"page_key": {"type": "string"}},
        "required": ["page_key"],
    },
}]

STAND_IN_SECRETS = {
    "ROUTER_KEY": "stand-in-router-value",
    "PROVIDER_KEY": "stand-in-provider-value",
    "MODEL_KEY_NAME": "planted-secret-value-123",
}


def stand_in_secret_reader(name):
    return STAND_IN_SECRETS.get(name)


class Clock:
    def __init__(self):
        self.current = datetime(2026, 12, 22, 14, 30, 0, tzinfo=timezone.utc)

    def __call__(self):
        value = self.current
        self.current = self.current + timedelta(seconds=60)
        return value


class Sleeper:
    def __init__(self):
        self.calls = []

    def __call__(self, seconds):
        self.calls.append(seconds)


class _StandInHandler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length)
        try:
            body = json.loads(raw.decode("utf-8"))
        except Exception:
            body = None
        stand_in = self.server.stand_in
        with stand_in.lock:
            stand_in.requests.append({
                "path": self.path,
                "headers": {key.lower(): value for key, value in self.headers.items()},
                "body": body,
                "raw": raw,
            })
            if len(stand_in.responses) > 1:
                status, payload = stand_in.responses.pop(0)
            else:
                status, payload = stand_in.responses[0]
        if isinstance(payload, (dict, list)):
            data = json.dumps(payload).encode("utf-8")
        elif isinstance(payload, str):
            data = payload.encode("utf-8")
        else:
            data = payload
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


class StandIn:
    def __init__(self, *responses):
        self.responses = list(responses)
        self.requests = []
        self.lock = threading.Lock()
        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), _StandInHandler)
        self.httpd.daemon_threads = True
        self.httpd.stand_in = self
        self.thread = threading.Thread(target=self.httpd.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        self.thread.start()
        self.address = f"http://127.0.0.1:{self.httpd.server_address[1]}/v1"

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=5)

    def request_count(self):
        with self.lock:
            return len(self.requests)

    def request(self, index=0):
        with self.lock:
            return copy.deepcopy(self.requests[index])


def openai_tool_call(name="make_page", arguments=None, call_id="call_1", text=None):
    return (200, {
        "id": "chatcmpl-1",
        "object": "chat.completion",
        "choices": [{
            "index": 0,
            "message": {
                "role": "assistant",
                "content": text,
                "tool_calls": [{
                    "id": call_id,
                    "type": "function",
                    "function": {"name": name, "arguments": json.dumps(arguments or {}, sort_keys=True)},
                }],
            },
            "finish_reason": "tool_calls",
        }],
    })


def openai_text(text, finish_reason="stop"):
    return (200, {
        "id": "chatcmpl-2",
        "object": "chat.completion",
        "choices": [{
            "index": 0,
            "message": {"role": "assistant", "content": text},
            "finish_reason": finish_reason,
        }],
    })


def anthropic_tool_call(name="make_page", arguments=None, call_id="toolu_1", text="Working on it."):
    content = []
    if text:
        content.append({"type": "text", "text": text})
    content.append({"type": "tool_use", "id": call_id, "name": name, "input": arguments or {}})
    return (200, {"id": "msg_1", "type": "message", "role": "assistant", "content": content, "stop_reason": "tool_use"})


def anthropic_text(text, stop_reason="end_turn"):
    return (200, {
        "id": "msg_2",
        "type": "message",
        "role": "assistant",
        "content": [{"type": "text", "text": text}],
        "stop_reason": stop_reason,
    })


class TestTwoWireFormats(unittest.TestCase):
    def test_9router_style_completes_a_turn_with_one_tool_call_in_its_format(self):
        server = StandIn(openai_tool_call("make_page", {"page_key": "solo"}), openai_text("Done."))
        self.addCleanup(server.close)
        models = ModelConnections(secret_reader=stand_in_secret_reader, sleep=Sleeper(), clock=Clock())
        connection = models.add_connection(
            "company-a", connection_name="Example router", kind="9router_style",
            address=server.address, key_name="ROUTER_KEY",
        )
        models.choose_connection("company-a", connection["connection_id"])
        models.set_role_model("company-a", "agent", "setting-agent-model")

        result = models.turn("company-a", "agent", [{"role": "user", "content": "Make the solo page."}], TOOLS)
        self.assertEqual(result["state"], "done")
        self.assertEqual(result["stop_reason"], "tool_use")
        self.assertEqual(result["tool_calls"], [{"id": "call_1", "name": "make_page", "arguments": {"page_key": "solo"}}])
        self.assertEqual(result["text"], "")
        self.assertEqual(result["attempts"], 1)
        self.assertEqual(result["model"], "setting-agent-model")
        self.assertFalse(result["fallback_used"])
        self.assertIsNone(result["notice"])
        self.assertEqual(server.request_count(), 1)

        request = server.request(0)
        self.assertEqual(request["path"], "/v1/chat/completions")
        self.assertEqual(request["headers"].get("authorization"), "Bearer stand-in-router-value")
        self.assertNotIn("x-api-key", request["headers"])
        self.assertEqual(request["body"]["model"], "setting-agent-model")
        self.assertEqual(request["body"]["messages"], [{"role": "user", "content": "Make the solo page."}])
        self.assertEqual(request["body"]["tools"], [{
            "type": "function",
            "function": {"name": "make_page", "description": "Make a page.", "parameters": TOOLS[0]["input_schema"]},
        }])

        follow = models.turn("company-a", "agent", [
            {"role": "user", "content": "Make the solo page."},
            {"role": "assistant", "content": "", "tool_calls": [{"id": "call_1", "name": "make_page", "arguments": {"page_key": "solo"}}]},
            {"role": "tool", "tool_call_id": "call_1", "content": "page made"},
        ], TOOLS)
        self.assertEqual(follow["text"], "Done.")
        self.assertEqual(follow["stop_reason"], "end_turn")
        second = server.request(1)
        self.assertEqual(second["body"]["messages"][1], {
            "role": "assistant",
            "content": None,
            "tool_calls": [{
                "id": "call_1",
                "type": "function",
                "function": {"name": "make_page", "arguments": '{"page_key":"solo"}'},
            }],
        })
        self.assertEqual(second["body"]["messages"][2], {"role": "tool", "tool_call_id": "call_1", "content": "page made"})
        self.assertNotIn("stand-in-router-value", json.dumps(result, sort_keys=True))

    def test_provider_style_completes_a_turn_with_one_tool_call_in_its_format(self):
        server = StandIn(anthropic_tool_call("make_page", {"page_key": "solo"}, text="Working on it."), anthropic_text("Done."))
        self.addCleanup(server.close)
        models = ModelConnections(secret_reader=stand_in_secret_reader, sleep=Sleeper(), clock=Clock())
        connection = models.add_connection(
            "company-a", connection_name="Example provider", kind="provider_style",
            address=server.address, key_name="PROVIDER_KEY",
        )
        models.choose_connection("company-a", connection["connection_id"])
        models.set_role_model("company-a", "agent", "setting-provider-model")

        self.assertEqual(models.route_for("company-a", "agent"), {
            "role": "agent",
            "address": server.address,
            "wire_format": "anthropic_messages",
            "key_name": "PROVIDER_KEY",
            "model": "setting-provider-model",
            "local": False,
        })

        result = models.turn("company-a", "agent", [
            {"role": "system", "content": "Be brief."},
            {"role": "user", "content": "Make the solo page."},
        ], TOOLS)
        self.assertEqual(result["state"], "done")
        self.assertEqual(result["text"], "Working on it.")
        self.assertEqual(result["stop_reason"], "tool_use")
        self.assertEqual(result["tool_calls"], [{"id": "toolu_1", "name": "make_page", "arguments": {"page_key": "solo"}}])
        self.assertEqual(result["attempts"], 1)
        self.assertEqual(result["model"], "setting-provider-model")

        request = server.request(0)
        self.assertEqual(request["path"], "/v1/messages")
        self.assertEqual(request["headers"].get("x-api-key"), "stand-in-provider-value")
        self.assertEqual(request["headers"].get("anthropic-version"), "2023-06-01")
        self.assertNotIn("authorization", request["headers"])
        self.assertEqual(request["body"]["model"], "setting-provider-model")
        self.assertIsInstance(request["body"]["max_tokens"], int)
        self.assertGreater(request["body"]["max_tokens"], 0)
        self.assertEqual(request["body"]["system"], "Be brief.")
        self.assertEqual(request["body"]["messages"], [{"role": "user", "content": "Make the solo page."}])
        self.assertEqual(request["body"]["tools"], [{
            "name": "make_page",
            "description": "Make a page.",
            "input_schema": TOOLS[0]["input_schema"],
        }])

        follow = models.turn("company-a", "agent", [
            {"role": "system", "content": "Be brief."},
            {"role": "user", "content": "Make the solo page."},
            {"role": "assistant", "content": "", "tool_calls": [{"id": "call_1", "name": "make_page", "arguments": {"page_key": "solo"}}]},
            {"role": "tool", "tool_call_id": "call_1", "content": "page made"},
        ], TOOLS)
        self.assertEqual(follow["text"], "Done.")
        self.assertEqual(follow["stop_reason"], "end_turn")
        second = server.request(1)
        self.assertEqual(second["body"]["system"], "Be brief.")
        self.assertEqual(second["body"]["messages"][1], {
            "role": "assistant",
            "content": [{"type": "tool_use", "id": "call_1", "name": "make_page", "input": {"page_key": "solo"}}],
        })
        self.assertEqual(second["body"]["messages"][2], {
            "role": "user",
            "content": [{"type": "tool_result", "tool_use_id": "call_1", "content": "page made"}],
        })
        self.assertNotIn("stand-in-provider-value", json.dumps(result, sort_keys=True))


class TestThinkingGoesBack(unittest.TestCase):
    """A provider refuses the next request of a tool turn when the model's own thinking is not in it."""

    def ask_twice(self, kind, first):
        servers = [StandIn(first, openai_text("Done.") if kind == "9router_style" else anthropic_text("Done.")),
                   StandIn(openai_text("Done.") if kind == "9router_style" else anthropic_text("Done."))]
        models = ModelConnections(secret_reader=stand_in_secret_reader, sleep=Sleeper(), clock=Clock())
        for server, name in zip(servers, ("one", "two")):
            self.addCleanup(server.close)
            models.add_connection("company-a", connection_name=name, kind=kind, address=server.address, key_name="ROUTER_KEY", connection_id=name)
        models.set_role_model("company-a", "agent", "setting-model")
        models.choose_connection("company-a", "one")
        ask = [{"role": "user", "content": "Make the solo page."}]
        said = models.turn("company-a", "agent", ask, TOOLS)
        self.assertNotIn("SECRET-THOUGHT", json.dumps([said["text"], said["tool_calls"], said["notice"]]))
        kept = json.loads(json.dumps(said.get("thinking")))  # as the turn state keeps it
        ask += [{"role": "assistant", "content": said["text"], "tool_calls": said["tool_calls"], "thinking": kept},
                {"role": "tool", "tool_call_id": said["tool_calls"][0]["id"], "content": "page made"}]
        models.turn("company-a", "agent", ask, TOOLS)
        models.choose_connection("company-a", "two")
        models.turn("company-a", "agent", ask, TOOLS)
        return servers[0].request(1)["body"]["messages"][1], servers[1].request(0)["body"]["messages"][1]

    def test_chat_format_thinking_goes_back_to_the_connection_that_gave_it_only(self):
        status, body = openai_tool_call("make_page", {"page_key": "solo"})
        thinking = {"reasoning_content": "SECRET-THOUGHT", "reasoning_details": [{"type": "reasoning.text", "text": "SECRET-THOUGHT", "signature": "s"}]}
        body["choices"][0]["message"].update(thinking, reasoning=None)
        back, other = self.ask_twice("9router_style", (status, body))
        self.assertEqual({name: back.get(name) for name in thinking}, thinking)
        self.assertNotIn("reasoning", back)
        self.assertEqual(back["tool_calls"], other["tool_calls"])
        self.assertNotIn("SECRET-THOUGHT", json.dumps(other))

    def test_messages_format_thinking_goes_back_whole_and_in_its_place_to_the_connection_that_gave_it_only(self):
        content = [{"type": "thinking", "thinking": "SECRET-THOUGHT", "signature": "s1"}, {"type": "text", "text": "Working "},
                   {"type": "redacted_thinking", "data": "xyz"}, {"type": "text", "text": "on it."},
                   {"type": "tool_use", "id": "toolu_1", "name": "make_page", "input": {"page_key": "solo"}}]
        back, other = self.ask_twice("provider_style", (200, {"content": content, "stop_reason": "tool_use"}))
        self.assertEqual(back, {"role": "assistant", "content": content})
        self.assertEqual(other["content"], [{"type": "text", "text": "Working on it."}, content[-1]])


class TestMaxTokens(unittest.TestCase):
    def test_a_model_that_allows_a_shorter_answer_is_asked_again_with_less_room(self):
        """Claude Haiku 4.5 allows 64,000 tokens, others 16,384 or 8,192: each refuses more with HTTP 400."""
        refused = (400, {"error": {"message": "max_tokens is too large"}})
        for kind, reply in (("9router_style", openai_text("Done.")), ("provider_style", anthropic_text("Done."))):
            for refusals, rooms in ((1, [65536, 32768]), (3, [65536, 32768, 16384, 8192]), (9, [65536, 32768, 16384, 8192, 4096])):
                with self.subTest(kind=kind, refusals=refusals):
                    server = StandIn(*[refused] * refusals, reply)
                    self.addCleanup(server.close)
                    connection = {"connection_id": "c1", "company_id": "company-a", "connection_name": "One", "kind": kind,
                                  "address": server.address, "key_name": None}
                    ask = lambda: wire.complete_turn(connection, "a-model", [{"role": "user", "content": "Hi."}], max_tokens=65536)  # noqa: E731
                    if refusals == 9:  # refused for another reason: it ends, and says so
                        with self.assertRaisesRegex(ModelRequestError, "HTTP 400"):
                            ask()
                    else:
                        self.assertEqual(ask()["text"], "Done.")
                    self.assertEqual([one["body"]["max_tokens"] for one in server.requests], rooms)

    def test_turn_max_tokens_reaches_both_wire_formats_and_leaves_room_to_think(self):
        cases = (
            ("9router_style", "ROUTER_KEY", "Example router", openai_text("Done.")),
            ("provider_style", "PROVIDER_KEY", "Example provider", anthropic_text("Done.")),
        )
        for kind, key_name, connection_name, reply in cases:
            with self.subTest(kind=kind):
                server = StandIn(reply, reply)
                self.addCleanup(server.close)
                models = ModelConnections(secret_reader=stand_in_secret_reader, sleep=Sleeper(), clock=Clock())
                connection = models.add_connection(
                    "company-a", connection_name=connection_name, kind=kind,
                    address=server.address, key_name=key_name,
                )
                models.choose_connection("company-a", connection["connection_id"])
                models.set_role_model("company-a", "agent", "setting-agent-model")

                chosen_result = models.turn(
                    "company-a", "agent", [{"role": "user", "content": "Hello."}], TOOLS, max_tokens=3000
                )
                self.assertEqual(chosen_result["state"], "done")
                self.assertEqual(server.request(0)["body"]["max_tokens"], 3000)

                default_result = models.turn(
                    "company-a", "agent", [{"role": "user", "content": "Hello."}], TOOLS
                )
                self.assertEqual(default_result["state"], "done")
                self.assertEqual(server.request(1)["body"]["max_tokens"], 65536)

    def test_turn_max_tokens_reaches_the_owner_allowed_fallback(self):
        chosen_server = StandIn((500, {"error": "down"}))
        fallback_server = StandIn(anthropic_text("Fallback done."))
        self.addCleanup(chosen_server.close)
        self.addCleanup(fallback_server.close)
        models = ModelConnections(secret_reader=stand_in_secret_reader, sleep=Sleeper(), clock=Clock())
        chosen = models.add_connection(
            "company-a", connection_name="Example router", kind="9router_style",
            address=chosen_server.address, key_name="ROUTER_KEY", connection_id="conn_chosen",
        )
        fallback = models.add_connection(
            "company-a", connection_name="Example provider", kind="provider_style",
            address=fallback_server.address, key_name="PROVIDER_KEY", connection_id="conn_fallback",
        )
        models.choose_connection("company-a", chosen["connection_id"])
        models.set_role_model("company-a", "agent", "setting-agent-model")
        models.allow_fallback("company-a", fallback["connection_id"], owner_id="owner-a")

        result = models.turn(
            "company-a", "agent", [{"role": "user", "content": "Hello."}], TOOLS, max_tokens=3000
        )
        self.assertEqual(result["state"], "done")
        self.assertTrue(result["fallback_used"])
        self.assertEqual(fallback_server.request(0)["body"]["max_tokens"], 3000)


class TestRecordsAndProofs(unittest.TestCase):
    def test_no_model_name_in_models_source_and_models_are_settings(self):
        source_dir = REPO_ROOT / "engine" / "host" / "models"
        files = sorted(source_dir.glob("*.py"))
        self.assertTrue(files)
        banned = ("gpt-", "gpt4", "claude", "gemini", "deepseek", "llama", "mistral", "grok", "sonnet", "opus", "haiku", "qwen")
        for path in files:
            text = path.read_text(encoding="utf-8").lower()
            for token in banned:
                self.assertNotIn(token, text, f"{path.name} names a model")
        self.assertNotIn("model", CONNECTION_FIELDS)
        self.assertIsNone(inspect.signature(ModelConnections.test_connection).parameters["model"].default)
        self.assertEqual(inspect.signature(ModelConnections.set_role_model).parameters["model"].default, inspect.Parameter.empty)

        models = ModelConnections(clock=Clock())
        connection = models.add_connection(
            "company-a", connection_name="Example router", kind="9router_style",
            address="https://router.example.com/v1",
        )
        models.choose_connection("company-a", connection["connection_id"])
        self.assertIsNone(models.route_for("company-a", "agent"))
        models.set_role_model("company-a", "agent", "first-setting-value")
        self.assertEqual(models.route_for("company-a", "agent")["model"], "first-setting-value")
        models.set_role_model("company-a", "agent", "second-setting-value")
        self.assertEqual(models.route_for("company-a", "agent")["model"], "second-setting-value")

    def test_connection_record_holds_no_key(self):
        store = MemoryStore()
        models = ModelConnections(store=store, secret_reader=stand_in_secret_reader, sleep=Sleeper(), clock=Clock())
        connection = models.add_connection(
            "company-a", connection_name="Example router", kind="9router_style",
            address="https://router.example.com/v1", key_name="MODEL_KEY_NAME",
        )
        self.assertEqual(tuple(connection), CONNECTION_FIELDS)
        for field in ("key", "api_key", "secret", "token", "password"):
            record = dict(connection)
            record[field] = "planted-secret-value-123"
            with self.assertRaises(InvalidInput):
                check_connection(record)
        missing = dict(connection)
        del missing["key_name"]
        with self.assertRaises(InvalidInput):
            check_connection(missing)
        with self.assertRaises(TypeError):
            models.add_connection(
                "company-a", connection_name="Example router", kind="9router_style",
                address="https://router.example.com/v1", api_key="value",
            )
        with self.assertRaises(InvalidInput):
            models.add_connection(
                "company-b", connection_name="Key as name", kind="9router_style",
                address="https://router.example.com/v1", key_name="stand-in-key-value",
            )
        with self.assertRaises(InvalidInput):
            check_connection({**connection, "kind": "other_style"})
        with self.assertRaises(InvalidInput):
            check_connection({**connection, "address": "ftp://router.example.com/v1"})
        with self.assertRaises(InvalidInput):
            check_connection({**connection, "connection_name": "two\nlines"})
        stored = json.dumps(store.load("company-a"), sort_keys=True)
        self.assertIn("MODEL_KEY_NAME", stored)
        self.assertNotIn("planted-secret-value-123", stored)

    def test_key_value_is_read_at_request_and_never_kept(self):
        server = StandIn(openai_tool_call("check_connection", {"status": "ok"}))
        self.addCleanup(server.close)
        store = MemoryStore()
        models = ModelConnections(store=store, secret_reader=stand_in_secret_reader, sleep=Sleeper(), clock=Clock())
        connection = models.add_connection(
            "company-a", connection_name="Example router", kind="9router_style",
            address=server.address, key_name="MODEL_KEY_NAME",
        )
        models.choose_connection("company-a", connection["connection_id"])
        models.set_role_model("company-a", "agent", "setting-agent-model")
        result = models.turn("company-a", "agent", [{"role": "user", "content": "Hello."}], TOOLS)
        self.assertEqual(result["state"], "done")
        self.assertEqual(server.request(0)["headers"].get("authorization"), "Bearer planted-secret-value-123")
        for blob in (
            json.dumps(store.load("company-a"), sort_keys=True),
            json.dumps(result, sort_keys=True),
            json.dumps(models.model_connections_report("company-a"), sort_keys=True),
        ):
            self.assertNotIn("planted-secret-value-123", blob)

    def test_test_question_with_one_tool_call_is_stored_as_last_proof(self):
        server = StandIn(openai_tool_call("check_connection", {"status": "ok"}), openai_text("Hello."))
        self.addCleanup(server.close)
        models = ModelConnections(secret_reader=stand_in_secret_reader, sleep=Sleeper(), clock=Clock())
        connection = models.add_connection(
            "company-a", connection_name="Example router", kind="9router_style",
            address=server.address, key_name="ROUTER_KEY",
        )
        models.choose_connection("company-a", connection["connection_id"])
        models.set_role_model("company-a", "agent", "setting-agent-model")

        passed = models.test_connection("company-a", connection["connection_id"], role="agent")
        self.assertTrue(passed["passed"])
        self.assertEqual(passed["kind"], "test_question_tool_call")
        self.assertEqual(passed["tool_name"], "check_connection")
        self.assertEqual(passed["at"], "2026-12-22T14:30:00Z")
        self.assertEqual(passed["last_passed_at"], "2026-12-22T14:30:00Z")
        self.assertIsNone(passed["reason"])
        self.assertEqual(passed["attempts"], 1)
        sent = server.request(0)["body"]
        self.assertEqual(sent["tools"][0]["function"]["name"], "check_connection")
        report = models.model_connections_report("company-a")
        self.assertTrue(report[0]["healthy"])
        self.assertTrue(report[0]["chosen"])
        self.assertEqual(report[0]["last_passed_at"], "2026-12-22T14:30:00Z")

        failed = models.test_connection("company-a", connection["connection_id"], role="agent")
        self.assertFalse(failed["passed"])
        self.assertEqual(failed["at"], "2026-12-22T14:31:00Z")
        self.assertEqual(failed["reason"], "The model answered without calling the test tool.")
        self.assertEqual(failed["last_passed_at"], "2026-12-22T14:30:00Z")
        report = models.model_connections_report("company-a")
        self.assertFalse(report[0]["healthy"])
        self.assertEqual(report[0]["last_passed_at"], "2026-12-22T14:30:00Z")

    def test_report_matches_the_frozen_contract_shape(self):
        fixture = json.loads((REPO_ROOT / "apps/web/tests/fixtures/connection-report.json").read_text(encoding="utf-8"))
        server = StandIn(openai_tool_call("check_connection", {"status": "ok"}))
        self.addCleanup(server.close)
        models = ModelConnections(secret_reader=stand_in_secret_reader, sleep=Sleeper(), clock=Clock())
        chosen = models.add_connection(
            "company-a", connection_name="Example router", kind="9router_style",
            address=server.address, key_name="ROUTER_KEY", connection_id="conn_model_1",
        )
        other = models.add_connection(
            "company-a", connection_name="Example provider", kind="provider_style",
            address="https://provider.example.com/v1", key_name="PROVIDER_KEY", connection_id="conn_model_2",
        )
        models.choose_connection("company-a", chosen["connection_id"])
        models.set_role_model("company-a", "agent", "setting-agent-model")
        proof = models.test_connection("company-a", chosen["connection_id"], role="agent")
        report = models.connection_report(
            "company-a",
            {"state": "linked", "last_worked_at": "2026-12-22T14:10:00Z", "note": None},
        )
        self.assertEqual(set(report), set(fixture))
        self.assertEqual(set(report["convert_and_flow"]), set(fixture["convert_and_flow"]))
        self.assertEqual(report["browser"], fixture["browser"])
        self.assertEqual(len(report["model_connections"]), 2)
        self.assertEqual(sum(1 for entry in report["model_connections"] if entry["chosen"]), 1)
        for entry in report["model_connections"]:
            self.assertEqual(set(entry), set(fixture["model_connections"][0]))
        entries = {entry["connection_id"]: entry for entry in report["model_connections"]}
        self.assertTrue(entries[chosen["connection_id"]]["chosen"])
        self.assertTrue(entries[chosen["connection_id"]]["healthy"])
        self.assertEqual(entries[chosen["connection_id"]]["last_passed_at"], proof["at"])
        self.assertFalse(entries[other["connection_id"]]["chosen"])
        self.assertFalse(entries[other["connection_id"]]["healthy"])
        self.assertIsNone(entries[other["connection_id"]]["last_passed_at"])
        self.assertNotIn("stand-in-router-value", json.dumps(report, sort_keys=True))

    def test_company_wall_between_connections(self):
        models = ModelConnections(secret_reader=stand_in_secret_reader, sleep=Sleeper(), clock=Clock())
        connection = models.add_connection(
            "company-a", connection_name="Example router", kind="9router_style",
            address="https://router.example.com/v1", key_name="ROUTER_KEY",
        )
        models.choose_connection("company-a", connection["connection_id"])
        models.set_role_model("company-a", "agent", "setting-agent-model")
        self.assertEqual(models.list_connections("company-b"), [])
        self.assertEqual(models.model_connections_report("company-b"), [])
        with self.assertRaises(InvalidInput):
            models.choose_connection("company-b", connection["connection_id"])
        with self.assertRaises(InvalidInput):
            models.test_connection("company-b", connection["connection_id"], model="setting-agent-model")
        with self.assertRaises(InvalidInput):
            models.allow_fallback("company-b", connection["connection_id"], owner_id="owner-b")
        waiting = models.turn("company-b", "agent", [{"role": "user", "content": "Hello."}])
        self.assertEqual(waiting["state"], "waiting")
        self.assertEqual(waiting["reason"], "No model connection is chosen for this company.")
        self.assertIsNotNone(models.route_for("company-a", "agent"))


class TestFallbackAndWaiting(unittest.TestCase):
    def test_failed_chosen_waits_and_another_connection_needs_owner_allowed_fallback(self):
        chosen_server = StandIn((500, {"error": "down"}))
        fallback_server = StandIn(anthropic_text("Fallback done."))
        self.addCleanup(chosen_server.close)
        self.addCleanup(fallback_server.close)
        store = MemoryStore()
        sleeper = Sleeper()
        models = ModelConnections(store=store, secret_reader=stand_in_secret_reader, sleep=sleeper, clock=Clock())
        chosen = models.add_connection(
            "company-a", connection_name="Example router", kind="9router_style",
            address=chosen_server.address, key_name="ROUTER_KEY", connection_id="conn_chosen",
        )
        fallback = models.add_connection(
            "company-a", connection_name="Example provider", kind="provider_style",
            address=fallback_server.address, key_name="PROVIDER_KEY", connection_id="conn_fallback",
        )
        models.choose_connection("company-a", chosen["connection_id"])
        models.set_role_model("company-a", "agent", "setting-agent-model")

        waiting = models.turn("company-a", "agent", [{"role": "user", "content": "Hello."}], TOOLS)
        self.assertEqual(waiting["state"], "waiting")
        self.assertEqual(waiting["waiting_on"], "model")
        self.assertIn("Example router", waiting["reason"])
        self.assertIn("HTTP 500", waiting["reason"])
        self.assertNotIn("\n", waiting["reason"])
        self.assertEqual(waiting["attempts"], 1)
        self.assertEqual(chosen_server.request_count(), 1)
        self.assertEqual(fallback_server.request_count(), 0)
        self.assertEqual(sleeper.calls, [])

        # A fallback stored without the owner's allowance is ignored.
        state = store.load("company-a")
        state["fallback"] = {
            "connection_id": fallback["connection_id"],
            "model": "setting-fallback-model",
            "allowed_at": "2026-12-22T14:30:00Z",
        }
        store.save("company-a", state)
        still_waiting = models.turn("company-a", "agent", [{"role": "user", "content": "Hello."}], TOOLS)
        self.assertEqual(still_waiting["state"], "waiting")
        self.assertEqual(fallback_server.request_count(), 0)
        self.assertEqual(chosen_server.request_count(), 2)

        with self.assertRaises(InvalidInput):
            models.allow_fallback("company-a", fallback["connection_id"], owner_id="")
        with self.assertRaises(InvalidInput):
            models.allow_fallback("company-a", "conn_missing", owner_id="owner-a")

        models.allow_fallback("company-a", fallback["connection_id"], owner_id="owner-a", model="setting-fallback-model")
        done = models.turn("company-a", "agent", [{"role": "user", "content": "Hello."}], TOOLS)
        self.assertEqual(done["state"], "done")
        self.assertTrue(done["fallback_used"])
        self.assertEqual(done["connection_id"], fallback["connection_id"])
        self.assertEqual(done["model"], "setting-fallback-model")
        self.assertEqual(done["text"], "Fallback done.")
        self.assertIn("Example router", done["notice"])
        self.assertIn("Example provider", done["notice"])
        self.assertIn("owner-allowed fallback", done["notice"])
        self.assertEqual(chosen_server.request_count(), 3)
        self.assertEqual(fallback_server.request_count(), 1)
        fallback_request = fallback_server.request(0)
        self.assertEqual(fallback_request["path"], "/v1/messages")
        self.assertEqual(fallback_request["body"]["model"], "setting-fallback-model")
        self.assertEqual(fallback_request["headers"].get("x-api-key"), "stand-in-provider-value")
        self.assertNotIn("stand-in-provider-value", json.dumps(done, sort_keys=True))

    def test_failed_fallback_waits_with_both_plain_reasons(self):
        chosen_server = StandIn((500, {"error": "down"}))
        fallback_server = StandIn((503, {"error": "busy"}))
        self.addCleanup(chosen_server.close)
        self.addCleanup(fallback_server.close)
        models = ModelConnections(secret_reader=stand_in_secret_reader, sleep=Sleeper(), clock=Clock())
        chosen = models.add_connection(
            "company-a", connection_name="Example router", kind="9router_style",
            address=chosen_server.address, key_name="ROUTER_KEY", connection_id="conn_chosen",
        )
        fallback = models.add_connection(
            "company-a", connection_name="Example provider", kind="provider_style",
            address=fallback_server.address, key_name="PROVIDER_KEY", connection_id="conn_fallback",
        )
        models.choose_connection("company-a", chosen["connection_id"])
        models.set_role_model("company-a", "agent", "setting-agent-model")
        models.allow_fallback("company-a", fallback["connection_id"], owner_id="owner-a", model="setting-fallback-model")
        waiting = models.turn("company-a", "agent", [{"role": "user", "content": "Hello."}], TOOLS)
        self.assertEqual(waiting["state"], "waiting")
        self.assertEqual(waiting["waiting_on"], "model")
        self.assertIn("Example router", waiting["reason"])
        self.assertIn("HTTP 500", waiting["reason"])
        self.assertIn("Example provider", waiting["reason"])
        self.assertIn("HTTP 503", waiting["reason"])
        self.assertEqual(waiting["attempts"], 2)
        self.assertEqual(chosen_server.request_count(), 1)
        self.assertEqual(fallback_server.request_count(), 1)


class TestSightAndLookGate(unittest.TestCase):
    def test_sight_test_passes_and_gate_follows_the_current_route(self):
        server = StandIn(anthropic_text("METAL"))
        self.addCleanup(server.close)
        models = ModelConnections(secret_reader=stand_in_secret_reader, sleep=Sleeper(), clock=Clock())
        connection = models.add_connection(
            "company-a", connection_name="Example provider", kind="provider_style",
            address=server.address, key_name="PROVIDER_KEY",
        )
        models.choose_connection("company-a", connection["connection_id"])
        models.set_role_model("company-a", "look", "setting-look-model")
        proof = models.sight_test("company-a", code_word="METAL")
        self.assertTrue(proof["passed"])
        self.assertEqual(proof["role"], "look")
        self.assertEqual(proof["code_word"], "METAL")
        self.assertEqual(proof["answer"], "METAL")
        self.assertEqual(proof["model"], "setting-look-model")
        self.assertEqual(proof["connection_id"], connection["connection_id"])
        self.assertIsNone(proof["reason"])
        self.assertTrue(models.look_check_gate("company-a"))

        request = server.request(0)
        self.assertEqual(request["path"], "/v1/messages")
        self.assertEqual(request["body"]["model"], "setting-look-model")
        self.assertGreaterEqual(request["body"]["max_tokens"], 8192, "room to think before the one word")
        content = request["body"]["messages"][0]["content"]
        text_parts = [part for part in content if part["type"] == "text"]
        image_parts = [part for part in content if part["type"] == "image"]
        self.assertEqual(text_parts[0]["text"], "Read the code word in this picture and reply with only the code word.")
        self.assertEqual(image_parts[0]["source"]["media_type"], "image/png")
        self.assertEqual(image_parts[0]["source"]["type"], "base64")
        png = base64.b64decode(image_parts[0]["source"]["data"])
        self.assertTrue(png.startswith(b"\x89PNG\r\n\x1a\n"))
        self.assertEqual(struct.unpack(">II", png[16:24]), (594, 198))
        self.assertEqual(png[24], 8)
        self.assertEqual(png[25], 0)

        models.set_role_model("company-a", "look", "setting-other-look-model")
        with self.assertRaises(LookCheckStopped) as caught:
            models.look_check_gate("company-a")
        self.assertEqual(str(caught.exception), "no model here can see pictures")
        models.set_role_model("company-a", "look", "setting-look-model")
        self.assertTrue(models.look_check_gate("company-a"))

    def test_blind_model_fails_sight_test_and_look_gate_stops(self):
        server = StandIn(openai_text("I cannot see any picture."), openai_text("HORSE"))
        self.addCleanup(server.close)
        models = ModelConnections(secret_reader=stand_in_secret_reader, sleep=Sleeper(), clock=Clock())
        connection = models.add_connection(
            "company-a", connection_name="Example router", kind="9router_style",
            address=server.address, key_name="ROUTER_KEY",
        )
        models.choose_connection("company-a", connection["connection_id"])
        models.set_role_model("company-a", "look", "setting-look-model")

        for expected_answer in ("I cannot see any picture.", "HORSE"):
            proof = models.sight_test("company-a", code_word="METAL")
            self.assertFalse(proof["passed"])
            self.assertEqual(proof["answer"], expected_answer)
            self.assertEqual(proof["reason"], "The model did not read the code word back.")
            self.assertEqual(proof["code_word"], "METAL")
            with self.assertRaises(LookCheckStopped) as caught:
                models.look_check_gate("company-a")
            self.assertEqual(str(caught.exception), "no model here can see pictures")

        self.assertEqual(server.request_count(), 2)
        first = server.request(0)
        self.assertEqual(first["path"], "/v1/chat/completions")
        content = first["body"]["messages"][0]["content"]
        image_parts = [part for part in content if part["type"] == "image_url"]
        self.assertEqual(len(image_parts), 1)
        url = image_parts[0]["image_url"]["url"]
        self.assertTrue(url.startswith("data:image/png;base64,"))
        png = base64.b64decode(url.split(",", 1)[1])
        self.assertTrue(png.startswith(b"\x89PNG\r\n\x1a\n"))

    def test_look_gate_stops_without_sight_proof_or_model(self):
        models = ModelConnections(secret_reader=stand_in_secret_reader, sleep=Sleeper(), clock=Clock())
        with self.assertRaises(LookCheckStopped) as caught:
            models.look_check_gate("company-a")
        self.assertEqual(str(caught.exception), "no model here can see pictures")
        connection = models.add_connection(
            "company-a", connection_name="Example router", kind="9router_style",
            address="https://router.example.com/v1",
        )
        models.choose_connection("company-a", connection["connection_id"])
        models.set_role_model("company-a", "look", "setting-look-model")
        with self.assertRaises(LookCheckStopped) as caught:
            models.look_check_gate("company-a")
        self.assertEqual(str(caught.exception), "no model here can see pictures")
        proof = models.sight_test("company-b", code_word="METAL")
        self.assertFalse(proof["passed"])
        self.assertEqual(proof["reason"], "No model connection is chosen for this company.")

    def test_code_word_picture_is_a_real_png_and_answer_check_is_exact(self):
        png = sight.make_code_picture_png("METAL")
        self.assertTrue(png.startswith(b"\x89PNG\r\n\x1a\n"))
        self.assertEqual(struct.unpack(">II", png[16:24]), (594, 198))
        self.assertTrue(sight.code_word_matches("  metal. ", "METAL"))
        self.assertFalse(sight.code_word_matches("The word is METAL", "METAL"))
        words = [sight.make_code_word() for _ in range(3000)]
        self.assertEqual([w for w in words if len(w) != 7 or any(a == b for a, b in zip(w, w[1:]))], [], "no letter twice in a row")
        self.assertFalse(set(sight.CODE_ALPHABET) & set("BCDGIJNOQSUVW0123456789"), "no letter that is read as another")


class TestRetries(unittest.TestCase):
    def test_rate_limit_retried_fixed_times_then_succeeds(self):
        self.assertEqual(MAX_ATTEMPTS, 3)
        sleeper = Sleeper()
        server = StandIn(
            (429, {"error": "slow down"}),
            (429, {"error": "slow down"}),
            openai_tool_call("make_page", {"page_key": "solo"}),
        )
        self.addCleanup(server.close)
        models = ModelConnections(secret_reader=stand_in_secret_reader, sleep=sleeper, clock=Clock())
        connection = models.add_connection(
            "company-a", connection_name="Example router", kind="9router_style",
            address=server.address, key_name="ROUTER_KEY",
        )
        models.choose_connection("company-a", connection["connection_id"])
        models.set_role_model("company-a", "agent", "setting-agent-model")
        result = models.turn("company-a", "agent", [{"role": "user", "content": "Hello."}], TOOLS)
        self.assertEqual(result["state"], "done")
        self.assertEqual(result["attempts"], MAX_ATTEMPTS)
        self.assertEqual(result["tool_calls"][0]["name"], "make_page")
        self.assertEqual(server.request_count(), 3)
        self.assertEqual(sleeper.calls, [1, 1])

    def test_rate_limit_reported_after_fixed_attempts(self):
        sleeper = Sleeper()
        server = StandIn((429, {"error": "slow down"}))
        self.addCleanup(server.close)
        models = ModelConnections(secret_reader=stand_in_secret_reader, sleep=sleeper, clock=Clock())
        connection = models.add_connection(
            "company-a", connection_name="Example router", kind="9router_style",
            address=server.address, key_name="ROUTER_KEY",
        )
        models.choose_connection("company-a", connection["connection_id"])
        models.set_role_model("company-a", "agent", "setting-agent-model")
        result = models.turn("company-a", "agent", [{"role": "user", "content": "Hello."}], TOOLS)
        self.assertEqual(result["state"], "waiting")
        self.assertEqual(result["waiting_on"], "model")
        self.assertIn("rate limited", result["reason"])
        self.assertIn("after 3 tries", result["reason"])
        self.assertEqual(result["attempts"], MAX_ATTEMPTS)
        self.assertEqual(server.request_count(), 3)
        self.assertEqual(sleeper.calls, [1, 1])

    def test_cut_off_answer_retried_fixed_times_then_succeeds(self):
        sleeper = Sleeper()
        server = StandIn(
            anthropic_text("Half an answer", stop_reason="max_tokens"),
            anthropic_text("Complete answer."),
        )
        self.addCleanup(server.close)
        models = ModelConnections(secret_reader=stand_in_secret_reader, sleep=sleeper, clock=Clock())
        connection = models.add_connection(
            "company-a", connection_name="Example provider", kind="provider_style",
            address=server.address, key_name="PROVIDER_KEY",
        )
        models.choose_connection("company-a", connection["connection_id"])
        models.set_role_model("company-a", "agent", "setting-provider-model")
        result = models.turn("company-a", "agent", [{"role": "user", "content": "Hello."}], TOOLS)
        self.assertEqual(result["state"], "done")
        self.assertEqual(result["text"], "Complete answer.")
        self.assertEqual(result["stop_reason"], "end_turn")
        self.assertEqual(result["attempts"], 2)
        self.assertEqual(server.request_count(), 2)
        self.assertEqual(sleeper.calls, [1])

    def test_cut_off_answer_reported_after_fixed_attempts(self):
        sleeper = Sleeper()
        server = StandIn(openai_text("Half", finish_reason="length"))
        self.addCleanup(server.close)
        models = ModelConnections(secret_reader=stand_in_secret_reader, sleep=sleeper, clock=Clock())
        connection = models.add_connection(
            "company-a", connection_name="Example router", kind="9router_style",
            address=server.address, key_name="ROUTER_KEY",
        )
        models.choose_connection("company-a", connection["connection_id"])
        models.set_role_model("company-a", "agent", "setting-agent-model")
        result = models.turn("company-a", "agent", [{"role": "user", "content": "Hello."}], TOOLS)
        self.assertEqual(result["state"], "waiting")
        self.assertEqual(result["waiting_on"], "model")
        self.assertIn("cut off", result["reason"])
        self.assertIn("after 3 tries", result["reason"])
        self.assertEqual(result["attempts"], MAX_ATTEMPTS)
        self.assertEqual(server.request_count(), 3)
        self.assertEqual(sleeper.calls, [1, 1])


if __name__ == "__main__":
    unittest.main()
