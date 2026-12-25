"""REALPUBLISH: a page job in the files the worker image holds, with the real Skill 6 and Skill 44 code.

The job runs through the worker's own entry (engine.host.runner), as the keeper starts it. Skill 6 drives a real
browser and reads the pages back with the real agent-browser; Skill 44's write gate asks the app's own route. Only
web answers are played: Convert & Flow's (played_app.html, played_builder.html), the company files' and the
database's address. As in the sandbox, the job reaches only the names on its list (CAF_HOSTS in job-runner.ts).
Needs what JOIN needs, and a pack with the page skills, Playwright, UFA_AGENT_BROWSER (the agent-browser 0.27.0
program) and UFA_HEADLESS_SHELL (a headless Chromium).
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import importlib.util
import json
import os
import re
import shutil
import signal
import socket
import socketserver
import ssl
import subprocess
import sys
import tarfile
import tempfile
import time
import unittest
import urllib.parse
import urllib.request
import uuid
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "JOIN"))
import test_engine_function as join  # noqa: E402

AGENT_BROWSER, SHELL = os.environ.get("UFA_AGENT_BROWSER"), os.environ.get("UFA_HEADLESS_SHELL")
CAF = "gohigh" + "level"
APP, INTERNAL, SERVICES = f"app.{CAF}.com", "backend.lead" + "connectorhq.com", "services.lead" + "connectorhq.com"
MINT, STUDIO, STORE, PREVIEW = "securetoken.googleapis.com", "studio.example.test", "store.example.test", "link.convertandflow.com"
AGENCY_LINKS = "www.agency-links.example.com"  # where an agency with a link address of its own gives its Preview links
LIVE = "www.example.com"  # the page domain of the example account
PUBLIC = "93.184.216.34"  # its public address, which the page reader checks before it connects
SIGNING = "planted-signing-secret-for-this-test"
WORDS = ("Solo owners sign up here for a quiet planning morning. Bring your notes, your calendar and the one question you keep "
         "putting off. We read your week together, take out what does not pay, and write the next ten days down on one page. ")


def page_html(version):
    return (f'<section id="hero-{version}" style="background:#16324f;color:#fff;padding:60px"><h1>Start today, version {version}</h1><p>{WORDS}</p></section>\n'
            f'<section id="story-{version}" style="background:#f2e8cf;padding:60px"><h2>What happens in the planning morning</h2><p>{WORDS}</p><p>Two quiet hours.</p></section>')


def node_names(allowed, port):
    """Playwright's own requests come from its Node program, which asks neither the browser nor Python for a name: this file, loaded
    first by Node, leads the allowed names to the played answers and stops all others."""
    return f"""const net = require('net'), tls = require('tls');
const allowed = {json.dumps([host.replace("*", "") for host in allowed])};
for (const from of [net, tls]) {{
  const real = from.connect;
  from.connect = (options, ...more) => {{
    if (!options || !options.host || ['127.0.0.1', 'localhost', '::1'].includes(options.host)) return real(options, ...more);
    if (!allowed.some((name) => options.host.endsWith(name))) throw new Error('the sandbox may not reach ' + options.host);
    return real({{ ...options, host: '127.0.0.1', port: {port}, servername: options.servername || options.host }}, ...more);
  }};
}}"""


class Played(BaseHTTPRequestHandler):
    """Every outside address of the job, answered on this machine by its name."""
    test = None

    def log_message(self, *args):
        return

    def say(self, body, kind="application/json", status=200, **more):
        data = body if isinstance(body, bytes) else (body if isinstance(body, str) else json.dumps(body)).encode()
        self.send_response(status)
        for name, value in (("Content-Type", kind), ("Content-Length", str(len(data))), ("Access-Control-Allow-Origin", "*"),
                            ("Access-Control-Allow-Headers", "*"), *((name.replace("_", "-"), value) for name, value in more.items())):
            self.send_header(name, value)
        self.end_headers()
        self.wfile.write(data)

    def do_OPTIONS(self):
        self.say("")

    def do_GET(self):
        self.answer(None)

    def do_POST(self):
        self.answer(self.rfile.read(int(self.headers.get("Content-Length") or 0)))

    def answer(self, body):
        host, address = self.headers["Host"].split(":")[0], urllib.parse.urlsplit(self.path)
        path, test = urllib.parse.unquote(address.path), self.test
        test.asked.append((self.command, host, path))
        if path == "/favicon.ico":
            return self.say("", status=204)
        if host == MINT:
            return self.say({"id_token": "planted-id-token", "refresh_token": "planted-refresh", "expires_in": "3600", "user_id": "planted-user-1"})
        if host == INTERNAL:
            return self.say({"apiKey": "planted-api-key", "userId": "planted-user-1", "companyId": "planted-agency", "token": "t", "jwt": "j",
                             "refreshJwt": "r", "authToken": "a", "refreshToken": "f"})
        if host == APP:
            return self.app(path, json.loads(body) if body else None)
        if host in (PREVIEW, AGENCY_LINKS):
            return self.preview(test.state["pages"][path.rsplit("/", 1)[1]])
        if host == LIVE and test.state.get("shielded"):  # whether a page is there or not
            return self.say("<p>Performing security verification</p>", "text/html", 403, cf_mitigated="challenge")
        if host == LIVE:  # a visitor gets a page here once the owner has clicked Publish
            page = next((p for p in test.state["pages"].values() if p["id"] in test.clicked and p["seo"].get("canonical") == f"https://{LIVE}{path}"), None)
            return self.preview(page) if page else self.say("<p>Not here.</p>", "text/html", 404)
        if host == SERVICES and path == "/funnels/funnel/list":  # a new funnel has no domain
            rows = [{"_id": one["id"], "name": one["name"], "domainId": "domain-1" if test.state.get("shielded") else "", "steps": [{"pages": [page]} for page in one["pages"]]}
                    for one in test.state["funnels"].values()]
            return self.say({"funnels": rows, "count": len(rows)})
        if host == SERVICES:  # the one thing Skill 44 writes here: a tag on a contact
            if self.command == "POST":
                test.tags += json.loads(body)["tags"]
            return self.say({"contact": {"id": "contact-1", "locationId": "location-a", "tags": test.tags}, "tags": test.tags})
        if host == STUDIO:  # the app's own route, in Node
            request = urllib.request.Request(f"http://127.0.0.1:{test.door}{self.path}", headers={"Authorization": self.headers.get("Authorization", "")})
            try:
                with urllib.request.urlopen(request, timeout=30) as told:
                    return self.say(told.read(), status=told.status)
            except urllib.error.HTTPError as refused:
                return self.say(refused.read(), status=refused.code)
        if path.startswith("/rest/v1/"):
            return self.rows(path.rsplit("/", 1)[1], urllib.parse.parse_qsl(address.query))
        return self.files(path, body)

    def app(self, path, sent):
        state = self.test.state
        if path == "/played/state":
            return self.say(state)
        if path == "/played/funnel":
            made = {"id": f"funnel-{len(state['funnels']) + 1}", "name": sent["name"], "pages": []}
            state["funnels"][made["id"]] = made
            return self.say(made)
        if path == "/played/page":
            made = {"id": f"page-{len(state['pages']) + 1}", "name": sent["name"], "path": sent["path"], "blocks": [], "seo": {}}
            state["pages"][made["id"]] = made
            state["funnels"][sent["funnel"]]["pages"].append(made["id"])
            return self.say(made)
        if path == "/played/save":
            state["pages"][sent["id"]] = sent
            return self.say({})
        return self.say((HERE / ("played_builder.html" if path.startswith("/builder/") else "played_app.html")).read_bytes(), "text/html; charset=utf-8")

    def preview(self, page):
        seo = page["seo"]
        meta = "".join(f'<meta name="{name}" content="{seo.get(name, "")}">' for name in ("description", "keywords", "author"))
        self.say(f'<!doctype html><html lang="{seo.get("language", "")}"><head><meta charset="utf-8"><title>{seo.get("title", "")}</title>{meta}'
                 f'<link rel="canonical" href="{seo.get("canonical", "")}"><style>{page.get("css", "")}</style></head><body>' + "".join(b["html"] for b in page["blocks"]) + "</body></html>",
                 "text/html; charset=utf-8")

    def rows(self, table, query):
        """The app's own two reads, as the database's address answers them."""
        from psycopg import sql
        filters = [(name, *value.split(".", 1)) for name, value in query if name not in ("select", "limit", "order")]
        asked = dict(query)
        text = sql.SQL("SELECT coalesce(json_agg(t), '[]') FROM (SELECT {} FROM {} WHERE {} {} LIMIT {}) t").format(
            sql.SQL(", ").join(map(sql.Identifier, dict(query)["select"].split(","))),
            sql.Identifier(self.headers.get("Accept-Profile", "public"), table),
            sql.SQL(" AND ").join(sql.SQL("{}::text {} %s").format(sql.Identifier(name), sql.SQL({"eq": "=", "like": "LIKE"}[how]))
                                  for name, how, _ in filters),
            sql.SQL("ORDER BY {} DESC").format(sql.Identifier(asked["order"].removesuffix(".desc"))) if "order" in asked else sql.SQL(""),
            sql.Literal(int(asked["limit"]) if "limit" in asked else None))
        self.say(self.test.sql(text, *[value for _, _, value in filters])[0][0])

    def files(self, path, body):
        kept, head = self.test.files.kept, "/storage/v1/object/"
        if path.startswith(head + "list/"):
            prefix, names = json.loads(body)["prefix"], {}
            for company, run, name in kept:
                key = f"companies/{company}/runs/{run}/{name}"
                if key.startswith(prefix):
                    first, _, more = key[len(prefix):].partition("/")
                    names[first] = None if more else "file"
            return self.say([{"name": name, "id": which} for name, which in sorted(names.items())])
        _, company, _, run, name = path[len(head):].split("/", 1)[1].split("/", 4)
        if self.command == "POST":
            kept[company, run, name] = body
            return self.say({})
        return self.say(kept[company, run, name], "application/octet-stream")


def ready():
    if not (join.DSN and join.ADMIN and join.ARCHIVE and AGENT_BROWSER and SHELL and importlib.util.find_spec("playwright")):
        return False
    with tarfile.open(join.ARCHIVE) as pack:
        return any(name.startswith("06-ghl-install-pages/") for name in pack.getnames())


@unittest.skipUnless(ready(), "needs PostgreSQL, a pack with the page skills, Playwright, agent-browser and a headless Chromium")
class RealPublish(join.Engine):
    maxDiff = None
    MORE = ()  # further names a test plays (engine/tests/PAGEWRITER)
    locals().update({name: None for name in dir(join.Engine) if name.startswith("test_")})  # its helpers, not its tests

    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        box = cls.box = Path(tempfile.mkdtemp(prefix="rp"))
        cls.addClassCleanup(shutil.rmtree, box, True)
        # The image's own folders, filled as engine/image/build.sh and the Dockerfile fill them.
        cls.image = box / "opt"
        for part in ("api", "host"):
            shutil.copytree(join.REPO / "engine" / part, cls.image / "engine" / part, ignore=shutil.ignore_patterns("__pycache__"))
        shutil.copy(join.REPO / "engine/fetch_pack.py", cls.image / "engine")
        with tarfile.open(join.ARCHIVE) as pack:
            pack.extractall(cls.image / "pack", filter="data")

        names = ",".join(f"DNS:{name}" for name in (APP, INTERNAL, SERVICES, MINT, STUDIO, STORE, PREVIEW, AGENCY_LINKS, LIVE, *cls.MORE)) + ",IP:127.0.0.1"
        subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=played", "-addext",
                        "subjectAltName=" + names, "-keyout", str(box / "key.pem"), "-out", str(box / "ca.pem")], check=True, capture_output=True)
        with mock.patch.object(join.ThreadingHTTPServer, "request_queue_size", 64):  # a page asks for all its pictures at once
            server = join.ThreadingHTTPServer(("127.0.0.1", 0), Played)
        tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        tls.load_cert_chain(box / "ca.pem", box / "key.pem")
        server.socket = tls.wrap_socket(server.socket, server_side=True, do_handshake_on_connect=False)
        join.threading.Thread(target=server.serve_forever, daemon=True).start()
        cls.addClassCleanup(server.server_close)
        cls.addClassCleanup(server.shutdown)
        port = server.server_address[1]

        class Gate(socketserver.BaseRequestHandler):
            """The way to AGENCY_LINKS: shut, as the sandbox's firewall is, until the app opens it."""

            def handle(self):
                if not cls.opened:
                    return
                with socket.create_connection(("127.0.0.1", port)) as onward:
                    back = join.threading.Thread(target=self.pump, args=(onward, self.request), daemon=True)
                    back.start()
                    self.pump(self.request, onward)
                    back.join(30)

            @staticmethod
            def pump(source, target):
                try:
                    while data := source.recv(65536):
                        target.sendall(data)
                    target.shutdown(socket.SHUT_WR)
                except OSError:
                    pass

        cls.opened = False
        gate = socketserver.ThreadingTCPServer(("127.0.0.1", 0), Gate)
        gate.daemon_threads = True
        join.threading.Thread(target=gate.serve_forever, daemon=True).start()
        cls.addClassCleanup(gate.server_close)
        cls.addClassCleanup(gate.shutdown)

        # Names on the sandbox's list lead to the played answers and all others to nothing; nothing of the skills is changed for it.
        block = re.search(r"const CAF_HOSTS = (\[.*?\]);", (join.REPO / "apps/web/src/lib/job-runner.ts").read_text(), re.S)[1]
        caf_hosts = json.loads(subprocess.run(["node", "-p", f"JSON.stringify({block})"], capture_output=True, text=True, check=True).stdout)
        allowed = {**dict.fromkeys([*caf_hosts, MINT, STUDIO, STORE, LIVE.removeprefix("www."), LIVE, *cls.MORE], port), AGENCY_LINKS: gate.server_address[1]}
        rules = ", ".join([*(f"MAP {name} 127.0.0.1:{way}" for name, way in allowed.items()), "MAP * ~NOTFOUND", "EXCLUDE 127.0.0.1", "EXCLUDE localhost"])
        shell, tool = box / "browser", box / "bin/agent-browser"
        shell.write_text(f'#!/bin/sh\nexec "{SHELL}" --no-sandbox --ignore-certificate-errors '
                         f'--host-resolver-rules="{rules}" "$@"\n')
        from playwright._impl._driver import compute_driver_executable
        listed = json.loads((Path(compute_driver_executable()[1]).parent / "browsers.json").read_text())["browsers"]
        revision = next(b["revision"] for b in listed if b["name"] == "chromium-headless-shell")
        where = Path(SHELL).parent.name
        (box / f"browsers/chromium_headless_shell-{revision}" / where).mkdir(parents=True)
        (box / f"browsers/chromium_headless_shell-{revision}" / where / Path(SHELL).name).symlink_to(shell)
        tool.parent.mkdir()
        (box / "s").mkdir()
        # The Dockerfile's own command, with a short socket folder: this machine's test folders are long.
        tool.write_text(f'#!/bin/sh\nexport AGENT_BROWSER_EXECUTABLE_PATH="{shell}" AGENT_BROWSER_ARGS=--no-sandbox AGENT_BROWSER_SOCKET_DIR="{box}/s"\n'
                        f'exec "{AGENT_BROWSER}" "$@"\n')
        shell.chmod(0o755)
        tool.chmod(0o755)
        # Asked to close with nothing open, it would start itself and stay.
        cls.addClassCleanup(lambda: any((box / "s").iterdir()) and subprocess.run([str(tool), "close"], capture_output=True))
        (box / "names.js").write_text(node_names([name for name in allowed if name != AGENCY_LINKS], port))
        site = box / "site"
        site.mkdir()
        (site / "sitecustomize.py").write_text(
            "import fnmatch, os, socket\n"
            f"os.environ.update(SSL_CERT_FILE={str(box / 'ca.pem')!r}, REQUESTS_CA_BUNDLE={str(box / 'ca.pem')!r}, "
            f"PLAYWRIGHT_BROWSERS_PATH={str(box / 'browsers')!r}, TMPDIR={str(box)!r}, "
            f"NODE_EXTRA_CA_CERTS={str(box / 'ca.pem')!r}, NODE_OPTIONS={'--require ' + json.dumps(str(box / 'names.js'))!r})\n"
            "real = socket.getaddrinfo\n"
            "def getaddrinfo(host, port, *a, **k):\n"
            f"    if host == {LIVE!r}:\n"
            f"        return real({PUBLIC!r}, port, *a, **k)\n"
            "    if host in ('127.0.0.1', 'localhost', '::1', None):\n"
            "        return real(host, port, *a, **k)\n"
            f"    way = next((way for name, way in {allowed!r}.items() if fnmatch.fnmatch(host, name)), None)\n"
            "    if way is None:\n"
            "        raise socket.gaierror(socket.EAI_NONAME, 'not on the address list: ' + str(host))\n"
            "    return real('127.0.0.1', way, *a, **k)\n"
            "socket.getaddrinfo = getaddrinfo\n"
            "connect = socket.create_connection\n"
            "def create_connection(address, *a, **k):\n"
            f"    return connect(('127.0.0.1', {port}) if address[0] == {PUBLIC!r} else address, *a, **k)\n"
            "socket.create_connection = create_connection\n")
        cls.base_env = {
            "PATH": os.pathsep.join([str(tool.parent), str(Path(sys.executable).parent), os.environ["PATH"]]), "TMPDIR": str(box), "HOME": str(box / "home"),
            "PYTHONPATH": os.pathsep.join(map(str, (site, cls.image, cls.image / "pack/86-ultimate-funnel-ai", os.environ.get("PYTHONPATH", "")))),
            "UFA_PACK_ROOT": str(cls.image / "pack"), "PYTHONDONTWRITEBYTECODE": "1"}

        cls.app_env = {**os.environ, "NEXT_PUBLIC_SUPABASE_URL": f"https://127.0.0.1:{port}", "SUPABASE_SERVICE_ROLE_KEY": "planted-service-key",
                       "SUPABASE_JWT_SECRET": SIGNING, "NODE_EXTRA_CA_CERTS": str(box / "ca.pem")}
        door = subprocess.Popen(["node", "--import", "tsx", str(HERE / "app_door.mts")], cwd=join.REPO / "apps/web", stdout=subprocess.PIPE, text=True,
                                env=cls.app_env)
        cls.addClassCleanup(door.stdout.close)
        cls.addClassCleanup(door.wait)
        cls.addClassCleanup(door.kill)
        cls.door = int(door.stdout.readline())

    def setUp(self):
        super().setUp()
        self.asked, self.tags, self.clicked = [], [], set()
        self.aliases, self.links_asked = {AGENCY_LINKS: ["brand.ludicrous.cloud"]}, []
        binding = self.store.find(self.company, "binding")[0]
        self.state = {"location_id": "location-a", "location_name": binding["location_name"], "preview_host": PREVIEW, "funnels": {}, "pages": {}}
        self.enterContext(mock.patch.object(Played, "test", self))

    def pass_of(self, job_id, company=None, attempt=1, seconds=600):
        """As approvalsPass in apps/web/src/lib/launch-approvals.ts signs it."""
        part = lambda value: base64.urlsafe_b64encode(value).rstrip(b"=").decode()  # noqa: E731
        claims = {"role": "job_approvals", "sub": job_id, "company_id": company or self.company, "attempt": attempt, "exp": int(time.time()) + seconds}
        text = part(b'{"alg":"HS256","typ":"JWT"}') + "." + part(json.dumps(claims).encode())
        return text + "." + part(hmac.digest(SIGNING.encode(), text.encode(), hashlib.sha256))

    def preview_hosts(self, job_id, run_id, link=None):
        """The app's own code: the page addresses a job starts with or, for a Preview link it could not open, the host to open."""
        asked = {"job": {"job_id": job_id, "company_id": self.company, "run_id": run_id}, "link": link, "aliases": self.aliases}
        done = subprocess.run(["node", "--import", "tsx", str(HERE / "preview_door.mts"), json.dumps(asked)], cwd=join.REPO / "apps/web", timeout=120,
                              capture_output=True, text=True, env={**self.app_env, "ENGINE_ADDRESS": self.address, "UFA_ENGINE_SECRET": join.SECRET})
        self.assertEqual(done.returncode, 0, done.stderr)
        return json.loads(done.stdout.splitlines()[-1])

    def answer_previews(self, ask, over, job_id, run_id):
        """The part of lib/sandbox.ts beside a running job (its own unit test drives the real one)."""
        while not over.wait(0.5):
            if ask.exists() and not Path(f"{ask}.answer").exists():
                link = ask.read_text()
                self.links_asked.append(link)
                host = self.preview_hosts(job_id, run_id, link)
                type(self).opened = host == AGENCY_LINKS
                Path(f"{ask}.answer").write_text("open" if host else "closed")

    def carry_out(self, run_id, until=None):
        """The oldest waiting page job, started as the keeper starts it: its spec, its own login, its own passes."""
        job_id, payload = self.sql("UPDATE public.jobs SET state = 'running', attempts = 1 WHERE id = (SELECT id FROM public.jobs WHERE company_id = %s "
                                   "AND kind = 'heavy' AND state = 'queued' ORDER BY created_at LIMIT 1) RETURNING id::text, payload", self.company)[0]
        login = join.job_login.open_login(join.ADMIN, job_id)
        sandbox = Path(tempfile.mkdtemp(prefix="v", dir=self.box))
        spec = {"job_id": job_id, "company_id": self.company, "run_id": run_id, "attempt": 1, "command": payload["command"],
                "files": {"url": f"https://{STORE}", "bucket": "company-files"}, "work_dir": str(sandbox / "run"),
                "heartbeat_path": str(sandbox / "heartbeat.json"), "secret_env_names": ["UFA_WORKER_DB_URL", "MISSION_CONTROL_URL", "MC_API_TOKEN"]}
        (sandbox / "spec.json").write_text(json.dumps(spec))
        self.job_env = {**self.base_env, "UFA_COMPANY_ID": self.company, "UFA_RUN_ID": run_id, "UFA_JOB_ID": job_id, "COMPANY_SLUG": self.company,
                        "UFA_PREVIEW_ASK": str(sandbox / "preview-link"), "UFA_WORKER_DB_URL": login.dsn, "UFA_JOB_FILES_TOKEN": "planted-files-pass", "MISSION_CONTROL_URL": f"https://{STUDIO}",
                        "MC_API_TOKEN": self.pass_of(job_id), f"{CAF.upper()}_LOCATION_ID": "location-a", f"{CAF.upper()}_API_KEY": "planted-private-token",
                        f"{CAF.upper()}_FIREBASE_REFRESH_TOKEN": "planted-sign-in-token"}
        type(self).opened = AGENCY_LINKS in self.preview_hosts(job_id, run_id)
        over = join.threading.Event()
        beside = join.threading.Thread(target=self.answer_previews, args=(sandbox / "preview-link", over, job_id, run_id))
        beside.start()
        try:
            job = subprocess.Popen([sys.executable, "-m", "engine.host.runner", "run", "--spec", str(sandbox / "spec.json")], cwd=sandbox,
                                   env=self.job_env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, start_new_session=True)
            if until is not None:  # its time is over: the whole sandbox ends, and nothing of it is sent any more
                until()
                os.killpg(job.pid, signal.SIGKILL)
            out, err = job.communicate(timeout=500)
        finally:
            over.set()
            beside.join()
        done = subprocess.CompletedProcess(job.args, job.returncode, out, err)
        self.job_said = done.stderr.strip()
        return job_id, login, done

    def finish(self, job_id, login):
        self.sql("SELECT public.app_close_job_logins(%s)", login.name)
        self.sql("UPDATE public.jobs SET state = 'done' WHERE id = %s", job_id)

    def answered(self, action, done):
        """What the sandbox's own command answered, as the engine's store keeps it."""
        kept = self.sql("SELECT result_text FROM ufa.commands WHERE client_id = %s AND command_text::jsonb ->> 'action' = %s AND result_state <> 'running' "
                        "ORDER BY seq DESC LIMIT 1", self.company, action)
        self.assertTrue(kept, done.stderr + done.stdout)
        return json.loads(kept[0][0])

    def result(self, command, run_id):
        """Asked in the app, done in the sandbox, read back from the engine's own store."""
        self.assertEqual(self.ask(command)["state"], "running")
        job_id, login, done = self.carry_out(run_id)
        self.finish(job_id, login)
        return self.answered(command["action"], done)

    def save_version(self, run_id, version):
        from ufa.core.contracts import records, tables
        host = self.command.make_dispatcher(company_id=self.company).host
        body = json.loads(json.dumps(tables.examples()["shapes"]["page_revision"]))
        kept = {name: host.keep_file(self.company, run_id, f"solo/{version}/{name}.html", page_html(version).encode()) for name in ("r1", "r1-paste")}
        body.update(page_key="solo", version=version, html_file=kept["r1"], paste_ready_file=kept["r1-paste"], undo_point=None)
        # The look of a design system 2 page asks a model for its opinion, and no model is played here.
        body.update(design_system=1, design_record=None, look_receipt=None)
        self.store.put("page_revision", records.new("stored_record", client_id=self.company, workspace_id="workspace-a", location_id="location-a",
                                                    run_id=run_id, kind="page_revision", record_id=f"{run_id}:solo:{version}", revision=1, body=body))
        return f"{run_id}:solo:{version}"

    def install(self, run_id, version, funnel_id=None, wanted="done"):
        page = self.save_version(run_id, version)
        inputs = {"page_key": "solo", "version": version, "revision": 1, "funnel_id": funnel_id, "funnel_name": None if funnel_id else f"Solo owners {version}",
                  "page_id": None, "page_name": f"Solo {version}", "path": f"/solo-{version.lower()}", "chooser_file": None, "seo": {
                      "title": f"Planning morning {version}", "description": "A quiet planning morning for solo owners.", "author": "Example Owner",
                      "keywords": ["planning morning", "solo owners", "calendar"], "canonical": f"https://www.example.com/solo-{version.lower()}"}}
        answer = self.result(self.engine_command(run_id, "page.install", inputs, page, f"install-{version}"), run_id)
        self.assertEqual(answer["state"], wanted, answer)
        return answer if wanted == "failed" else answer["details"]

    def yes(self, run_id, kind, action, target, key, more_kind="page", plan="Do this one thing."):
        """The owner's yes, asked for by the engine and given in the app."""
        soon = (datetime.now(timezone.utc) + timedelta(days=1)).strftime("%Y-%m-%dT%H:%M:%SZ")
        request = {"kind": kind, "action": action, "object": {"kind": more_kind, "id": target, **({"revision": 1} if more_kind == "page" else {})}, "plan": plan,
                   "audience": "Solo owners", "amount": None, "expires_at": soon, "undo": "It can be put back."}
        asked = self.ask(self.engine_command(run_id, "approval.ask", {"request": request}, target, key, kind=more_kind))
        self.assertEqual(asked["state"], "done", asked)
        approval_id = asked["details"]["approval_id"]
        self.sql("UPDATE public.approvals SET status = 'approved', decided_by = %s::jsonb, decided_at = now(), decided_in = 'app' "
                 "WHERE company_id = %s AND approval_id = %s", json.dumps({"kind": "owner", "id": "owner-1"}), self.company, approval_id)
        return approval_id

    def test_two_versions_go_in_and_skill_6s_publish_gate_reads_the_owners_yes(self):
        run_id = self.start()
        from ufa.core.contracts import contract_tests
        destination = contract_tests.example("destination", client_id=self.company, run_id=run_id)
        for version in (v for p in destination["pages"] for v in p["versions"]):
            version["page_id"] = None  # no install writes it: the yes must find the page by what Skill 6 made
        self.store.put("destination", destination)
        a = self.install(run_id, "A")
        b = self.install(run_id, "B")  # in a funnel of its own: the domain of A's opens every page there
        self.assertNotEqual(a["funnel_id"], b["funnel_id"])
        self.assertEqual([p["name"] for p in self.state["pages"].values()], ["Solo A", "Solo B"])
        for version, made in (("A", a), ("B", b)):
            self.assertIn(f"Start today, version {version}", self.state["pages"][made["page_id"]]["blocks"][0]["html"])
            self.assertEqual({p["view"] for p in made["pictures"]}, {"phone", "desktop"})
            self.assertFalse(made["published"])

        page = f"{run_id}:solo:A"
        approval_id = self.yes(run_id, "publish", "page.publish", page, "ask-publish")
        act = self.engine_command(run_id, "approval.act", {"approval_id": approval_id}, run_id, "act-1", kind="campaign")
        answer = self.result(act, run_id)
        # Both gates let it through; Skill 6 presses no Publish before the owner-gated proof run, so the owner gets the click for this very page.
        self.assertIn("Your yes is good and every check passed", answer["message"], answer)
        self.assertIn(f"/page-builder/{a['page_id']} and click Publish", answer["recovery_action"], answer)
        self.skill_6s_gate(run_id, approval_id, a, b)
        self.the_owners_click(run_id, approval_id, page, a["page_id"])

    def test_a_page_behind_a_bot_check_is_kept_as_seen_by_the_owner_and_only_on_that_word(self):
        from ufa.adapters.skill06 import guards
        if not hasattr(guards, "seen_there"):
            self.skipTest("the pinned engine does not know a bot check yet")
        run_id = self.start()
        from ufa.core.contracts import contract_tests
        self.store.put("destination", contract_tests.example("destination", client_id=self.company, run_id=run_id))
        made = self.install(run_id, "A")
        page, inputs = f"{run_id}:solo:A", {"page_key": "solo", "version": "A", "revision": 1, "page_id": made["page_id"]}
        self.state["shielded"] = True  # the owner chose the domain, and it shows every program a bot check

        def act(approval_id):
            return self.result(self.engine_command(run_id, "approval.act", {"approval_id": approval_id}, run_id, f"act-{approval_id}", kind="campaign"), run_id)

        first = act(self.yes(run_id, "publish", "page.publish", page, "ask-publish"))
        self.assertEqual((first["state"], first["failure_code"]), ("refused", "unavailable"), first)
        join.StandInModel.script[:] = [("page__publish", inputs), "Sent."]
        self.turn("turn-looked", "I published it.")
        job_id, login, done = self.carry_out(run_id)
        self.finish(job_id, login)
        told = self.answered("page.publish", done)
        says = f"I opened https://{LIVE}/solo-a in a private browser window and saw version A of solo there, the same as its preview."
        self.assertEqual((told["state"], told["details"].get("plan")), ("refused", says), told)
        self.assertIsNone(self.store.get(self.company, "skill06_publish", f"{page}:r1"), "the first yes alone never makes it live")
        approval_id = self.yes(run_id, "publish", "page.publish", page, "ask-seen", plan=told["details"]["plan"])
        live = act(approval_id)
        self.assertEqual(live["state"], "done", live)
        kept = self.store.get(self.company, "skill06_publish", f"{page}:r1")["body"]
        self.assertEqual((kept["published"], kept["approval_id"], kept["read_back_at"]), (True, approval_id, None))
        self.assertTrue(kept["seen_by_owner_at"])

    def test_the_same_where_the_agency_gives_preview_links_at_its_own_address(self):
        self.state["preview_host"] = AGENCY_LINKS
        self.test_two_versions_go_in_and_skill_6s_publish_gate_reads_the_owners_yes()
        self.assertEqual(self.links_asked, [f"https://{AGENCY_LINKS}/preview/page-1"], "asked once, then kept on the account")
        self.assertEqual(self.store.find(self.company, "binding")[0]["preview_host"], AGENCY_LINKS)

    def test_a_preview_link_convert_and_flow_does_not_serve_stays_shut_and_the_job_says_so(self):
        self.state["preview_host"], self.aliases = AGENCY_LINKS, {}
        answer = self.install(self.start(), "A", wanted="failed")
        self.assertEqual(answer["message"], self.job_said)
        self.assertRegex(answer["message"], "^Block solo-b01 failed: The page is saved (as a draft in Convert & Flow|in Convert & Flow, not published,) but was not checked, "
                         f"because its Preview link points to {re.escape(AGENCY_LINKS)}, which could not be confirmed as Convert & Flow's own\\.$")
        self.assertEqual(answer["details"]["page_id"], "page-1")
        self.assertNotIn("preview_host", self.store.find(self.company, "binding")[0])
        self.assertFalse([host for _, host, _ in self.asked if host == AGENCY_LINKS])

    def the_owners_click(self, run_id, approval_id, page, page_id):
        """The agent sends page.publish again with the same yes: too early, then with the page live, then once more."""
        inputs = {"page_key": "solo", "version": "A", "revision": 1, "page_id": page_id}

        def agent_sends(turn):
            before = len(self.heavy_jobs())
            join.StandInModel.script[:] = [("page__publish", inputs), "Sent."]
            self.turn(turn, "I published it.")
            return len(self.heavy_jobs()) - before

        def the_job_answers():
            job_id, login, done = self.carry_out(run_id)
            self.finish(job_id, login)
            return self.answered("page.publish", done)

        self.assertEqual(agent_sends("turn-early"), 1)
        early = the_job_answers()
        self.assertEqual((early["state"], early["failure_code"]), ("refused", "unavailable"), early)
        self.assertIn(("GET", LIVE, "/solo-a"), self.asked)

        self.clicked.add(page_id)
        self.assertEqual(agent_sends("turn-live"), 1)
        live = the_job_answers()
        self.assertEqual((live["state"], live["details"]["address"]), ("done", f"https://{LIVE}/solo-a"), live)
        self.assertEqual(self.store.get(self.company, "skill06_publish", f"{page}:r1")["body"]["approval_id"], approval_id)

        self.assertEqual(agent_sends("turn-used"), 0)
        used = self.ask({**self.engine_command(run_id, "page.publish", inputs, page, "publish-used"), "approval_refs": [approval_id]})
        self.assertEqual((used["state"], used["failure_code"]), ("refused", "not_authorized"), used)

    def skill_6s_gate(self, run_id, approval_id, a, b):
        """Skill 6's own gate, on this same yes and a real read-back, with one thing changed at a time."""
        code = r'''
import json, os, sys, tempfile
from pathlib import Path
from engine.api.command import engine_imports, make_dispatcher
from engine.host.compose import EngineHost
asked = json.load(sys.stdin)
engine_imports()
host = EngineHost(company_id=asked["company"], pack_root=os.environ["UFA_PACK_ROOT"], workspace=tempfile.mkdtemp(), sandbox=True)
made = make_dispatcher(company_id=asked["company"], host=host)
from ufa.adapters.skill06.bridge import Skill6Bridge
from ufa.core.contracts.interfaces import NotAuthorized
bridge, run = Skill6Bridge(host), asked["run"]
proof = Path(host.run_folder(asked["company"], run)) / "proof"
read = bridge.readback(asked["company"], run, asked["preview"], ["Start today"], proof, "solo-A-r1", asked["page"])
def store(page, **change):
    gate = made.engine.approvals.copy_for_publish_gate(asked["company"], run, asked["approval"], [page])
    for path in Path(gate["store_folder"]).glob("*.json"):
        path.write_text(json.dumps({**json.loads(path.read_text()), **change}))
    return gate
def answer(gate, location="location-a", page=asked["page"], ref=None, evidence=proof):
    try:
        return bridge.require_publish(asked["company"], run, ref or gate["approval_ref"], location, page, evidence, gate["store_folder"])["approved"]
    except Exception as why:
        return str(why)
out = {"read back": read["ok"], "yes": answer(store(asked["page"]))}
out["another page"] = answer(store(asked["page"]), page=asked["other"])
out["another location"] = answer(store(asked["page"]), location="location-b")
out["no such yes"] = answer(store(asked["page"]), ref="apr_none")
out["expired"] = answer(store(asked["page"], expires_at="2020-01-01T00:00:00Z"))
try:
    made.engine.approvals.copy_for_publish_gate(asked["other company"], run, asked["approval"], [asked["page"]])
    out["another company"] = True
except NotAuthorized as why:
    out["another company"] = str(why)
out["no proof"] = answer(store(asked["page"]), evidence=proof / "none")
print(json.dumps(out))
'''
        job = {**self.job_env, "UFA_WORKER_DB_URL": join.DSN}
        done = subprocess.run([sys.executable, "-c", code], env=job, capture_output=True, text=True, timeout=300, cwd=self.box, input=json.dumps({
            "company": self.company, "run": run_id, "approval": approval_id, "page": a["page_id"], "other": b["page_id"],
            "other company": str(uuid.uuid4()), "preview": a["preview_address"]}))
        self.assertEqual(done.returncode, 0, done.stderr)
        said = json.loads(done.stdout.splitlines()[-1])
        print("\nSkill 6's gate:", json.dumps(said, indent=1), file=sys.stderr)
        self.assertEqual((said.pop("read back"), said.pop("yes")), (True, True), said)
        for why, words in said.items():
            self.assertNotEqual(words, True, why)

    def test_skill_44s_write_gate_asks_the_app_and_takes_only_the_right_yes(self):
        run_id = self.start()
        target = f"{run_id}:audience"
        approval_id = self.yes(run_id, "automation_write", "records.write", target, "ask-tag", more_kind="contact_record")
        write = {**self.engine_command(run_id, "records.write", {"what": "contact_tag", "values": {"contact_id": "contact-1", "tags": ["planning"]}},
                                       target, "tag-1", kind="contact_record"), "approval_refs": [approval_id]}
        asked = self.ask(write)
        self.assertEqual(asked["state"], "running", asked)
        job_id, login, done = self.carry_out(run_id)
        kept = self.answered("records.write", done)
        self.assertEqual((kept["state"], self.tags), ("done", ["planning"]), (kept, done.stderr))
        self.assertIn(("GET", STUDIO, f"/api/launch-approvals/{approval_id}"), self.asked)

        # The same real command again, inside the still running job, with one thing changed at a time.
        self.sql("DELETE FROM ufa.commands WHERE client_id = %s AND command_text::jsonb ->> 'action' = 'records.write'", self.company)
        plan = self.sql("SELECT request, location_id FROM public.approvals WHERE approval_id = %s", approval_id)[0]
        from ufa.adapters.approvals.adapter import plan_sha256
        right = {"CAF_APPROVAL_ID": approval_id, "CAF_WRITE_ACTION": "records.write", "CAF_OBJECT_KEY": target, "CAF_DRAFT_ONLY": "true",
                 "CAF_PLAN_SHA256": plan_sha256(self.company, plan[1], run_id, plan[0]), "CAF_DATA_DIR": str(self.box / "caf")}

        def write_with(**change):
            before = len(self.tags)
            env = {name: value for name, value in {**self.job_env, **right, **change}.items() if value is not None}
            ran = subprocess.run(["bash", str(self.image / "pack/44-convert-and-flow-operator/tools/engine/caf"), "--json", "contacts", "add-tag", "contact-1",
                                  "again"], env=env, capture_output=True, text=True, timeout=120, cwd=self.box)
            return len(self.tags) > before, (ran.stdout + ran.stderr).strip()[-300:]

        self.assertTrue(write_with()[0], "the right yes writes")
        other = self.sql("INSERT INTO public.companies (company_id, company_name) VALUES (gen_random_uuid(), 'Other') RETURNING company_id::text")[0][0]
        said = {}
        for why, change in {
            "no yes": {"CAF_APPROVAL_ID": None}, "a yes that is not there": {"CAF_APPROVAL_ID": "apr_none"},
            "another object": {"CAF_OBJECT_KEY": f"{run_id}:other"}, "another action": {"CAF_WRITE_ACTION": "follow_up.draft"},
            "another plan or revision": {"CAF_PLAN_SHA256": "0" * 64}, "another company's pass": {"MC_API_TOKEN": self.pass_of(job_id, company=other)},
            "a pass that is over": {"MC_API_TOKEN": self.pass_of(job_id, seconds=-1)}, "no pass": {"MC_API_TOKEN": None},
        }.items():
            wrote, said[why] = write_with(**change)
            self.assertFalse(wrote, why)
        kept_request = plan[0]
        for why, change, back in (
            ("an expired yes", "UPDATE public.approvals SET request = jsonb_set(request, '{expires_at}', '\"2020-01-01T00:00:00Z\"') WHERE approval_id = %s", True),
            ("a yes taken back", "UPDATE public.approvals SET status = 'revoked' WHERE approval_id = %s", True),
        ):
            self.sql(change, approval_id)
            if why == "an expired yes":  # the plan the owner saw is the same; only its time is over
                request = self.sql("SELECT request FROM public.approvals WHERE approval_id = %s", approval_id)[0][0]
                wrote, said[why] = write_with(CAF_PLAN_SHA256=plan_sha256(self.company, plan[1], run_id, request))
            else:
                wrote, said[why] = write_with()
            self.assertFalse(wrote, why)
            self.sql("UPDATE public.approvals SET status = 'approved', request = %s::jsonb WHERE approval_id = %s", json.dumps(kept_request), approval_id)
        self.assertTrue(write_with()[0], "still the right yes")
        self.sql("INSERT INTO ufa.commands (client_id, request_key, seq, run_id, digest, command_text, result_state, result_text) VALUES (%s, 'used', 900, %s, 'x', %s, "
                 "'done', '{}')", self.company, run_id, json.dumps({"action": "records.write", "approval_refs": [approval_id]}))
        wrote, said["a used yes"] = write_with()
        self.assertFalse(wrote, "a used yes")
        self.finish(job_id, login)
        self.sql("DELETE FROM ufa.commands WHERE client_id = %s AND request_key = 'used'", self.company)
        wrote, said["the job is over"] = write_with()
        self.assertFalse(wrote, "the job is over")
        print("\nSkill 44's gate:", json.dumps(said, indent=1), file=sys.stderr)

    def test_which_skills_the_image_holds(self):
        found = {}
        for folder in sorted((self.image / "pack").iterdir()):
            version = folder / "skill-version.txt"
            if version.is_file():
                found[folder.name] = version.read_text().split()[0]
        print("\nSkills in the pack:", json.dumps(found, indent=1), file=sys.stderr)
        self.assertLessEqual({"06", "44", "71", "86"}, {re.match(r"\d+", name)[0] for name in found})


if __name__ == "__main__":
    unittest.main()
