"""F80-A5: a page the engine placed and never made gets its picture, and the "not made here" screen shows it.

The page is a real one on this machine, opened by Skill 6's own browser code in a real headless Chromium. Needs what
JOIN needs, a pack that knows page.picture, Playwright, Node and UFA_HEADLESS_SHELL (a headless Chromium).
"""
from __future__ import annotations

import base64
import importlib.util
import json
import os
import shutil
import ssl
import struct
import subprocess
import sys
import tarfile
import tempfile
import unittest
from http.server import BaseHTTPRequestHandler
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "JOIN"))
import test_engine_function as join  # noqa: E402

SHELL = os.environ.get("UFA_HEADLESS_SHELL")
LIVE = "www.example.com"  # the page domain of the example account
PREVIEW, RENDERS = "app.convertandflow.com", "sites.lead" + "connectorhq.com"  # a Preview link, and where it is sent on to
PAGE = b"""<!doctype html><title>Solo</title><body style="margin:0;background:#16324f;color:#fff"><h1>An older page</h1>
<script>fetch('/count', {method: 'POST', body: 'a visit'}).catch(() => {})</script>"""


class Web(BaseHTTPRequestHandler):
    asked = []

    def log_message(self, *args):
        return

    def do_GET(self):
        Web.asked.append((self.command, self.headers["Host"].split(":")[0], self.path))
        self.rfile.read(int(self.headers.get("Content-Length") or 0))
        host = Web.asked[-1][1]
        away = "https://other.example.net/solo" if self.path == "/moved" else "https://" + RENDERS + self.path if host == PREVIEW else None
        found = self.path == "/solo" or host == RENDERS
        body = PAGE if found else b"Not here."
        self.send_response(302 if away else 200 if found else 404)
        if away:
            self.send_header("Location", away)
        self.send_header("Content-Type", "text/html")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    do_POST = do_GET


def ready():
    if not (join.DSN and join.ADMIN and join.ARCHIVE and SHELL and importlib.util.find_spec("playwright")):
        return False
    with tarfile.open(join.ARCHIVE) as pack:
        return "86-ultimate-funnel-ai/ufa/adapters/skill06/placed.py" in pack.getnames()


@unittest.skipUnless(ready(), "needs PostgreSQL, a pack that knows page.picture, Playwright and a headless Chromium")
class PlacedPicture(join.Engine):
    locals().update({name: None for name in dir(join.Engine) if name.startswith("test_")})  # its helpers, not its tests

    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        box = Path(tempfile.mkdtemp(prefix="pp"))
        cls.addClassCleanup(shutil.rmtree, box, True)
        with tarfile.open(join.ARCHIVE) as pack:
            pack.extractall(box / "pack", filter="data")
        subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", f"/CN={LIVE}",
                        "-keyout", str(box / "key.pem"), "-out", str(box / "cert.pem")], check=True, capture_output=True)
        server = join.ThreadingHTTPServer(("127.0.0.1", 0), Web)
        tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        tls.load_cert_chain(box / "cert.pem", box / "key.pem")
        server.socket = tls.wrap_socket(server.socket, server_side=True, do_handshake_on_connect=False)
        join.threading.Thread(target=server.serve_forever, daemon=True).start()
        cls.addClassCleanup(server.server_close)
        cls.addClassCleanup(server.shutdown)

        # Every outside name leads to this machine; nothing of the skill is changed for it.
        shell = box / "browser"
        shell.write_text(f'#!/bin/sh\nexec "{SHELL}" --no-sandbox --ignore-certificate-errors '
                         f'--host-resolver-rules="MAP * 127.0.0.1:{server.server_address[1]}, EXCLUDE 127.0.0.1" "$@"\n')
        shell.chmod(0o755)
        from playwright._impl._driver import compute_driver_executable
        listed = json.loads((Path(compute_driver_executable()[1]).parent / "browsers.json").read_text())["browsers"]
        revision = next(b["revision"] for b in listed if b["name"] == "chromium-headless-shell")
        found = box / f"browsers/chromium_headless_shell-{revision}" / Path(SHELL).parent.name
        found.mkdir(parents=True)
        (found / Path(SHELL).name).symlink_to(shell)
        (box / "site").mkdir()
        (box / "site/sitecustomize.py").write_text(  # as the image's own .pth file tells the skill scripts
            f"import os\nos.environ.update(PLAYWRIGHT_BROWSERS_PATH={str(box / 'browsers')!r}, TMPDIR={str(box)!r})\n")
        cls.box = box

    def setUp(self):
        super().setUp()
        Web.asked = []

    def place(self, address):
        run_id = self.start()
        from ufa.core.contracts import tables
        example = tables.actions()["destination.save"]["example"]["inputs"]
        saved = self.ask({**self.engine_command(run_id, "destination.save", {
            **example, "destination_id": None, "default_page_key": "solo", "pages": [
                {"page_key": "solo", "address": address, "rules": {}, "state": "published",
                 "versions": [{"version": "A", "revision": 1, "page_id": None}]}]}, "destination-1", "save-1", kind="destination"), "expected_revision": 0})
        self.assertEqual(saved["state"], "done", saved)
        return run_id

    def carry_out(self, run_id):
        """The one waiting page job, run as the sandbox runs it, on the whole pack; what it kept goes to the company's files."""
        jobs = self.heavy_jobs()
        self.assertEqual(len(jobs), 1, jobs)
        self.assertNotIn("https:", json.dumps(jobs), "a job carries no address")
        login = join.job_login.open_login(join.ADMIN, self.sql(
            "UPDATE public.jobs SET state = 'running', attempts = 1 WHERE id = %s RETURNING id", jobs[0][0])[0][0])
        self.addCleanup(self.sql, "SELECT public.app_close_job_logins(%s)", login.name)
        folder = Path(tempfile.mkdtemp(dir=self.box))
        for (company, run, path), content in self.files.kept.items():
            if (company, run) == (self.company, run_id):
                (folder / path).parent.mkdir(parents=True, exist_ok=True)
                (folder / path).write_bytes(content)
        done = subprocess.run([sys.executable, *jobs[0][1]["command"][1:]], cwd=folder, capture_output=True, text=True, timeout=240, env={
            **os.environ, "PYTHONPATH": os.pathsep.join(map(str, (self.box / "site", self.root / "apps/web/api/_engine", os.environ.get("PYTHONPATH", "")))),
            "UFA_PACK_ROOT": str(self.box / "pack"), "UFA_WORKER_DB_URL": login.dsn})
        self.files.send_run_changes(self.company, run_id, [
            (str(kept.relative_to(folder)), kept.read_bytes()) for kept in folder.rglob("*") if kept.is_file()])
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
        return json.loads(done.stdout)

    def screen(self, run_id):
        """The app's own page screen, on what the engine's own records answer gives it."""
        kinds = ["page_revision", "destination", "offer", "placed_picture"]  # STORED_PAGE_KINDS in lib/stored-page.ts
        records = join.post(self.address, {"op": "records", "company_id": self.company, "kinds": kinds})[1]["records"]
        files = {f"companies/{company}/runs/{run}/{path}": base64.b64encode(content).decode()
                 for (company, run, path), content in self.files.kept.items() if path.endswith(".png")}
        shown = subprocess.run(["node", "--import", "tsx", "tests/setup/not-made-here-screen.ts"], cwd=join.REPO / "apps/web",
                               input=json.dumps({"company": self.company, "run": run_id, "page": f"{run_id}:solo:A", "records": records, "files": files}),
                               capture_output=True, text=True, timeout=120)
        self.assertEqual(shown.returncode, 0, shown.stderr)
        return json.loads(shown.stdout.splitlines()[-1])

    def test_a_placed_page_gets_its_picture_and_the_screen_shows_it(self):
        run_id = self.place(f"https://{LIVE}/solo")
        self.assertIn("No picture is stored for this page.", self.screen(run_id)["text"])  # until the job has run
        result = self.carry_out(run_id)
        self.assertEqual((result["action"], result["state"], result["details"]["not_opened"]), ("page.picture", "done", []), result)

        kept = self.store.get(self.company, "placed_picture", f"{run_id}:solo")["body"]
        self.assertEqual((kept["page_key"], kept["address"]), ("solo", f"https://{LIVE}/solo"))
        files = {picture["view"]: self.files.kept[self.company, run_id, picture["file"].split("/", 3)[3]] for picture in kept["pictures"]}
        self.assertEqual({view: struct.unpack(">II", png[16:24])[0] for view, png in files.items()}, {"phone": 390, "desktop": 1440})
        self.assertEqual(self.store.find(self.company, "page_revision"), [])
        pages = [asked for asked in Web.asked if asked[2] != "/favicon.ico"]
        self.assertEqual(pages, [("GET", LIVE, "/solo")] * 2, "the page is opened twice and nothing is sent to it")

        shown = self.screen(run_id)
        self.assertEqual(base64.b64decode(shown["picture"]), files["desktop"])
        self.assertRegex(shown["text"], r"Picture taken \w+ \d+, \d{4} at \d+:\d\d [AP]M Eastern\.")
        self.assertNotIn("No picture is stored", shown["text"])

    def test_a_convert_and_flow_preview_link_is_followed_to_the_page(self):
        run_id = self.place(f"https://{PREVIEW}/preview/pg_1")
        self.assertEqual(self.carry_out(run_id)["details"]["not_opened"], [])
        self.assertTrue(self.screen(run_id)["picture"])

    def test_a_page_that_will_not_open_leaves_it_placed_and_the_plain_sentence_on_screen(self):
        for address in (f"https://{LIVE}/gone", f"https://{LIVE}/moved"):
            with self.subTest(address):
                super().setUp()
                run_id = self.place(address)
                result = self.carry_out(run_id)
                self.assertEqual((result["state"], [page["page_key"] for page in result["details"]["not_opened"]]), ("done", ["solo"]), result)
                self.assertEqual(self.store.find(self.company, "destination")[0]["pages"][0]["address"], address)
                shown = self.screen(run_id)
                self.assertIsNone(shown["picture"])
                self.assertIn("No picture is stored for this page.", shown["text"])

    def test_an_address_outside_the_companys_own_domain_is_never_opened(self):
        run_id = self.place("https://other.example.net/solo")
        self.assertIn("not on the company's own page domain", self.carry_out(run_id)["details"]["not_opened"][0]["reason"])
        self.assertEqual(Web.asked, [])
        self.assertIn("No picture is stored for this page.", self.screen(run_id)["text"])

    def test_a_picture_job_that_cannot_be_made_leaves_the_page_placed(self):
        with mock.patch.object(sys.modules["engine.host.compose"], "queue_heavy", side_effect=RuntimeError("no job today")) as asked:
            self.place(f"https://{LIVE}/solo")
        asked.assert_called_once()
        self.assertEqual(self.heavy_jobs(), [])


if __name__ == "__main__":
    unittest.main()
