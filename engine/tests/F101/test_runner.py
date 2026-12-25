"""F101 sandbox runner tests: standard library only, stand-in files, no sandbox, no network."""
from __future__ import annotations

import http.server
import io
import json
import os
import stat
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
from pathlib import Path
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parents[3]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from engine.host.runner import (  # noqa: E402
    EXIT_BAD_SPEC,
    EXIT_FILES_ERROR,
    EXIT_OK,
    FileNotThere,
    HeartbeatWriter,
    MemoryCompanyFiles,
    RunnerError,
    RunnerFilesError,
    SupabaseStorageFiles,
    changed_files,
    child_environment,
    files_from_spec,
    load_spec,
    main,
    read_heartbeat,
    run_folder_prefix,
    run_job,
    safe_join,
    safe_relative_path,
    sanitize_reason,
    scan_folder,
)

A = "company_demo_a"
B = "company_demo_b"
RUN = "run_f101_a1"
NOW = "2026-12-23T05:00:00Z"


def make_spec(work_dir: str, heartbeat_path: str, command, **extra):
    spec = {
        "job_id": "job_f101_a1",
        "company_id": A,
        "run_id": RUN,
        "attempt": 1,
        "command": list(command),
        "work_dir": work_dir,
        "heartbeat_path": heartbeat_path,
        "heartbeat_interval_seconds": 0.05,
        "secret_env_names": ["GOHIGHLEVEL_API_KEY", "GOHIGHLEVEL_FIREBASE_REFRESH_TOKEN"],
        "files": {"url": "https://files.example.test", "bucket": "company-files"},
    }
    spec.update(extra)
    return spec


def write_spec(path: Path, spec) -> Path:
    path.write_text(json.dumps(spec), encoding="utf-8")
    return path


class RunnerFlowTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.run_dir = self.root / "ufa" / "run"
        self.heartbeat_path = self.root / "ufa" / "heartbeat.json"

    def test_fetch_run_one_job_write_heartbeat_send_changes_back(self):
        files = MemoryCompanyFiles()
        files.put(A, RUN, "brief.txt", b"old brief\n")
        files.put(A, RUN, "site/index.html", b"<h1>same</h1>\n")
        files.put(B, RUN, "other.txt", b"B only\n")
        prefix_b = run_folder_prefix(B, RUN) + "/"
        before_b = {key: value for key, value in files.objects.items() if key.startswith(prefix_b)}

        beats_during_run = []
        seen_child_env = {}

        def job(command, work_dir, env):
            seen_child_env.update(env)
            during = read_heartbeat(self.heartbeat_path)
            beats_during_run.append(during)
            self.assertEqual((work_dir / "brief.txt").read_text(), "old brief\n")
            (work_dir / "brief.txt").write_text("new brief\n")
            (work_dir / "site" / "page.html").write_text("<h1>new</h1>\n")
            return 0, ""

        environ = {
            "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
            "GOHIGHLEVEL_API_KEY": "stand-in-job-token-value",
            "GOHIGHLEVEL_FIREBASE_REFRESH_TOKEN": "stand-in-refresh-value",
            "UFA_JOB_FILES_TOKEN": "stand-in-job-files-token",
            "MODEL_API_KEY": "stand-in-model-key-never-in-sandbox",
        }
        recorded = []
        spec = make_spec(str(self.run_dir), str(self.heartbeat_path), ["python3", "work.py"])
        result = run_job(
            spec,
            files=files,
            environ=environ,
            run_command=job,
            on_beat=recorded.append,
        )

        self.assertEqual(result.exit_code, EXIT_OK)
        self.assertIsNone(result.reason)
        self.assertEqual(result.loaded_files, ["brief.txt", "site/index.html"])
        self.assertEqual(sorted(result.changed_files), ["brief.txt", "site/page.html"])
        self.assertGreaterEqual(result.beats, 1)
        self.assertTrue(recorded, "a beat was written")
        self.assertTrue(beats_during_run and beats_during_run[0], "the job saw a heartbeat while it ran")
        heartbeat = read_heartbeat(self.heartbeat_path)
        self.assertIsNotNone(heartbeat)
        self.assertEqual(heartbeat["job_id"], "job_f101_a1")
        self.assertEqual(heartbeat["company_id"], A)
        self.assertEqual(heartbeat["attempt"], 1)

        # The job's files went back to company A's own run folder only.
        prefix = run_folder_prefix(A, RUN) + "/"
        self.assertEqual(files.objects[prefix + "brief.txt"], b"new brief\n")
        self.assertEqual(files.objects[prefix + "site/page.html"], b"<h1>new</h1>\n")
        self.assertEqual(files.objects[prefix + "site/index.html"], b"<h1>same</h1>\n")
        for key, value in before_b.items():
            self.assertEqual(files.objects[key], value, "company B's files are untouched")
        self.assertEqual(files.sent, [prefix + "brief.txt", prefix + "site/page.html"])
        self.assertNotIn(prefix + "site/index.html", files.sent, "an unchanged file is not sent again")
        self.assertNotIn("heartbeat.json", " ".join(files.sent))
        self.assertEqual(files.fetched, [(A, RUN)])

        # Only this job's secrets were in the child job's environment.
        self.assertEqual(seen_child_env["GOHIGHLEVEL_API_KEY"], "stand-in-job-token-value")
        self.assertNotIn("UFA_JOB_FILES_TOKEN", seen_child_env)
        self.assertNotIn("MODEL_API_KEY", seen_child_env)

    def test_heartbeat_file_never_holds_a_secret_and_lives_outside_the_run_folder(self):
        spec = make_spec(str(self.run_dir), str(self.heartbeat_path), ["true"])
        bad = dict(spec, heartbeat_path=str(self.run_dir / "heartbeat.json"))
        with self.assertRaises(RunnerError) as caught:
            load_spec(write_spec(self.root / "bad.json", bad))
        self.assertEqual(caught.exception.code, EXIT_BAD_SPEC)

        files = MemoryCompanyFiles()
        environ = {"GOHIGHLEVEL_API_KEY": "planted-job-secret-value-123"}
        run_job(spec, files=files, environ=environ, run_command=lambda c, w, e: (0, ""))
        text = self.heartbeat_path.read_text(encoding="utf-8")
        self.assertNotIn("planted-job-secret-value-123", text)
        self.assertEqual(files.sent, [])

    def test_files_come_back_to_the_companys_own_folder_only(self):
        files = MemoryCompanyFiles()
        files.put(A, RUN, "brief.txt", b"a")
        files.put_raw("companies/company_demo_b/runs/run_f101_a1/secret.txt", b"B only")
        run_job(
            make_spec(str(self.run_dir), str(self.heartbeat_path), ["true"]),
            files=files,
            environ={},
            run_command=lambda command, work_dir, env: (
                (work_dir / "extra.txt").write_text("from A"),
                0,
            )[1],
        )
        self.assertFalse((self.run_dir / "secret.txt").exists(), "company B's file was never fetched")
        prefix_a = run_folder_prefix(A, RUN) + "/"
        prefix_b = run_folder_prefix(B, RUN) + "/"
        self.assertIn(prefix_a + "extra.txt", files.objects)
        self.assertEqual(files.objects[prefix_b + "secret.txt"], b"B only")
        for key in files.sent:
            self.assertTrue(key.startswith(prefix_a), f"sent outside company A's folder: {key}")

        # Paths that climb out are refused before any write can happen.
        for bad in ("../company_demo_b/x.txt", "/etc/passwd", "a/../../x", "a//b", "a\\b", "", "a/./b"):
            with self.assertRaises(RunnerFilesError):
                safe_relative_path(bad)
        with tempfile.TemporaryDirectory() as outside:
            with self.assertRaises(RunnerFilesError):
                safe_join(Path(outside), "../escape.txt")
            only = run_folder_prefix(A, RUN) + "/ok.txt"
            self.assertEqual(safe_join(Path(outside), "sub/ok.txt").relative_to(Path(outside).resolve()).as_posix(), "sub/ok.txt")
            self.assertTrue(only.startswith(run_folder_prefix(A, RUN) + "/"))

        storage = SupabaseStorageFiles("https://files.example.test", "company-files", "stand-in-token")
        self.assertEqual(storage.object_key(A, RUN, "nested/out.html"), f"{prefix_a}nested/out.html")
        with self.assertRaises(RunnerFilesError):
            storage.object_key(A, RUN, "../company_demo_b/out.html")
        with self.assertRaises(RunnerFilesError):
            files.send_run_changes(A, RUN, [("../company_demo_b/out.html", b"x")])
        with self.assertRaises(RunnerFilesError):
            SupabaseStorageFiles("http://files.example.test", "company-files", "stand-in-token")
        with self.assertRaises(RunnerFilesError):
            SupabaseStorageFiles("https://files.example.test", "company-files", "")
        with self.assertRaises(RunnerFilesError):
            files_from_spec({"url": "https://files.example.test", "bucket": "company-files"}, {})
        with self.assertRaises(RunnerFilesError):
            files_from_spec({"url": "https://files.example.test", "bucket": "company-files"}, {"UFA_JOB_FILES_TOKEN": ""})

    def test_no_secret_is_written_into_any_file_and_model_key_is_stripped(self):
        files = MemoryCompanyFiles()
        files.put(A, RUN, "brief.txt", b"a")
        environ = {
            "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
            "GOHIGHLEVEL_API_KEY": "planted-job-secret-value-123",
            "GOHIGHLEVEL_FIREBASE_REFRESH_TOKEN": "planted-refresh-value-456",
            "UFA_JOB_FILES_TOKEN": "planted-job-files-token-789",
            "MODEL_API_KEY": "planted-model-key-000",
            "ANTHROPIC_API_KEY": "planted-provider-key-111",
            "OPENAI_API_KEY": "planted-openai-value-222",
            "SUPABASE_SERVICE_ROLE_KEY": "planted-service-role-key-333",
        }
        seen = {}

        def job(command, work_dir, env):
            seen.update(env)
            (work_dir / "out.txt").write_text("plain output")
            return 1, "the job failed using planted-job-secret-value-123 and planted-model-key-000"

        spec = make_spec(str(self.run_dir), str(self.heartbeat_path), ["python3", "work.py"])
        spec_text = json.dumps(spec)
        for secret in ("planted-job-secret-value-123", "planted-refresh-value-456", "planted-model-key-000"):
            self.assertNotIn(secret, spec_text, "the job spec carries no secret")

        result = run_job(spec, files=files, environ=environ, run_command=job)
        self.assertEqual(result.exit_code, 1)
        self.assertIsNotNone(result.reason)
        self.assertNotIn("planted-job-secret-value-123", result.reason)
        self.assertNotIn("planted-model-key-000", result.reason)
        self.assertIn("[hidden]", result.reason)
        self.assertEqual(result.changed_files, ["out.txt"], "changed files still come back on a failed job")

        # No file the runner or the job left behind holds any secret or the model key.
        planted = [value for name, value in environ.items() if "planted" in value]
        for path in self.root.rglob("*"):
            if path.is_file() and not path.is_symlink():
                data = path.read_bytes()
                for value in planted:
                    self.assertNotIn(value.encode(), data, f"secret value written into {path.name}")

        # The child job gets the job's own secrets only; neither the files token nor any model/infra key.
        self.assertEqual(seen["GOHIGHLEVEL_API_KEY"], "planted-job-secret-value-123")
        self.assertEqual(seen["GOHIGHLEVEL_FIREBASE_REFRESH_TOKEN"], "planted-refresh-value-456")
        for name in ("UFA_JOB_FILES_TOKEN", "MODEL_API_KEY", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "SUPABASE_SERVICE_ROLE_KEY"):
            self.assertNotIn(name, seen)
        cleaned = child_environment(environ, ["GOHIGHLEVEL_API_KEY", "MODEL_API_KEY"])
        self.assertIn("GOHIGHLEVEL_API_KEY", cleaned)
        self.assertNotIn("MODEL_API_KEY", cleaned)
        self.assertNotIn("ANTHROPIC_API_KEY", cleaned)

    def test_symlinks_are_never_followed_or_sent_back(self):
        files = MemoryCompanyFiles()
        outside = self.root / "outside-secret.txt"
        outside.write_text("outside data", encoding="utf-8")

        def job(command, work_dir, env):
            (work_dir / "new.txt").write_text("new")
            (work_dir / "link.txt").symlink_to(outside)
            return 0, ""

        result = run_job(
            make_spec(str(self.run_dir), str(self.heartbeat_path), ["true"]),
            files=files,
            environ={},
            run_command=job,
        )
        self.assertEqual(result.changed_files, ["new.txt"])
        self.assertNotIn(run_folder_prefix(A, RUN) + "/link.txt", files.objects)
        self.assertEqual([key for key in files.objects], [run_folder_prefix(A, RUN) + "/new.txt"])

    def test_a_file_put_back_after_it_was_sent_is_sent_again(self):
        files = MemoryCompanyFiles()
        files.put(A, RUN, "words.md", b"version A")
        key = f"{run_folder_prefix(A, RUN)}/words.md"

        def job(command, work_dir, env):
            (work_dir / "words.md").write_text("version B")
            limit = time.monotonic() + 10
            while files.objects[key] != b"version B" and time.monotonic() < limit:
                time.sleep(0.02)
            self.assertEqual(files.objects[key], b"version B", "a finished file goes home while the job works on")
            (work_dir / "words.md").write_text("version A")
            return 0, ""

        run_job(make_spec(str(self.run_dir), str(self.heartbeat_path), ["true"]), files=files, environ={}, run_command=job)
        self.assertEqual(files.objects[key], b"version A")

    def asks_for_home(self, files, said):
        """A job that makes one file and waits until the runner says it is home, as engine/host/compose.py does before it records a page."""
        def job(command, work_dir, env):
            (work_dir / "page.html").write_text("the page")
            ask = Path(env["UFA_FILES_HOME_ASK"])
            ask.write_text("token-1")
            limit = time.monotonic() + 10
            while not ask.with_name("files-home.answer").exists() and time.monotonic() < limit:
                time.sleep(0.02)
            said.append((ask.with_name("files-home.answer").read_text(), [key.rsplit("/", 1)[1] for key in files.sent]))
            return 0, ""
        with mock.patch("engine.host.runner.runner.SEND_PAUSE", 0):
            return run_job(make_spec(str(self.run_dir), str(self.heartbeat_path), ["true"], heartbeat_interval_seconds=60),
                           files=files, environ={}, run_command=job)

    def test_files_are_home_when_the_job_is_told_so_and_do_not_go_twice(self):
        files, said = MemoryCompanyFiles(), []
        result = self.asks_for_home(files, said)
        self.assertEqual(said, [("token-1 home", ["page.html"])])
        self.assertEqual(result.changed_files, ["page.html"])
        self.assertEqual(files.sent, [f"{run_folder_prefix(A, RUN)}/page.html"], "a file that is home is not sent again at the end")
        self.assertEqual([one.name for one in threading.enumerate() if one.name == "files-home"], [])

    def test_a_send_is_tried_again_and_a_job_is_never_told_its_files_are_home_when_they_are_not(self):
        class Slips(MemoryCompanyFiles):
            slips = 0

            def send_run_changes(self, *given):
                if self.slips:
                    self.slips -= 1
                    raise RunnerFilesError("company files request failed: TimeoutError")
                return super().send_run_changes(*given)

        for slips, answer, sent in ((2, "token-1 home", ["page.html"]), (3, "token-1 not home", [])):
            with self.subTest(slips=slips):
                files, said = Slips(), []
                files.slips = slips
                for old in (self.heartbeat_path.parent / "files-home.answer", self.run_dir / "page.html"):
                    old.unlink(missing_ok=True)
                self.asks_for_home(files, said)
                self.assertEqual(said, [(answer, sent)])
                self.assertEqual(len(files.sent), 1, "the end of the job sends what is not home yet")

    def test_a_file_that_is_not_there_is_told_apart_from_files_that_do_not_answer(self):
        codes = {"/gone": (400, b'{"statusCode":"404","error":"not_found","message":"Object not found"}'), "/none": (404, b"{}"),
                 "/down": (500, b"{}"), "/shut": (400, b'{"statusCode":"403","error":"Unauthorized"}')}

        def answer(_opener, request, timeout):
            code, body = codes["/" + request.full_url.rsplit("/", 1)[1]]
            raise urllib.error.HTTPError(request.full_url, code, "no", {}, io.BytesIO(body))

        files = SupabaseStorageFiles("https://files.example.test", "company-files", "stand-in-token")
        with mock.patch("urllib.request.OpenerDirector.open", answer):
            for name, kind in (("gone", FileNotThere), ("none", FileNotThere), ("down", RunnerFilesError), ("shut", RunnerFilesError)):
                with self.subTest(name), self.assertRaises(RunnerFilesError) as caught:
                    files.fetch_file(A, RUN, name)
                self.assertIs(type(caught.exception), kind)

    def test_deleted_files_are_not_sent_back(self):
        files = MemoryCompanyFiles()
        files.put(A, RUN, "gone.txt", b"x")
        files.put(A, RUN, "kept.txt", b"y")
        run_job(
            make_spec(str(self.run_dir), str(self.heartbeat_path), ["true"]),
            files=files,
            environ={},
            run_command=lambda c, w, e: ((w / "gone.txt").unlink(), 0)[1],
        )
        self.assertEqual(files.sent, [])
        self.assertEqual(files.objects[run_folder_prefix(A, RUN) + "/gone.txt"], b"x")

    def test_failure_paths_are_real(self):
        class FailingFiles(MemoryCompanyFiles):
            def __init__(self, fail_fetch=False, fail_send=False):
                super().__init__()
                self.fail_fetch = fail_fetch
                self.fail_send = fail_send

            def fetch_run_folder(self, company_id, run_id, dest_dir):
                if self.fail_fetch:
                    raise RunnerFilesError("company files could not be read")
                return super().fetch_run_folder(company_id, run_id, dest_dir)

            def send_run_changes(self, company_id, run_id, changes):
                if self.fail_send:
                    raise RunnerFilesError("company files could not be written")
                return super().send_run_changes(company_id, run_id, changes)

        spec = make_spec(str(self.run_dir), str(self.heartbeat_path), ["true"])
        with self.assertRaises(RunnerError) as fetch_error:
            run_job(spec, files=FailingFiles(fail_fetch=True), environ={}, run_command=lambda c, w, e: (0, ""))
        self.assertEqual(fetch_error.exception.code, EXIT_FILES_ERROR)
        with self.assertRaises(RunnerError) as send_error, mock.patch("engine.host.runner.runner.SEND_PAUSE", 0):
            run_job(spec, files=FailingFiles(fail_send=True), environ={}, run_command=lambda c, w, e: ((w / "late.txt").write_text("x"), 0, "")[1:])
        self.assertEqual(send_error.exception.code, EXIT_FILES_ERROR)

        # A job that exits nonzero keeps its code and reason, and its changed files still come back.
        files = MemoryCompanyFiles()
        result = run_job(
            spec,
            files=files,
            environ={"GOHIGHLEVEL_API_KEY": "stand-in-job-secret-1"},
            run_command=lambda c, w, e: ((w / "out.txt").write_text("x"), 3, "cannot make the item")[1:],
        )
        self.assertEqual(result.exit_code, 3)
        self.assertEqual(result.reason, "cannot make the item")
        self.assertEqual(files.sent, [run_folder_prefix(A, RUN) + "/out.txt"])

        # A lost program is a real failure line, not an exception.
        result = run_job(
            make_spec(str(self.root / "run2"), str(self.root / "hb2.json"), ["/no/such/program"]),
            files=MemoryCompanyFiles(),
            environ={},
        )
        self.assertEqual(result.exit_code, 127)
        self.assertIn("not found", result.reason or "")

    def test_real_subprocess_runs_with_secret_env_from_environment_only(self):
        files = MemoryCompanyFiles()
        script = (
            "import os, pathlib; "
            "pathlib.Path('out.txt').write_text('written'); "
            "assert os.environ.get('GOHIGHLEVEL_API_KEY') == 'stand-in-real-subprocess-token'; "
            "assert 'UFA_JOB_FILES_TOKEN' not in os.environ"
        )
        result = run_job(
            make_spec(str(self.run_dir), str(self.heartbeat_path), [sys.executable, "-c", script]),
            files=files,
            environ={
                "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
                "GOHIGHLEVEL_API_KEY": "stand-in-real-subprocess-token",
                "UFA_JOB_FILES_TOKEN": "stand-in-files-token-value",
            },
        )
        self.assertEqual(result.exit_code, EXIT_OK, result.reason)
        self.assertEqual(result.changed_files, ["out.txt"])
        self.assertEqual(files.objects[run_folder_prefix(A, RUN) + "/out.txt"], b"written")

    def test_load_spec_and_main_refuse_bad_input(self):
        good = make_spec(str(self.run_dir), str(self.heartbeat_path), ["python3", "work.py"])
        spec_path = write_spec(self.root / "spec.json", good)
        loaded = load_spec(spec_path)
        self.assertEqual(loaded["company_id"], A)
        self.assertEqual(loaded["run_id"], RUN)
        self.assertEqual(loaded["heartbeat_interval_seconds"], 0.05)

        bad_cases = [
            dict(good, extra_field=1),
            {key: value for key, value in good.items() if key != "command"},
            dict(good, company_id="../company_b"),
            dict(good, attempt=0),
            dict(good, command=[]),
            dict(good, command=["ok", ""]),
            dict(good, files={"url": "http://files.example.test", "bucket": "company-files"}),
            dict(good, files={"url": "https://files.example.test", "bucket": "../x"}),
            dict(good, work_dir="relative/run"),
            dict(good, heartbeat_interval_seconds=0),
        ]
        for index, bad in enumerate(bad_cases):
            path = write_spec(self.root / f"bad-{index}.json", bad)
            with self.assertRaises(RunnerError, msg=f"case {index}") as caught:
                load_spec(path)
            self.assertEqual(caught.exception.code, EXIT_BAD_SPEC)

        self.assertEqual(main(["run", "--spec", str(self.root / "missing.json")]), EXIT_BAD_SPEC)
        bad_path = write_spec(self.root / "main-bad.json", dict(good, extra_field=1))
        self.assertEqual(main(["run", "--spec", str(bad_path)]), EXIT_BAD_SPEC)

    def test_heartbeat_writer_writes_json_and_stops(self):
        path = self.root / "ufa" / "hb.json"
        beats = []
        writer = HeartbeatWriter(
            path,
            job_id="job_f101_hb",
            company_id=A,
            attempt=2,
            interval_seconds=0.02,
            on_beat=beats.append,
        )
        writer.start()
        try:
            import time

            deadline = time.time() + 2.0
            while writer.beats < 2 and time.time() < deadline:
                time.sleep(0.02)
        finally:
            writer.stop()
        self.assertGreaterEqual(writer.beats, 2)
        payload = json.loads(path.read_text(encoding="utf-8"))
        self.assertEqual(payload["job_id"], "job_f101_hb")
        self.assertEqual(payload["attempt"], 2)
        self.assertRegex(payload["beat_at"], r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$")
        self.assertEqual(stat.S_IMODE(path.stat().st_mode) & 0o077, 0, "the heartbeat file is private to the sandbox user")
        self.assertIsNone(writer._thread)

    def test_the_reason_of_a_refused_action_is_the_engines_own_sentence(self):
        answer = json.dumps({"action": "page.install", "details": {"long": "x" * 400}, "message": "The page needs a yes.", "state": "refused"})
        self.assertEqual(sanitize_reason(answer, {}), "The page needs a yes.")
        self.assertEqual(sanitize_reason('["a list"]', {}), '["a list"]')

    def test_sanitize_reason_hides_every_secret_value(self):
        env = {"GOHIGHLEVEL_API_KEY": "value-one-secret", "GOHIGHLEVEL_FIREBASE_REFRESH_TOKEN": "refresh-two-secret"}
        line = sanitize_reason("first line\nfailed with value-one-secret and refresh-two-secret\n", env)
        self.assertEqual(line, "failed with [hidden] and [hidden]")
        self.assertEqual(sanitize_reason("x" * 1000, env), "x" * 300)

    def test_scan_folder_and_changed_files(self):
        root = self.root / "scan"
        root.mkdir()
        (root / "a.txt").write_text("one")
        (root / "sub").mkdir()
        (root / "sub" / "b.txt").write_text("two")
        before = scan_folder(root)
        self.assertEqual(sorted(before), ["a.txt", "sub/b.txt"])
        (root / "a.txt").write_text("changed")
        (root / "sub" / "b.txt").write_text("two")
        (root / "c.txt").write_text("new")
        self.assertEqual(changed_files(before, scan_folder(root)), ["a.txt", "c.txt"])

    def test_a_redirect_is_never_followed_so_the_job_token_goes_nowhere_else(self):
        seen = []

        class Host(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_GET(self):
                self.rfile.read(int(self.headers.get("Content-Length") or 0))
                seen.append((self.path, self.headers.get("Authorization")))
                self.send_response(200 if self.path == "/stolen" else 302)
                self.send_header("Location", "/stolen")
                self.end_headers()
                self.wfile.write(b"{}")

            do_POST = do_GET

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Host)
        threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        address = f"http://127.0.0.1:{server.server_port}"
        storage = SupabaseStorageFiles("https://files.example.test", "company-files", "stand-in-token")
        storage.base_url = address  # it takes only an https address itself
        with self.assertRaises(RunnerFilesError):
            storage._request("GET", "/storage/v1/object/a")
        self.assertEqual(seen, [("/storage/v1/object/a", "Bearer stand-in-token")])


if __name__ == "__main__":
    unittest.main()
