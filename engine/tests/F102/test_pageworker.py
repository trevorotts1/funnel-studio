"""F102 page worker tests: standard library, stand-in model servers on loopback only.

Skill 71's own scripts arrive in the pinned pack (F95/F114) and are not in this
repository.  The generic-shell runner fixture below mirrors Skill 71's spawn
contract exactly (``scripts/swarm_runner.py``: placeholder filling, cwd=run_dir,
``SESSION: <id>`` capture, exit codes 0/2/3) so the worker is started the way
Skill 71 starts it.
"""
from __future__ import annotations

import json
import os
import re
import shlex
import socket
import subprocess
import sys
import tarfile
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[3]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from engine.host.pageworker import (  # noqa: E402
    EXIT_CONNECTION,
    EXIT_ITEM_FAILED,
    EXIT_OK,
    PathRefused,
    ReadGuard,
    WriteGuard,
    load_route,
    runner_env,
)

WORKER_CMD = (
    f"{shlex.quote(sys.executable)} -m engine.host.pageworker --run {{run_dir}} --stage {{stage}} "
    "--item {item} --kind {kind} --brief {brief} --note {note}"
)
ARCHIVE = os.environ.get("UFA_PACK_ARCHIVE")
LONG_NOTE = "Checked the artifact on disk against the stage rubric line by line."


# ---------------------------------------------------------------------------
# Stand-in model server (same shape as F99's loopback stand-in)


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
            stand_in.requests.append({"path": self.path, "body": body})
            if len(stand_in.responses) > 1:
                status, payload = stand_in.responses.pop(0)
            else:
                status, payload = stand_in.responses[0]
        data = json.dumps(payload).encode("utf-8") if isinstance(payload, (dict, list)) else str(payload).encode("utf-8")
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
            return json.loads(json.dumps(self.requests[index]))


def openai_answer(text):
    return (200, {
        "choices": [{"index": 0, "message": {"role": "assistant", "content": text}, "finish_reason": "stop"}],
    })


def anthropic_answer(text):
    return (200, {"content": [{"type": "text", "text": text}], "stop_reason": "end_turn"})


def write_route(path: Path, address: str, wire_format: str, model: str) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({
        "role": "page_writer",
        "address": address,
        "wire_format": wire_format,
        "key_name": None,
        "model": model,
    }), encoding="utf-8")
    return path


# ---------------------------------------------------------------------------
# Brief and Skill 71 generic-shell runner fixtures


def work_brief(run_dir: Path, note: Path, objective: str, outputs, inputs=(), reads=("references/visual-standard.md",)) -> str:
    lines = [
        "# Brief: stage worker (any stage, one item)", "",
        f"Objective: {objective}", "",
        "## Your one job", "", "Produce the expected outputs for the one item.", "",
        "## Inputs", "", f"- Run folder: {run_dir}",
    ]
    lines += [f"- {item}" for item in inputs]
    lines += ["", "## Read before working", ""] + [f"- {item}" for item in reads]
    lines += ["", "## Expected outputs", ""] + [f"- {item}" for item in outputs]
    lines += [
        "", "## How your work will be checked", "", "- gate:noop", "",
        "Done means:", "", "- Every expected output exists on disk.", "",
        "## Rules", "", "- Write only your expected output paths and your note file.",
        f"- Put working notes in your note file: {note}", "",
    ]
    return "\n".join(lines)


def review_brief(run_dir: Path, note: Path, objective: str, artifact: str, reads=("references/visual-standard.md",)) -> str:
    lines = [
        "# Brief: stage reviewer (any stage, one item)", "",
        f"Objective: {objective}", "",
        "## Your one job", "", "Review the item against the stage rubric and score it.", "",
        "## Inputs", "", f"- Run folder: {run_dir}", f"- Artifact under review: {artifact}",
        f"- Scores file to write: {note}.scores.json",
        "", "## Read before scoring", ""] + [f"- {item}" for item in reads] + [
        "", "## What to produce", "",
        f"Write your scores as JSON to the scores path named in your working note ({note}).", "",
        "## Rules", "", "- Review what is on disk and never write review files or gate state.", "",
    ]
    return "\n".join(lines)


def fill_command(template: str, values) -> list:
    """Skill 71 swarm_runner.fill_command: split, then fill each placeholder once."""
    return [re.sub(r"\{(\w+)\}", lambda m: values.get(m[1], m[0]), arg) for arg in shlex.split(template)]


class Skill71GenericShellRunner:
    """Stand-in for Skill 71's swarm runner generic-shell spawn path."""

    def __init__(self, run_dir: Path, env: dict, worker_cmd: str = WORKER_CMD):
        self.run_dir = run_dir
        self.env = env
        self.worker_cmd = worker_cmd

    def start(self, stage: str, item: str, kind: str, brief_text: str, attempt: int = 1):
        brief = self.run_dir / "private" / "briefs" / f"{stage}-{item}-{kind}-attempt{attempt}.md"
        note = self.run_dir / "private" / "notes" / f"{stage}-{item}-{kind}.md"
        brief.parent.mkdir(parents=True, exist_ok=True)
        note.parent.mkdir(parents=True, exist_ok=True)
        brief.write_text(brief_text, encoding="utf-8")
        values = {
            "brief": str(brief), "note": str(note), "item": item, "stage": stage,
            "kind": kind, "run_dir": str(self.run_dir),
        }
        argv = fill_command(self.worker_cmd, values)
        proc = subprocess.run(argv, cwd=str(self.run_dir), env=self.env, text=True,
                              capture_output=True, timeout=60)
        session = None
        for line in (proc.stdout or "").splitlines():
            if line.startswith("SESSION:"):
                session = line.split(":", 1)[1].strip()
        return {
            "exit": proc.returncode,
            "session": session,
            "stdout": proc.stdout or "",
            "stderr": proc.stderr or "",
            "brief": brief,
            "note": note,
        }


def note_for(run_dir: Path, stage: str, item: str, kind: str) -> Path:
    return run_dir / "private" / "notes" / f"{stage}-{item}-{kind}.md"


class PageWorkerTestBase(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.run_dir = self.root / "run"
        self.run_dir.mkdir()
        self.skill_root = self.root / "skill-root"
        (self.skill_root / "references").mkdir(parents=True)
        (self.skill_root / "references" / "visual-standard.md").write_text(
            "Skill 71 visual standard: headings lead, one accent colour.\n", encoding="utf-8")
        (self.skill_root / "scripts").mkdir()
        (self.skill_root / "scripts" / "swarm_runner.py").write_text(
            "# stand-in Skill 71 runner marker; must never be changed\n", encoding="utf-8")
        self.env = {
            **os.environ,
            "PYTHONPATH": str(REPO_ROOT),
            "UFA_SKILL71_ROOT": str(self.skill_root),
            "HOME": str(self.root / "home"),
        }
        (self.root / "home").mkdir()
        self.env.pop("OPENCLAW_SESSION_ID", None)
        self.env.pop("CLAUDE_SESSION_ID", None)
        self.env.pop("CLAUDE_CODE_SESSION_ID", None)
        self.runner = Skill71GenericShellRunner(self.run_dir, self.env)
        self.writer_server = None

    def serve(self, *responses):
        server = StandIn(*responses)
        self.addCleanup(server.close)
        return server

    def route_file(self, server, wire_format="openai_chat", model="stand-in-writer", name="writer-route.json") -> Path:
        path = write_route(self.root / name, server.address, wire_format, model)
        self.env["UFA_PAGE_WORKER_WRITER_ROUTE"] = str(path)
        return path

    def snapshot_tree(self, root: Path):
        return {
            path.relative_to(root).as_posix(): (path.read_bytes(), path.stat().st_mtime_ns)
            for path in sorted(root.rglob("*")) if path.is_file()
        }


# ---------------------------------------------------------------------------
# F102-A1 and A4


class StartBySkill71Runner(PageWorkerTestBase):
    def test_a1_copy_item_and_prompt_item_exit_0_with_outputs_note_and_session(self):
        writer = self.serve(
            openai_answer(json.dumps({"files": {
                "copy/internal-manuscript.md": "# Internal manuscript\n\nOffer line.\n",
                "copy/public-copy.md": "# Public copy\n\nHeadline.\n",
                "copy/copy-manifest.json": {"primary_cta": "Start now"},
            }, "note": "Copy written from the brief."})),
            openai_answer(json.dumps({"files": {
                "image-inventory-prompts/IMG-001.txt": "Hero portrait, warm light, negative space.\n",
            }})),
        )
        self.route_file(writer)
        before = self.snapshot_tree(self.skill_root)

        copy_note = note_for(self.run_dir, "copy", "stage", "work")
        copy_brief = work_brief(self.run_dir, copy_note, "Stage copy, item stage: produce the expected outputs (attempt 1).",
                                ["copy/internal-manuscript.md", "copy/public-copy.md", "copy/copy-manifest.json"])
        copy = self.runner.start("copy", "stage", "work", copy_brief)
        self.assertEqual(copy["exit"], EXIT_OK, copy["stderr"])
        self.assertTrue(copy["session"])
        self.assertEqual(len(writer.requests), 1)
        self.assertEqual(writer.request(0)["body"]["model"], "stand-in-writer")
        self.assertIn("Stage copy, item stage", json.dumps(writer.request(0)["body"]))
        self.assertEqual((self.run_dir / "copy" / "internal-manuscript.md").read_text(), "# Internal manuscript\n\nOffer line.\n")
        self.assertEqual((self.run_dir / "copy" / "public-copy.md").read_text(), "# Public copy\n\nHeadline.\n")
        self.assertEqual(json.loads((self.run_dir / "copy" / "copy-manifest.json").read_text()), {"primary_cta": "Start now"})
        self.assertIn(copy["session"], copy_note.read_text(encoding="utf-8"))
        self.assertIn("outputs:", copy_note.read_text(encoding="utf-8"))
        self.assertFalse((self.run_dir / "private" / "receipts").exists())

        prompt_note = note_for(self.run_dir, "image-inventory-prompts", "IMG-001", "work")
        prompt_brief = work_brief(self.run_dir, prompt_note,
                                  "Stage image-inventory-prompts, item IMG-001: produce the expected outputs (attempt 1).",
                                  ["image-inventory-prompts/IMG-001.txt"])
        prompt = self.runner.start("image-inventory-prompts", "IMG-001", "work", prompt_brief)
        self.assertEqual(prompt["exit"], EXIT_OK, prompt["stderr"])
        self.assertTrue(prompt["session"])
        self.assertNotEqual(prompt["session"], copy["session"], "each start is its own session")
        self.assertEqual((self.run_dir / "image-inventory-prompts" / "IMG-001.txt").read_text(),
                         "Hero portrait, warm light, negative space.\n")
        self.assertIn(prompt["session"], prompt_note.read_text(encoding="utf-8"))
        self.assertEqual(len(writer.requests), 2)
        self.assertIn("IMG-001", json.dumps(writer.request(1)["body"]))
        self.assertEqual(self.snapshot_tree(self.skill_root), before, "no Skill 71 file changed")

    def test_a4_skill71_files_are_not_changed_and_no_receipt_review_or_state_written(self):
        writer = self.serve(openai_answer(json.dumps({"files": {"copy/public-copy.md": "# Copy\n"}})))
        self.route_file(writer)
        before = self.snapshot_tree(self.skill_root)
        note = note_for(self.run_dir, "copy", "stage", "work")
        brief = work_brief(self.run_dir, note, "Stage copy, item stage.", ["copy/public-copy.md"])
        result = self.runner.start("copy", "stage", "work", brief)
        self.assertEqual(result["exit"], EXIT_OK, result["stderr"])
        self.assertEqual(self.snapshot_tree(self.skill_root), before)
        self.assertFalse((self.run_dir / "private" / "receipts").exists())
        self.assertFalse((self.run_dir / "private" / "reviews").exists())
        self.assertFalse((self.run_dir / "private" / "state.json").exists())
        self.assertFalse((self.run_dir / "private" / "run-events.jsonl").exists())
        self.assertEqual(sorted(p.relative_to(self.run_dir).as_posix() for p in self.run_dir.rglob("*") if p.is_file()),
                         ["copy/public-copy.md", "private/briefs/copy-stage-work-attempt1.md", "private/notes/copy-stage-work.md"])
        guard = WriteGuard(self.run_dir, self.skill_root, ["copy/public-copy.md"], self.run_dir / "private" / "notes" / "n.md")
        for target in (self.skill_root / "references" / "visual-standard.md",
                       self.skill_root / "scripts" / "swarm_runner.py",
                       self.run_dir / "outside.txt",
                       self.run_dir / "private" / "receipts" / "copy.json",
                       self.run_dir / "private" / "reviews" / "copy" / "stage.review.json",
                       self.run_dir / "private" / "state.json"):
            with self.assertRaises(PathRefused):
                guard.write_text(target, "changed")


# ---------------------------------------------------------------------------
# F102-A2


class ExitLanes(PageWorkerTestBase):
    def test_a2_connection_failure_exits_2(self):
        sock = socket.socket()
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
        sock.close()
        write_route(self.run_dir / "private" / "unreachable.json",
                    f"http://127.0.0.1:{port}/v1", "openai_chat", "stand-in-writer")
        self.env["UFA_PAGE_WORKER_WRITER_ROUTE"] = str(self.run_dir / "private" / "unreachable.json")
        note = note_for(self.run_dir, "copy", "stage", "work")
        brief = work_brief(self.run_dir, note, "Stage copy, item stage.", ["copy/public-copy.md"])
        result = self.runner.start("copy", "stage", "work", brief)
        self.assertEqual(result["exit"], EXIT_CONNECTION, result["stderr"])
        self.assertTrue(result["session"])
        self.assertFalse((self.run_dir / "copy" / "public-copy.md").exists())

        failing = self.serve((500, {"error": "stand-in failure"}))
        self.route_file(failing)
        result = self.runner.start("copy", "stage", "work", brief)
        self.assertEqual(result["exit"], EXIT_CONNECTION, result["stderr"])

        self.env.pop("UFA_PAGE_WORKER_WRITER_ROUTE", None)
        result = self.runner.start("copy", "stage", "work", brief)
        self.assertEqual(result["exit"], EXIT_CONNECTION, result["stderr"])

    def test_a_mark_too_many_after_the_json_is_read_over_and_an_answer_that_is_none_is_asked_for_once_more(self):
        good = json.dumps({"files": {"copy/public-copy.md": "# Public copy\n"}})
        for answers in ([good + "}"], ['<calls><invoke name="Bash">', good]):
            with self.subTest(answers[0][:12]):
                server = self.serve(*map(openai_answer, answers))
                self.route_file(server)
                note = note_for(self.run_dir, "copy", "stage", "work")
                (self.run_dir / "copy" / "public-copy.md").unlink(missing_ok=True)
                result = self.runner.start("copy", "stage", "work", work_brief(self.run_dir, note, "Stage copy, item stage.", ["copy/public-copy.md"]))
                self.assertEqual(result["exit"], EXIT_OK, result["stderr"])
                self.assertEqual((self.run_dir / "copy" / "public-copy.md").read_text(), "# Public copy\n")
                self.assertEqual(len(server.requests), len(answers))

    def test_a_repair_is_still_asked_for_at_ten_minutes_and_ends_before_the_runner_does(self):
        from types import SimpleNamespace
        from unittest import mock

        from engine.host.pageworker import worker

        clock, asked, out = [0.0], [], self.run_dir / "copy.md"

        def work(route, brief, material, max_tokens, timeout, outputs=None):
            asked.append(round(timeout))
            clock[0] += 300 if len(asked) > 1 else draft
            return {"copy.md": "words"}, None

        guard = SimpleNamespace(outputs={"copy.md": out}, run_dir=self.run_dir, write_outputs=lambda files, partial: out.write_text("words"))
        # Skill 71's runner says how long the session has; one from before 1.3.54 says nothing and gives 900 seconds.
        # A real draft was home after 847: no repair of it fits into 900, and every one fits into 1800.
        for told, draft, expected in ((None, 300, [300, 300, 280]), ("900", 300, [300, 300, 280]), ("900", 847, [300]),
                                      ("1800", 847, [300, 300, 300, 300])):
            with self.subTest(told=told, draft=draft), mock.patch.dict(os.environ, {"SKILL71_WORKER_SECONDS": told} if told else {}), \
                    mock.patch.object(worker, "_work", work), mock.patch.object(worker, "_failures", lambda *_: ["too long"]), \
                    mock.patch.object(worker.time, "monotonic", lambda: clock[0]), self.assertRaises(worker.ItemFailed):
                clock[0] = 0.0
                asked.clear(), out.unlink(missing_ok=True)
                worker._work_checked(None, {"text": "Write it."}, "", guard, Path("desk.py"), self.skill_root, "copy", 65536, 300)
            self.assertEqual(asked, expected)

    def test_a2_model_cannot_make_the_item_exits_3(self):
        bad = self.serve(openai_answer("I cannot make this page or prompt."))
        self.route_file(bad)
        note = note_for(self.run_dir, "copy", "stage", "work")
        brief = work_brief(self.run_dir, note, "Stage copy, item stage.", ["copy/public-copy.md"])
        result = self.runner.start("copy", "stage", "work", brief)
        self.assertEqual(result["exit"], EXIT_ITEM_FAILED, result["stderr"])
        self.assertFalse((self.run_dir / "copy" / "public-copy.md").exists())
        self.assertIn("failed:", note.read_text(encoding="utf-8"))

        partial = self.serve(openai_answer(json.dumps({"files": {"copy/other.md": "wrong path"}})))
        self.route_file(partial)
        result = self.runner.start("copy", "stage", "work", brief)
        self.assertEqual(result["exit"], EXIT_ITEM_FAILED, result["stderr"])
        self.assertFalse((self.run_dir / "copy" / "other.md").exists())

        missing = self.serve(openai_answer(json.dumps({"files": {}})))
        self.route_file(missing)
        result = self.runner.start("copy", "stage", "work", brief)
        self.assertEqual(result["exit"], EXIT_ITEM_FAILED, result["stderr"])


# ---------------------------------------------------------------------------
# F102-A3


class PathGuards(PageWorkerTestBase):
    def test_a3_writes_outside_named_outputs_are_refused(self):
        writer = self.serve(openai_answer(json.dumps({"files": {
            "copy/public-copy.md": "# Copy\n",
            "../escape.txt": "outside",
            "private/receipts/copy.json": "{}",
        }})))
        self.route_file(writer)
        note = note_for(self.run_dir, "copy", "stage", "work")
        brief = work_brief(self.run_dir, note, "Stage copy, item stage.", ["copy/public-copy.md"])
        result = self.runner.start("copy", "stage", "work", brief)
        self.assertEqual(result["exit"], EXIT_ITEM_FAILED, result["stderr"])
        self.assertFalse((self.root / "escape.txt").exists())
        self.assertFalse((self.run_dir / "copy" / "public-copy.md").exists(), "nothing is written when a write is refused")
        self.assertFalse((self.run_dir / "private" / "receipts").exists())

        note_path = self.run_dir / "private" / "state.json"
        with self.assertRaises(PathRefused):
            WriteGuard(self.run_dir, self.skill_root, ["copy/public-copy.md"], note_path)
        with self.assertRaises(PathRefused):
            WriteGuard(self.run_dir, self.skill_root, ["../escape.txt"], self.run_dir / "private" / "notes" / "ok.md")
        with self.assertRaises(PathRefused):
            WriteGuard(self.run_dir, self.skill_root, ["private/receipts/copy.json"], self.run_dir / "private" / "notes" / "ok.md")

        guard = WriteGuard(self.run_dir, self.skill_root, ["copy/public-copy.md"], self.run_dir / "private" / "notes" / "ok.md")
        guard.write_text("copy/public-copy.md", "allowed")
        self.assertEqual((self.run_dir / "copy" / "public-copy.md").read_text(), "allowed")
        for target in ("../escape.txt", "outside.txt", "private/reviews/copy/stage.review.json"):
            with self.assertRaises(PathRefused):
                guard.write_text(self.run_dir / target, "no")

    def test_a_note_among_the_files_is_the_note_and_nothing_else_is_let_through(self):
        words = {"copy/public-copy.md": "# Copy\n"}
        note = note_for(self.run_dir, "copy", "stage", "work")
        brief = work_brief(self.run_dir, note, "Stage copy, item stage.", ["copy/public-copy.md"])
        for answer in ({"files": {**words, "note": "The price is left out."}}, {**words, "note": "The price is left out."}):
            self.route_file(self.serve(openai_answer(json.dumps(answer))))
            result = self.runner.start("copy", "stage", "work", brief)
            self.assertEqual(result["exit"], EXIT_OK, result["stderr"])
            self.assertIn("The price is left out.", note.read_text(encoding="utf-8"))
            self.assertEqual(sorted(path.relative_to(self.run_dir).as_posix() for path in self.run_dir.rglob("*")
                                    if path.is_file() and "briefs" not in path.parts),
                             ["copy/public-copy.md", "private/notes/copy-stage-work.md"])
            (self.run_dir / "copy" / "public-copy.md").unlink()
        for other in ("note.md", "Note", "./note", "notes", "copy/note", "private/notes/note"):
            self.route_file(self.serve(openai_answer(json.dumps({"files": {**words, other: "words"}}))))
            result = self.runner.start("copy", "stage", "work", brief)
            self.assertEqual(result["exit"], EXIT_ITEM_FAILED, other)
            self.assertIn("write outside the named outputs", result["stderr"])
            self.assertFalse((self.run_dir / "copy" / "public-copy.md").exists(), other)

    def test_a_note_among_the_files_of_a_checked_item_reaches_the_note_file(self):
        from unittest import mock

        from engine.host.pageworker import worker

        note = note_for(self.run_dir, "copy", "stage", "work")
        note.parent.mkdir(parents=True)
        guard = WriteGuard(self.run_dir, self.skill_root, ["copy/public-copy.md"], note)
        said = [json.dumps({"files": {"copy/public-copy.md": text, "note": f"About {text}."}}) for text in ("one", "two")]
        checks = iter([["too short"], []])
        with mock.patch.object(worker, "_complete", lambda *_: said.pop(0)), mock.patch.object(worker, "_failures", lambda *_: next(checks)):
            paths, notes = worker._work_checked(None, {"text": "Write it.", "objective": "", "path": note, "outputs": ["copy/public-copy.md"]},
                                                "", guard, Path("desk.py"), self.skill_root, "copy", 65536, 300)
        self.assertEqual((paths[0].read_text(), notes), ("two", "About one.\n\nAbout two."))

    def test_a3_reads_outside_the_brief_are_refused(self):
        (self.run_dir / "copy").mkdir()
        (self.run_dir / "copy" / "input.md").write_text("named input\n")
        (self.run_dir / "copy" / "unlisted.md").write_text("not named\n")
        (self.run_dir / "private" / "receipts").mkdir(parents=True)
        (self.run_dir / "private" / "receipts" / "copy.json").write_text("{}")
        (self.run_dir / "private" / "state.json").write_text("{}")
        outside = self.root / "outside.txt"
        outside.write_text("outside\n")
        brief = self.run_dir / "private" / "briefs" / "b.md"
        brief.parent.mkdir(parents=True)
        brief.write_text("brief\n")
        note = self.run_dir / "private" / "notes" / "n.md"

        guard = ReadGuard(self.run_dir, self.skill_root, brief, note,
                          explicit_reads=[self.run_dir / "copy" / "input.md"])
        self.assertEqual(guard.read_text(self.run_dir / "copy" / "input.md"), "named input\n")
        self.assertIn("heading", guard.read_text(self.skill_root / "references" / "visual-standard.md"))
        for target in (outside, self.run_dir / "copy" / "unlisted.md",
                       self.run_dir / "private" / "receipts" / "copy.json",
                       self.run_dir / "private" / "state.json",
                       self.skill_root / "scripts" / "swarm_runner.py"):
            with self.assertRaises(PathRefused):
                guard.read_text(target)

        writer = self.serve(openai_answer(json.dumps({"files": {"copy/public-copy.md": "unused"}})))
        self.route_file(writer)
        note_file = note_for(self.run_dir, "copy", "stage", "work")
        escape_brief = work_brief(self.run_dir, note_file, "Stage copy, item stage.",
                                  ["copy/public-copy.md"], reads=("../outside.txt",))
        result = self.runner.start("copy", "stage", "work", escape_brief)
        self.assertEqual(result["exit"], EXIT_ITEM_FAILED, result["stderr"])
        self.assertEqual(writer.request_count(), 0, "an escaped read is refused before the model is called")

        private_brief = work_brief(self.run_dir, note_file, "Stage copy, item stage.",
                                   ["copy/public-copy.md"], reads=("private/state.json",))
        result = self.runner.start("copy", "stage", "work", private_brief)
        self.assertEqual(result["exit"], EXIT_ITEM_FAILED, result["stderr"])
        self.assertEqual(writer.request_count(), 0, "gate state is never read")


# ---------------------------------------------------------------------------
# F102-A5


class Reviews(PageWorkerTestBase):
    def _scores(self, **over):
        data = {
            "criteria": {"quality": {"score": 9, "note": LONG_NOTE},
                         # a pack since 1.0.21 names the short texts rule in the review brief, and the worker asks the reviewer to score it
                         "finished_words": {"score": 9, "note": LONG_NOTE}},
            "verdict": "pass",
        }
        data.update(over)
        return data

    def test_a5_review_runs_in_a_different_session_and_one_model_carries_the_stamp(self):
        writer = self.serve(
            openai_answer(json.dumps({"files": {"copy/public-copy.md": "# Copy\n"}})),
            openai_answer(json.dumps(self._scores())),
        )
        self.route_file(writer)
        run = self.runner

        work_note = note_for(self.run_dir, "copy", "stage", "work")
        work = run.start("copy", "stage", "work",
                         work_brief(self.run_dir, work_note, "Stage copy, item stage.", ["copy/public-copy.md"]))
        self.assertEqual(work["exit"], EXIT_OK, work["stderr"])
        author_session = work["session"]
        receipt = self.run_dir / "private" / "receipts" / "copy.json"
        receipt.parent.mkdir(parents=True)
        receipt.write_text(json.dumps({"stage": "copy", "author_session": author_session}))

        # One model only: no checker route, so the review uses the writer's model.
        self.env["UFA_PAGE_WORKER_AUTHOR_SESSION"] = author_session
        self.env["SKILL71_REVIEWER_MODEL"] = "stand-in-writer"
        review_note = note_for(self.run_dir, "copy", "stage", "review")
        review_brief_text = review_brief(self.run_dir, review_note, "Stage copy, item stage: review.", "copy/public-copy.md")
        review = run.start("copy", "stage", "review", review_brief_text)
        self.assertEqual(review["exit"], EXIT_OK, review["stderr"])
        self.assertTrue(review["session"])
        self.assertNotEqual(review["session"], author_session, "a review runs in a different session")
        scores_path = Path(str(review_note) + ".scores.json")
        self.assertTrue(scores_path.is_file())
        scores = json.loads(scores_path.read_text(encoding="utf-8"))
        self.assertEqual(scores["verdict"], "pass")
        self.assertEqual(scores["reviewer_session"], review["session"])
        self.assertEqual(scores["author_session"], author_session)
        self.assertEqual(scores["author_model"], "stand-in-writer")
        self.assertEqual(scores["reviewer_model"], "stand-in-writer")
        self.assertEqual(scores["model_independence"], "same_model")
        self.assertFalse(scores["independent_review"], "with one model Skill 71's non-independence stamp applies")
        self.assertIn("model_independence: same_model", review_note.read_text(encoding="utf-8"))
        self.assertEqual(writer.request_count(), 2, "the one model served both the work and the review")
        self.assertIn("independent reviewer", json.dumps(writer.request(1)["body"]).lower())

        # A review that tries to reuse the author's session is refused.
        same_session = subprocess.run(
            [sys.executable, "-m", "engine.host.pageworker", "--run", str(self.run_dir),
             "--stage", "copy", "--item", "stage", "--kind", "review",
             "--brief", str(review["brief"]), "--note", str(review_note),
             "--session-id", author_session, "--author-session", author_session],
            cwd=str(self.run_dir), env=self.env, text=True, capture_output=True, timeout=60)
        self.assertEqual(same_session.returncode, EXIT_ITEM_FAILED)

    def test_a5_review_uses_the_checker_connection_when_a_second_model_is_configured(self):
        writer = self.serve(openai_answer(json.dumps({"files": {"copy/public-copy.md": "# Copy\n"}})))
        checker = self.serve(anthropic_answer(json.dumps(self._scores())))
        self.route_file(writer)
        checker_route = write_route(self.run_dir / "private" / "checker-route.json",
                                    checker.address, "anthropic_messages", "stand-in-checker")
        self.env["UFA_PAGE_WORKER_CHECKER_ROUTE"] = str(checker_route)

        author = self.serve(openai_answer(json.dumps({"files": {"copy/public-copy.md": "# Copy\n"}})))
        self.route_file(author)
        work = self.runner.start("copy", "stage", "work",
                                 work_brief(self.run_dir, note_for(self.run_dir, "copy", "stage", "work"),
                                            "Stage copy, item stage.", ["copy/public-copy.md"]))
        self.assertEqual(work["exit"], EXIT_OK, work["stderr"])
        self.env["UFA_PAGE_WORKER_AUTHOR_SESSION"] = work["session"]
        review_note = note_for(self.run_dir, "copy", "stage", "review")
        review = self.runner.start(
            "copy", "stage", "review",
            review_brief(self.run_dir, review_note, "Stage copy, item stage: review.", "copy/public-copy.md"))
        self.assertEqual(review["exit"], EXIT_OK, review["stderr"])
        self.assertNotEqual(review["session"], work["session"])
        self.assertEqual(checker.request_count(), 1, "the review went to the checker connection")
        self.assertEqual(author.request_count(), 1, "the writer connection was not used for the review")
        self.assertEqual(checker.request(0)["path"], "/v1/messages")
        self.assertEqual(checker.request(0)["body"]["model"], "stand-in-checker")
        scores = json.loads(Path(str(review_note) + ".scores.json").read_text(encoding="utf-8"))
        self.assertEqual(scores["model_independence"], "independent")
        self.assertTrue(scores["independent_review"])
        self.assertEqual(scores["reviewer_model"], "stand-in-checker")
        self.assertEqual(scores["author_model"], "stand-in-writer")

    def test_a_review_whose_paper_alone_is_wrong_is_asked_for_that_once_and_no_mark_moves(self):
        self.env["SKILL71_REVIEWER_MODEL"] = "stand-in-writer"
        (self.run_dir / "copy").mkdir()
        (self.run_dir / "copy" / "public-copy.md").write_text("# Copy\n")

        def review(*answers):
            model = self.serve(*(openai_answer(json.dumps(one)) for one in answers))
            self.route_file(model)
            note = note_for(self.run_dir, "copy", "stage", "review")
            scores = Path(str(note) + ".scores.json")
            scores.unlink(missing_ok=True)
            done = self.runner.start("copy", "stage", "review",
                                     review_brief(self.run_dir, note, "Stage copy, item stage: review.", "copy/public-copy.md"))
            return done, model, json.loads(scores.read_text(encoding="utf-8")) if scores.is_file() else None

        short = {"criteria": {"quality": {"score": 6, "note": "Too thin."}, "ease": {"score": 9, "note": LONG_NOTE}}, "verdict": "fail"}
        better = {"criteria": {"quality": {"score": 10, "note": LONG_NOTE + " Again."}, "ease": {"score": 2, "note": "x" * 50}},
                  "verdict": "pass", "defects": "The offer is thin."}
        done, model, kept = review(short, better)
        self.assertEqual((done["exit"], model.request_count()), (EXIT_OK, 2), done["stderr"])
        asked = model.request(1)["body"]["messages"][-1]["content"]
        self.assertIn("review criterion 'quality' has no evidence note of 40 characters or more; a failed review must name its defects", asked)
        self.assertEqual({name: (one["score"], one["note"]) for name, one in kept["criteria"].items()},
                         {"quality": (6, LONG_NOTE + " Again."), "ease": (9, LONG_NOTE)})
        self.assertEqual((kept["verdict"], json.loads(kept["defects"])), ("fail", ["The offer is thin."]))

        done, model, kept = review(short, short)
        self.assertEqual((done["exit"], model.request_count(), kept), (EXIT_ITEM_FAILED, 2, None), "asked once more, never twice")
        self.assertIn("no evidence note", done["stderr"])
        done, model, _ = review({"criteria": {"quality": {"score": "good", "note": LONG_NOTE}}, "verdict": "pass"})
        self.assertEqual((done["exit"], model.request_count()), (EXIT_ITEM_FAILED, 1), "a mark that is not there is not asked for as paper")

    def test_a5_one_model_is_refused_when_skill_71_would_call_the_review_independent(self):
        writer = self.serve(openai_answer(json.dumps(self._scores())))
        self.route_file(writer)
        self.env.pop("SKILL71_REVIEWER_MODEL", None)
        note = note_for(self.run_dir, "copy", "stage", "review")
        (self.run_dir / "copy").mkdir()
        (self.run_dir / "copy" / "public-copy.md").write_text("# Copy\n")
        review = self.runner.start(
            "copy", "stage", "review",
            review_brief(self.run_dir, note, "Stage copy, item stage: review.", "copy/public-copy.md"))
        self.assertEqual(review["exit"], EXIT_ITEM_FAILED)
        self.assertIn("SKILL71_REVIEWER_MODEL", review["stderr"])
        self.assertEqual(writer.request_count(), 0, "refused before the model is called")
        self.assertFalse(Path(str(note) + ".scores.json").exists(), "no scores, so Skill 71 writes no receipt")

    @unittest.skipUnless(ARCHIVE, "needs the pinned pack")
    def test_a5_skill_71s_own_receipt_says_whether_a_second_model_reviewed(self):
        with tarfile.open(ARCHIVE) as pack:
            pack.extractall(self.root / "pack", filter="data")
        skill = self.root / "pack" / "71-blackceo-signature-page"
        model = self.serve(openai_answer(json.dumps(self._scores())))
        writer = load_route(self.route_file(model), "page_writer")
        checker_path = write_route(self.root / "checker-route.json", model.address, "openai_chat", "stand-in-checker")
        checker = load_route(checker_path, "page_checker")
        # Skill 71's own runner, from its spawn of the review worker to the receipt it stamps.
        # Only the admission of a whole run is stood in for: this run has one review and no intake.
        drive = (
            "import sys; from unittest import mock; sys.path.insert(0, sys.argv[1])\n"
            "import stage_gate, swarm_runner as s\n"
            "from pathlib import Path\n"
            "run = Path(sys.argv[2])\n"
            "with mock.patch.object(s.governed_runner, 'admit'):\n"
            "    r = s.Runner(run, s.DEFAULT_CONTRACT, {}, {}, 'generic-shell', sys.argv[3], stages=['copy'])\n"
            "    r.execute_review('copy:review:stage', {'stage': 'copy', 'kind': 'review', 'item': 'stage'})\n"
            "print(r.node_state('copy:review:stage'))\n"
            "print(stage_gate.compute_review_mode(run))\n"
        )
        for second, independent, mode in ((None, False, "SELF-REVIEWED"), (checker, True, "INDEPENDENT")):
            with self.subTest(mode=mode):
                run = self.root / f"run-{mode}"
                (run / "copy").mkdir(parents=True)
                (run / "copy" / "public-copy.md").write_text("# Copy\n")
                (run / "private" / "receipts").mkdir(parents=True)
                (run / "private" / "receipts" / "copy.json").write_text('{"author_session": "author-1"}')
                env = runner_env({**self.env, "UFA_SKILL71_ROOT": str(skill)}, writer, second)
                if second:
                    env["UFA_PAGE_WORKER_CHECKER_ROUTE"] = str(checker_path)
                done = subprocess.run([sys.executable, "-c", drive, str(skill / "scripts"), str(run), WORKER_CMD],
                                      cwd=run, env=env, text=True, capture_output=True, timeout=120)
                self.assertEqual(done.returncode, 0, done.stderr)
                receipt = run / "private" / "reviews" / "copy" / "stage.review.json"
                self.assertTrue(receipt.is_file(), done.stdout + done.stderr)
                stamped = json.loads(receipt.read_text(encoding="utf-8"))
                self.assertIs(stamped["independent_review"], independent)
                self.assertNotEqual(stamped["reviewer_session"], stamped["author_session"])
                self.assertIn(f"Review mode: {mode}", done.stdout)


class TheLooksNextStep(unittest.TestCase):
    """The packet of a page that sends its visitors to a checkout page says "not pictured", and the reviewer took it for a hidden form."""

    def test_the_reviewer_is_told_that_the_page_has_no_form(self):
        from engine.host.pageworker.look import briefing, next_step

        plan = {"action": {"type": "checkout", "target": "https://pay.example.com/bread"}}
        told = next_step({"conversion_plan": plan, "pictures": [{"role": "full-390"}]})
        self.assertIn("no form of its own", told)
        self.assertIn("https://pay.example.com/bread", told)
        self.assertIn("only by what the page itself tells a visitor", told)
        self.assertNotRegex(told, r"\b(8|10)\b", "it states a fact, never a score")
        for other in ({"conversion_plan": plan, "pictures": [{"role": "form-390"}]}, {"conversion_plan": {"action": {"type": "form"}}, "pictures": []},
                      {"conversion_plan": None, "pictures": []}):
            self.assertIsNone(next_step(other), "a form that is missing from the pictures stays missing")
            read = briefing({"lines_to_score": [], "open_form": "not pictured", "ad_match": None, "standard": {}, **other})
            self.assertEqual(read["open_form"], "not pictured")
        read = briefing({"lines_to_score": [], "open_form": "not pictured", "ad_match": None, "standard": {}, "conversion_plan": plan, "pictures": []})
        self.assertEqual(read["open_form"], told)

    def test_an_automatic_fail_says_where_it_was_seen(self):
        from engine.host.pageworker.look import ASK, automatic_defects

        self.assertIn('"automatic_notes"', ASK)
        self.assertEqual(automatic_defects(["garbled_word", "unreadable_text"], {"garbled_word": "'gui' at the\n edge of the hero picture"}),
                         ["automatic fail: garbled_word: 'gui' at the edge of the hero picture", "automatic fail: unreadable_text"])
        self.assertEqual(automatic_defects(["garbled_word"], None), ["automatic fail: garbled_word"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
