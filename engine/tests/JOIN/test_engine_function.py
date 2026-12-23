"""ENGINEFN: POST /api/engine as it is deployed, prepared by scripts/prepare-engine.mjs from the pinned pack.

The signed-in rows need nothing.  The engine rows need the throwaway PostgreSQL of engine-pin.yml
(UFA_CLOUD_TEST_DSN, UFA_CLOUD_TEST_ADMIN_DSN), the pinned pack (UFA_PACK_ARCHIVE), and a pack that
has the app's composition.  The model is a stand-in on this machine and the company files are in memory.
"""
from __future__ import annotations

import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock

REPO = Path(__file__).resolve().parents[3]
DSN, ADMIN = os.environ.get("UFA_CLOUD_TEST_DSN"), os.environ.get("UFA_CLOUD_TEST_ADMIN_DSN")
ARCHIVE = os.environ.get("UFA_PACK_ARCHIVE")
SECRET = "engine-function-test"
PAGE = """<!doctype html><html lang="en"><head><title>Saved</title></head><body>
<section data-section="hero" id="hero"><h1 id="title">Start today</h1><p>Bring your notes.</p></section>
<section data-section="story" id="story"><h2>What happens</h2><p>Two quiet hours.</p></section>
</body></html>"""


def load_function(path):
    spec = importlib.util.spec_from_file_location("ufa_engine_function", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def serve(handler):
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
    return server, f"http://127.0.0.1:{server.server_address[1]}"


def post(address, body, bearer=SECRET):
    headers = {"Content-Type": "application/json", **({"Authorization": f"Bearer {bearer}"} if bearer else {})}
    request = urllib.request.Request(address, json.dumps(body).encode(), headers, method="POST")
    try:
        with urllib.request.urlopen(request, timeout=120) as answer:
            return answer.status, json.loads(answer.read())
    except urllib.error.HTTPError as refused:
        return refused.code, json.loads(refused.read())


class SignedIn(unittest.TestCase):
    """Who may ask at all; nothing of the body is read before that is known."""

    def setUp(self):
        self.enterContext(mock.patch.dict(os.environ, {"UFA_ENGINE_SECRET": SECRET}))
        self.enterContext(mock.patch.object(sys, "path", list(sys.path)))
        self.function = load_function(REPO / "apps/web/api/engine.py")
        self.read = self.enterContext(mock.patch.object(self.function, "answer", return_value=(200, {"read": True})))
        server, self.address = serve(self.function.handler)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)

    def test_a_wrong_or_missing_bearer_is_401_and_reads_nothing(self):
        for bearer in (None, "", "wrong", SECRET + "x"):
            self.assertEqual(post(self.address, {"op": "records"}, bearer)[0], 401)
        self.read.assert_not_called()
        self.assertEqual(post(self.address, {"op": "records"}), (200, {"read": True}))

    def test_with_no_secret_set_every_caller_is_503(self):
        del os.environ["UFA_ENGINE_SECRET"]
        for bearer in ("", SECRET, "None"):
            self.assertEqual(post(self.address, {"op": "records"}, bearer)[0], 503)
        self.read.assert_not_called()

    def test_only_a_post_is_answered(self):
        with self.assertRaises(urllib.error.HTTPError) as refused:
            urllib.request.urlopen(self.address, timeout=10)
        self.assertEqual(refused.exception.code, 405)


class StandInModel(BaseHTTPRequestHandler):
    """Answers the next scripted turn in the chat-completions form and keeps what it was asked."""
    script, asked = [], []

    def log_message(self, *args):
        return

    def do_POST(self):
        self.asked.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
        said = self.script.pop(0)
        message = {"role": "assistant", "content": said} if isinstance(said, str) else {
            "role": "assistant", "content": None, "tool_calls": [
                {"id": f"call-{len(self.asked)}", "type": "function",
                 "function": {"name": said[0], "arguments": json.dumps(said[1])}}]}
        data = json.dumps({"id": "c", "object": "chat.completion", "choices": [
            {"index": 0, "message": message, "finish_reason": "stop" if isinstance(said, str) else "tool_calls"}]}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


class MemoryFiles:
    def __init__(self):
        self.kept = {}

    def send_run_changes(self, company_id, run_id, changes):
        self.kept.update({(company_id, run_id, path): content for path, content in changes})

    def fetch_file(self, company_id, run_id, path):
        from engine.host.runner.files import RunnerFilesError
        if (company_id, run_id, path) not in self.kept:
            raise RunnerFilesError("no such file")
        return self.kept[company_id, run_id, path]


def has_composition():
    if not ARCHIVE:
        return False
    with tarfile.open(ARCHIVE) as pack:
        return "86-ultimate-funnel-ai/ufa/studio/composition/__init__.py" in pack.getnames()


@unittest.skipUnless(DSN and ADMIN and ARCHIVE, "needs the throwaway PostgreSQL and the pinned pack")
@unittest.skipUnless(has_composition(), "the pinned pack is older than the app's composition (job PIN moves the pin)")
class Engine(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.root = Path(tempfile.mkdtemp(prefix="ufa-join-"))
        cls.addClassCleanup(shutil.rmtree, cls.root, True)
        web = cls.root / "apps/web"
        for part in ("api", "scripts"):
            shutil.copytree(REPO / "apps/web" / part, web / part, ignore=shutil.ignore_patterns("_engine", "__pycache__"))
        for part in ("api", "host"):
            shutil.copytree(REPO / "engine" / part, cls.root / "engine" / part, ignore=shutil.ignore_patterns("__pycache__"))
        for part in ("fetch_pack.py", "pin.json"):
            shutil.copy(REPO / "engine" / part, cls.root / "engine" / part)
        subprocess.run(["node", "scripts/prepare-engine.mjs"], cwd=web, check=True, env={**os.environ, "UFA_PACK_SOURCE": ARCHIVE})
        assert [p.name for p in (web / "api/_engine/pack").iterdir()] == ["86-ultimate-funnel-ai"]

        cls.enterClassContext(mock.patch.dict(os.environ, {"UFA_ENGINE_SECRET": SECRET, "UFA_WORKER_DB_URL": DSN}))
        cls.enterClassContext(mock.patch.object(sys, "path", list(sys.path)))
        function = load_function(web / "api/engine.py")
        server, cls.address = serve(function.handler)
        cls.addClassCleanup(server.server_close)
        cls.addClassCleanup(server.shutdown)
        model, address = serve(StandInModel)
        cls.model_address = address + "/v1"
        cls.addClassCleanup(model.server_close)
        cls.addClassCleanup(model.shutdown)

        from engine.api import command
        cls.command = command
        cls.files = MemoryFiles()
        cls.enterClassContext(mock.patch.object(command, "company_files", lambda: cls.files))

    def setUp(self):
        self.company, self.chat = str(uuid.uuid4()), str(uuid.uuid4())
        self.sql("INSERT INTO public.companies (company_id, company_name) VALUES (%s, 'Example Company')", self.company)
        self.store = self.command.make_dispatcher(company_id=self.company).store
        from ufa.core.contracts import contract_tests
        self.store.put("binding", contract_tests.example("binding", client_id=self.company))
        StandInModel.script, StandInModel.asked = [], []

    def sql(self, text, *params):
        import psycopg
        with psycopg.connect(ADMIN, autocommit=True) as connection:
            done = connection.execute(text, params)
            return done.fetchall() if done.description else []

    def commands(self):
        return self.sql("SELECT request_key, result_state FROM ufa.commands WHERE client_id = %s ORDER BY seq", self.company)

    def turn(self, turn_id="turn-1", words="make me a page", **more):
        return post(self.address, {"op": "turn", "company_id": self.company, "chat_id": self.chat, "turn_id": turn_id,
                                   "owner_message": words, "secrets": {"MODEL_KEY": "stand-in"}, "model_connections": [{
                                       "connection_id": "conn-1", "company_id": self.company, "connection_name": "Stand-in",
                                       "kind": "9router_style", "address": self.model_address, "key_name": "MODEL_KEY",
                                       "chosen": True, "healthy": True, "last_passed_at": None, "model": "stand-in-model"}], **more})

    def start(self):
        StandInModel.script[:] = [("campaign__start", {"goal": "Sign up solo owners"}), "Your campaign has started."]
        status, outcome = self.turn()
        self.assertEqual((status, outcome["state"], outcome["commands_run"]), (200, "done", 1), outcome)
        return self.store.find(self.company, "campaign")[0]["run_id"]

    def save_page(self, run_id):
        from ufa.core.contracts import records, tables
        host = self.command.make_dispatcher(company_id=self.company).host
        body = json.loads(json.dumps(tables.examples()["shapes"]["page_revision"]))
        body.update(page_key="solo", version="A", html_file=host.keep_file(self.company, run_id, "solo/A/r1.html", PAGE.encode()),
                    paste_ready_file="solo/A/r1-paste.html", undo_point=None)
        self.store.put("page_revision", records.new(
            "stored_record", client_id=self.company, workspace_id="workspace-a", location_id="location-a", run_id=run_id,
            kind="page_revision", record_id=f"{run_id}:solo:A", revision=1, body=body))
        return f"{run_id}:solo:A"

    def engine_command(self, run_id, action, inputs, page, key):
        from ufa.core.contracts import records
        return records.new("command", client_id=self.company, workspace_id="workspace-a", location_id="location-a", run_id=run_id,
                           command_id=f"command-{key}", request_key=key, source_channel="command_line",
                           principal={"kind": "owner", "id": "owner-1"}, binding_id="binding-a", action=action,
                           target={"kind": "page", "id": page}, expected_revision=1, inputs=inputs, approval_refs=[],
                           origin={"door": "app", "ref": f"studio:{self.chat}"})

    def test_make_me_a_page_runs_the_engine_and_the_same_turn_again_runs_nothing(self):
        run_id = self.start()
        events = [json.loads(text) for (text,) in self.sql("SELECT text FROM ufa.events WHERE client_id = %s ORDER BY seq", self.company)]
        steps = [e for e in events if e["event_type"] == "step"]
        self.assertTrue(steps)
        self.assertEqual({(e["run_id"], e["origin"]["ref"]) for e in events}, {(run_id, f"studio:{self.chat}")})
        self.assertEqual([e["body"]["text"] for e in events if e["event_type"] == "message"], ["Your campaign has started."])

        offered = {tool["function"]["name"] for tool in StandInModel.asked[0]["tools"]}
        self.assertLessEqual({"campaign__start", "page__build", "page__block_map"}, offered)
        self.assertNotIn("approval__act", offered)
        self.assertNotIn("$ref", json.dumps(StandInModel.asked[0]["tools"]))

        before = self.commands()
        self.assertEqual(len(before), 1)
        self.assertEqual(self.turn()[1]["state"], "done")  # the kept outcome: the stand-in has no answer left to give
        self.assertEqual(self.commands(), before)

        # Cut off before its state was kept, the turn asks the model again and gets the engine's kept Result.
        self.sql("DELETE FROM public.turn_states WHERE company_id = %s", self.company)
        self.start()
        self.assertEqual(self.commands(), before)
        self.assertEqual(len(self.store.find(self.company, "campaign")), 1)

    def test_a_page_command_answers_the_engines_result(self):
        run_id = self.start()
        page = self.save_page(run_id)
        command = self.engine_command(run_id, "page.block_map", {"page": page, "revision": 1}, page, "map-1")
        status, result = post(self.address, {"op": "command", "company_id": self.company, "command": command})
        self.assertEqual((status, result["state"], result["action"]), (200, "done", "page.block_map"), result)
        self.assertIn("block_heading_1", [block["block_id"] for block in result["details"]["blocks"]])
        other = post(self.address, {"op": "command", "company_id": str(uuid.uuid4()), "command": command})
        self.assertEqual(other[0], 400)

    def test_work_that_needs_skill_71_is_one_heavy_job_the_sandbox_can_run(self):
        run_id = self.start()
        page = self.save_page(run_id)
        inputs = {"page_key": "solo", "version": "A", "revision": 1, "with_look": False, "look_only": False}
        command = self.engine_command(run_id, "page.check", inputs, page, "check-1")
        for _ in range(2):
            status, result = post(self.address, {"op": "command", "company_id": self.company, "command": command})
            self.assertEqual((status, result["state"]), (200, "running"), result)
        jobs = self.sql("SELECT id::text, kind, state, run_id, chat_id::text, payload FROM public.jobs WHERE company_id = %s", self.company)
        self.assertEqual([job[:5] for job in jobs], [(result["details"]["job_id"], "heavy", "queued", run_id, self.chat)])

        # A change is only kept once Skill 71 has checked it, so nothing of it may stay behind here.
        move = self.engine_command(run_id, "page.move_section_down", {"page": page, "revision": 1, "block_id": "block_section_1"}, page, "move-1")
        self.assertEqual(post(self.address, {"op": "command", "company_id": self.company, "command": move})[1]["state"], "running")
        self.assertEqual(self.store.get(self.company, "page_revision", page)["revision"], 1)

        StandInModel.script[:] = [("page__check", inputs)]
        outcome = self.turn("turn-2", "check my page")[1]
        self.assertEqual((outcome["state"], bool(outcome["long_job_id"])), ("done", True), outcome)

        # The sandbox: the run folder is the working folder, and the engine's own run entry answers on the cloud store.
        with tempfile.TemporaryDirectory() as folder:
            for (company, run, path), content in self.files.kept.items():
                if (company, run) == (self.company, run_id):
                    (Path(folder) / path).parent.mkdir(parents=True, exist_ok=True)
                    (Path(folder) / path).write_bytes(content)
            engine = self.root / "apps/web/api/_engine"
            argv = jobs[0][5]["command"]
            self.assertEqual(argv[:3], ["python3", "-m", "engine.host.compose"])
            done = subprocess.run([sys.executable, *argv[1:]], cwd=folder, capture_output=True, text=True, timeout=120, env={
                **os.environ, "PYTHONPATH": os.pathsep.join([str(engine), os.environ.get("PYTHONPATH", "")]),
                "UFA_PACK_ROOT": str(engine / "pack")})
        answer = json.loads(done.stdout)  # this pack has no Skill 71, and the engine says so in its own Result
        self.assertEqual((done.returncode, answer["action"], answer["failure_code"]), (4, "page.check", "missing_prerequisite"), done.stderr)

    def test_records_and_emit(self):
        run_id = self.start()
        status, answer = post(self.address, {"op": "records", "company_id": self.company, "kinds": ["campaign", "binding"]})
        self.assertEqual((status, [r["client_id"] for r in answer["records"]]), (200, [self.company] * 2))
        self.assertEqual(post(self.address, {"op": "records", "company_id": str(uuid.uuid4()), "kinds": ["campaign"]})[1], {"records": []})
        asked = {"op": "emit", "company_id": self.company, "event_type": "approval",
                 "body": {"approval": {"approval_id": "approval-1", "run_id": run_id, "status": "pending"}}}
        self.assertEqual([post(self.address, asked)[0] for _ in range(2)], [200, 200])
        kept = [e for e in self.store.events(self.company, run_id) if e["event_type"] == "approval"]
        self.assertEqual([e["body"]["approval"]["approval_id"] for e in kept], ["approval-1"])
        self.assertEqual(post(self.address, {**asked, "event_type": "card"})[0], 400)

    def test_test_model_asks_the_connection_one_question(self):
        connection = {"connection_id": "conn-1", "connection_name": "Stand-in", "kind": "9router_style",
                      "address": self.model_address, "key_name": "MODEL_KEY", "model": "stand-in-model"}
        StandInModel.script[:] = [("check_connection", {"status": "ok"})]
        ask = {"op": "test_model", "company_id": self.company, "connection": connection, "secret": "stand-in"}
        self.assertTrue(post(self.address, ask)[1]["passed"])
        StandInModel.script[:] = ["I would rather not."]
        self.assertFalse(post(self.address, ask)[1]["passed"])


if __name__ == "__main__":
    unittest.main()
