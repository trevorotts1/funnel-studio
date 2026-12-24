"""Serves apps/web/api/engine.py over the pinned pack for F93-A3 of apps/web/tests/database/real-database.test.ts.
The engine, its store and its rules are the real ones. Stand-ins: the model (/v1), Skill 71's checking scripts (the pack's own, tests/F92), the company's
file bucket (memory), and what a finished build and an install leave behind (/plant). Prints its port when it is ready.

Settings: UFA_PACK_ARCHIVE, UFA_WORKER_DB_URL, UFA_ENGINE_SECRET.
"""
import importlib.util
import json
import os
import sys
import tempfile
import traceback
from http.server import ThreadingHTTPServer
from pathlib import Path

REPO = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(REPO))
from engine import fetch_pack  # noqa: E402

WORK = tempfile.TemporaryDirectory()
PACK = fetch_pack.ensure_pack(source=os.environ["UFA_PACK_ARCHIVE"], dest=Path(WORK.name) / "pack")["root"]
sys.path[:0] = [str(fetch_pack.engine_root(PACK)), str(fetch_pack.engine_root(PACK) / "tests/F92")]
import fixtures  # noqa: E402
from ufa.core.contracts import contract_tests, records  # noqa: E402

from engine.host import compose  # noqa: E402
from engine.host.runner.files import RunnerFilesError  # noqa: E402

SKILL_71 = fixtures.Skill71Host(WORK.name)


class Files:
    kept = {}

    def send_run_changes(self, company_id, run_id, changes):
        self.kept.update({(company_id, run_id, path): content for path, content in changes})

    def fetch_file(self, company_id, run_id, path):
        if (company_id, run_id, path) not in self.kept:
            raise RunnerFilesError("no such file")
        return self.kept[company_id, run_id, path]


class SandboxHost(compose.EngineHost):
    """The host a page job has: it may run Skill 71, so a change is checked and kept in the same call."""

    def __init__(self, **given):
        super().__init__(**given, sandbox=True)

    def skill_folder(self, skill):
        return SKILL_71.skill_folder(skill)

    def run_child(self, argv, **given):
        return SKILL_71.run_child(argv, **given)


compose.EngineHost, compose.company_files = SandboxHost, Files
spec = importlib.util.spec_from_file_location("engine_function", REPO / "apps/web/api/engine.py")
function = importlib.util.module_from_spec(spec)
spec.loader.exec_module(function)
os.environ["UFA_PACK_ROOT"] = str(PACK)


def model(asked):
    last = asked["messages"][-1]
    words = {"role": "assistant", "content": "Your campaign has started."}
    if last["role"] == "user" and "Make me a page" in str(last["content"]):
        words = {"role": "assistant", "content": None, "tool_calls": [{"id": "call-1", "type": "function", "function": {
            "name": "campaign__start", "arguments": json.dumps({"goal": "Fill the evening class"})}}]}
    elif last["role"] == "user":
        words["content"] = "The page has five saved versions."
    return {"id": "c", "object": "chat.completion", "choices": [
        {"index": 0, "message": words, "finish_reason": "tool_calls" if words.get("tool_calls") else "stop"}]}


def plant(asked):
    from engine.api.command import make_dispatcher

    company, run = asked["company_id"], asked.get("run_id")
    made = make_dispatcher(company_id=company)
    if run is None:
        binding = made.store.put("binding", contract_tests.example("binding", client_id=company))
        return {"location_id": binding["location_id"]}
    scope = {key: made.store.find(company, "campaign")[0][key] for key in ("client_id", "workspace_id", "location_id", "run_id")}
    page = f"{run}:solo:A"

    def put(kind, record_id, body):
        made.store.put(kind, records.new("stored_record", **scope, kind=kind, record_id=record_id, revision=1, body=body))

    if not asked.get("installed"):
        made.host.keep_file(company, run, "brand.json", (Path(fixtures.HERE) / "fixtures/brand.json").read_bytes())
        made.host.keep_file(company, run, "intake.json", b'{"brand_file": "brand.json"}')
        body = json.loads(json.dumps(fixtures.tables.examples()["shapes"]["page_revision"]))
        body.update(page_key="solo", version="A", page_kind="opt_in", pictures=[], version_b=None, undo_point=None, needs_look=False,
                    html_file=made.host.keep_file(company, run, "solo/A/r1.html", fixtures.PAGE_HTML.encode()),
                    paste_ready_file=made.host.keep_file(company, run, "solo/A/r1-paste.html", fixtures.PAGE_HTML.encode()), look_receipt=fixtures.LOOK_PASSED)
        put("page_revision", page, body)
        made.store.put("destination", contract_tests.example("destination", client_id=company, run_id=run))
    else:
        put("skill06_current", page, {
            "page_key": "solo", "version": "A", "page_revision": asked["installed"], "page_id": "page-1", "funnel_name": "Solo",
            "preview_address": "https://www.example.com/solo", "blocks": [{"receipt": "receipts/one.json"}], "order_ok": True, "look_passed": True})
    return {"page": page, "html": fixtures.PAGE_HTML}


class Handler(function.handler):
    def do_POST(self):
        answer = {"/v1/chat/completions": model, "/plant": plant}.get(self.path)
        if answer is None:
            return super().do_POST()
        self._say(200, answer(json.loads(self.rfile.read(int(self.headers["Content-Length"])))))


server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
ADDRESS = f"http://127.0.0.1:{server.server_address[1]}"


def shown(op):  # the function hides why it could not answer; a red test needs it
    def run(company_id, body):
        try:
            return op(company_id, {**body, "model_connections": [{**one, "address": f"{ADDRESS}/v1"} for one in body.get("model_connections", ())]})
        except Exception:
            traceback.print_exc()
            raise
    return run


function.OPS.update({name: shown(op) for name, op in function.OPS.items()})
print(ADDRESS, flush=True)
server.serve_forever()
