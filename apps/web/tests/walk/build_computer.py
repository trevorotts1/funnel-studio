"""Vercel's sandbox service, played on this machine, and the outside world a page job meets in it.

The app's own Vercel client asks here for a computer (VERCEL_SANDBOX_API_URL). What it gets is a folder filled as
engine/image/build.sh and the Dockerfile fill the image, and its command runs there as a program of this machine. The
firewall is kept: a name that is not on the job's list is not found, and the model's key is put on by the firewall only.

Outside the product, and so played: Convert & Flow's pages (engine/tests/REALPUBLISH), the pictures of its media library,
and what the model writes and sees for a page job (page_author.py). Settings: WALK_PORT, WALK_OUTSIDE_PORT, WALK_DIR (with
cert.pem and key.pem), WALK_NAMES (each name of the walk and the port it is on), WALK_IMAGE_PACK (the unpacked pack),
WALK_LOCATION, WALK_VERCEL_TOKEN, WALK_CLOCK (the seconds its clock is ahead) and WALK_ANSWER_SECONDS (how long the model
takes for each piece it writes or reviews, on that clock), and as for engine/tests/REALPUBLISH: UFA_AGENT_BROWSER, UFA_HEADLESS_SHELL.
"""
import io
import json
import os
import re
import shutil
import signal
import ssl
import subprocess
import sys
import tarfile
import threading
import time
import urllib.error
import urllib.request
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace

REPO = Path(__file__).resolve().parents[4]
sys.path[:0] = [str(REPO), str(REPO / "engine/tests/REALPUBLISH")]
import page_author  # noqa: E402
import test_real_publish as real  # noqa: E402

DIR, NAMES = Path(os.environ["WALK_DIR"]), json.loads(os.environ["WALK_NAMES"])
OUTSIDE = int(os.environ["WALK_OUTSIDE_PORT"])
SHELL, AGENT_BROWSER = os.environ["UFA_HEADLESS_SHELL"], os.environ["UFA_AGENT_BROWSER"]
PICTURES, HOME = "storage.googleapis.com", "/vercel/sandbox"
real.PREVIEW = "link.convertandflow.com"  # where Convert & Flow's own Preview link led in the cloud proof of December 22, 2026
real.Played.test = SimpleNamespace(asked=[], tags=[], state={
    "location_id": os.environ["WALK_LOCATION"], "location_name": "Walk Bakery", "preview_host": real.PREVIEW, "funnels": {}, "pages": {}})
IMAGE, COMPUTERS, FIREWALL, WROTE, THINKING = DIR / "image", {}, {}, [], set()


def clock():
    return time.time() + float(Path(os.environ["WALK_CLOCK"]).read_text())


class Outside(real.Played):
    """Every address a page job may reach, by its name."""

    def answer(self, body):
        host, path = self.headers["Host"].split(":")[0], self.path.split("?")[0]
        if host == PICTURES:
            return self.say(*page_author.picture(path))
        if host not in NAMES:
            return super().answer(body)
        headers = {name: value for name, value in self.headers.items() if name.lower() not in ("host", "connection", "content-length")}
        headers.update(FIREWALL.get(host, {}))
        request = urllib.request.Request(f"https://{host}:{NAMES[host]}{self.path}", body, headers, method=self.command)
        messages = json.loads(body)["messages"] if body and path.endswith("/chat/completions") else None
        words = page_author.answer(messages, IMAGE / "pack") if messages else None
        if words is not None:
            keyed = headers.get("authorization")
            if str(messages[0]["content"]).startswith(("You are the page worker for Skill 71.", "You are the independent reviewer for Skill 71.")):
                WROTE.append(re.findall(r"^- (\S+)$", str(messages[-1]["content"]).rpartition("## Expected outputs")[2], re.M)
                             if "page worker" in messages[0]["content"] else ["review"])
                ready = clock() + float(os.environ["WALK_ANSWER_SECONDS"])
                THINKING.add(self)
                while clock() < ready:
                    time.sleep(0.2)
                THINKING.discard(self)
            return self.say(page_author.completion(words) if keyed else {}, status=200 if keyed else 401)
        try:
            with urllib.request.urlopen(request, timeout=60) as told:
                return self.say(told.read(), told.headers.get("Content-Type") or "application/json", told.status)
        except urllib.error.HTTPError as refused:
            return self.say(refused.read(), status=refused.code)


def new_computer(asked):
    """One sandbox: its own home, and names that lead outside only when the job's list holds them."""
    box = DIR / f"c{len(COMPUTERS)}"
    allowed, port = asked["networkPolicy"]["allow"], OUTSIDE
    for host, rules in allowed.items():
        FIREWALL[host] = {name: value for rule in rules for change in rule["transform"] for name, value in change["headers"].items()}
    for part in ("home", "bin", "s", "site"):
        (box / part).mkdir(parents=True)

    def program(path, text):
        path.write_text("#!/bin/sh\n" + text + "\n")
        path.chmod(0o755)

    rules = ", ".join([*(f"MAP {host} 127.0.0.1:{port}" for host in allowed), "MAP * ~NOTFOUND", "EXCLUDE localhost", "EXCLUDE 127.0.0.1"])
    # Playwright's own requests come from its Node program, which asks neither the browser nor Python for a name.
    (box / "names.js").write_text(f"""const net = require('net'), tls = require('tls');
const allowed = {json.dumps([host.replace("*", "") for host in allowed])};
for (const from of [net, tls]) {{
  const real = from.connect;
  from.connect = (options, ...more) => {{
    if (!options || !options.host || ['127.0.0.1', 'localhost', '::1'].includes(options.host)) return real(options, ...more);
    if (!allowed.some((name) => options.host.endsWith(name))) throw new Error('the sandbox may not reach ' + options.host);
    return real({{ ...options, host: '127.0.0.1', port: {port}, servername: options.servername || options.host }}, ...more);
  }};
}}""")
    program(box / "shell", f'exec "{SHELL}" --no-sandbox --ignore-certificate-errors --host-resolver-rules="{rules}" "$@"')
    program(box / "bin/python3", f'exec "{sys.executable}" "$@"')
    program(box / "bin/agent-browser", f'export AGENT_BROWSER_EXECUTABLE_PATH="{box}/shell" AGENT_BROWSER_ARGS=--no-sandbox '
                                       f'AGENT_BROWSER_SOCKET_DIR="{box}/s"\nexec "{AGENT_BROWSER}" "$@"')
    from playwright._impl._driver import compute_driver_executable
    listed = json.loads((Path(compute_driver_executable()[1]).parent / "browsers.json").read_text())["browsers"]
    revision = next(one["revision"] for one in listed if one["name"] == "chromium-headless-shell")
    browser = box / f"browsers/chromium_headless_shell-{revision}" / Path(SHELL).parent.name / Path(SHELL).name
    browser.parent.mkdir(parents=True)
    browser.symlink_to(box / "shell")
    (box / "site/sitecustomize.py").write_text(f"""import os, socket
from fnmatch import fnmatch
os.environ.update(SSL_CERT_FILE={str(DIR / 'cert.pem')!r}, REQUESTS_CA_BUNDLE={str(DIR / 'cert.pem')!r},
                  PLAYWRIGHT_BROWSERS_PATH={str(box / 'browsers')!r}, TMPDIR={str(box)!r},
                  NODE_EXTRA_CA_CERTS={str(DIR / 'cert.pem')!r}, NODE_OPTIONS={'--require ' + json.dumps(str(box / 'names.js'))!r})
real = socket.getaddrinfo
def getaddrinfo(host, port, *a, **k):
    if host in ("127.0.0.1", "localhost", "::1", None):
        return real(host, port, *a, **k)
    if not any(fnmatch(host, allowed) for allowed in {list(allowed)!r}):
        raise socket.gaierror(socket.EAI_NONAME, "the sandbox may not reach " + str(host))
    return real("127.0.0.1", {port}, *a, **k)
socket.getaddrinfo = getaddrinfo
""")
    env = {**asked["env"], "PATH": os.pathsep.join([str(box / "bin"), os.environ["PATH"]]), "HOME": str(box / "home"), "TMPDIR": str(box),
           "PYTHONPATH": os.pathsep.join(map(str, (box / "site", IMAGE, IMAGE / "pack/86-ultimate-funnel-ai"))),
           "UFA_PACK_ROOT": str(IMAGE / "pack"), "PYTHONDONTWRITEBYTECODE": "1", "PYTHONUNBUFFERED": "1"}
    made = SimpleNamespace(id=f"sbx_{uuid.uuid4().hex}", name=asked["name"], home=box / "home", env=env, running=None, state="running",
                           ends=clock() + asked["timeout"] / 1000)
    COMPUTERS[made.id] = made
    threading.Thread(target=watch, args=(made,), daemon=True).start()
    return made


def stop(made):
    made.state = "stopped"
    if made.running and made.running.poll() is None:
        os.killpg(made.running.pid, signal.SIGKILL)


def watch(made):
    """The computer's own time limit, whoever looks in on it."""
    while made.state == "running" and clock() < made.ends:
        time.sleep(0.5)
    stop(made)


def command_of(made):
    return {**made.command, "exitCode": made.running.poll()}


def output(made):
    return {stream: (made.home.parent / stream).read_text() for stream in ("stdout", "stderr")}


def ended(made):
    made.running.wait()
    print(json.dumps({"job": made.env.get("UFA_JOB_ID"), "exit": made.running.returncode, **output(made)}), flush=True)


def session(made):
    now = int(time.time() * 1000)
    return {"id": made.id, "memory": 2048, "vcpus": 1, "region": "walk", "timeout": 1, "status": made.state, "requestedAt": now, "createdAt": now,
            "updatedAt": now, "cwd": HOME}


def found(made):
    now = int(time.time() * 1000)
    return {"session": session(made), "routes": [], "sandbox": {
        "name": made.name, "persistent": False, "createdAt": now, "updatedAt": now, "currentSessionId": made.id, "status": made.state}}


class Vercel(BaseHTTPRequestHandler):
    """What lib/sandbox.ts asks of the sandbox service."""

    def log_message(self, *args):
        return

    def say(self, body, kind="application/json", status=200):
        data = body if isinstance(body, bytes) else json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        path = self.path.split("?")[0]
        if path == "/walk/wrote":  # for the walk itself: the files of each writing request, whether the model is at one now, and the state of each computer
            return self.say({"wrote": WROTE, "thinking": bool(THINKING), "computers": [made.state for made in COMPUTERS.values()]})
        if path.startswith("/v2/"):
            return self.look(path)
        # For the walk itself: what the Convert & Flow stand-in holds.
        self.say([{"id": page["id"], "name": page["name"], "html": "".join(block["html"] for block in page["blocks"])}
                  for page in real.Played.test.state["pages"].values()])

    def look(self, path):
        if self.headers.get("Authorization") != f"Bearer {os.environ['WALK_VERCEL_TOKEN']}":
            return self.say({}, status=403)
        parts = path.split("/")[3:]
        made = COMPUTERS.get(parts[1]) if parts[0] == "sessions" else next((one for one in COMPUTERS.values() if one.name == parts[0]), None)
        if not made or (len(parts) > 3 and (not made.running or parts[3] != made.command["id"])):
            return self.say({}, status=404)
        if len(parts) == 1:
            return self.say(found(made))
        if parts[-1] == "logs":
            lines = [{"stream": stream, "data": text} for stream, text in output(made).items() if text]
            return self.say("".join(json.dumps(line) + "\n" for line in lines).encode(), "application/x-ndjson")
        self.say({"command": command_of(made)})

    def do_POST(self):
        body, path = self.rfile.read(int(self.headers.get("Content-Length") or 0)), self.path.split("?")[0]
        if self.headers.get("Authorization") != f"Bearer {os.environ['WALK_VERCEL_TOKEN']}":
            return self.say({}, status=403)
        if path == "/v3/sandboxes":
            return self.say(found(new_computer(json.loads(body))))
        _, made_id, what = re.fullmatch(r"(/v2/sandboxes/sessions/)([^/]+)/(.+)", path).groups()
        made = COMPUTERS[made_id]
        here = lambda text: text.replace(HOME, str(made.home))  # noqa: E731  the image's one fixed folder, for each computer its own
        if what == "fs/mkdir":
            Path(here(json.loads(body)["path"])).mkdir(parents=True, exist_ok=True)
            return self.say({})
        if what == "fs/write":
            with tarfile.open(fileobj=io.BytesIO(body)) as sent:
                for one in sent:
                    Path(here("/" + one.name)).write_text(here(sent.extractfile(one).read().decode()))
            return self.say({})
        if what == "fs/read":
            kept = Path(here(json.loads(body)["path"]))
            return self.say(kept.read_bytes(), "application/octet-stream") if kept.is_file() else self.say({}, status=404)
        if what == "stop":
            stop(made)
            return self.say({"session": session(made)})
        asked = json.loads(body)
        if asked.get("wait"):
            return self.say({}, status=400)  # no keeper call holds a command
        made.command = {"id": f"cmd_{uuid.uuid4().hex}", "name": asked["command"], "args": asked["args"], "cwd": HOME, "sessionId": made.id,
                        "exitCode": None, "startedAt": int(time.time() * 1000)}
        with open(made.home.parent / "stdout", "w") as out, open(made.home.parent / "stderr", "w") as err:
            made.running = subprocess.Popen([asked["command"], *map(here, asked["args"])], cwd=made.home, env=made.env, stdout=out, stderr=err,
                                            start_new_session=True)
        threading.Thread(target=ended, args=(made,), daemon=True).start()
        self.say({"command": made.command})


def main():
    for part in ("api", "host"):
        shutil.copytree(REPO / "engine" / part, IMAGE / "engine" / part, ignore=shutil.ignore_patterns("__pycache__"))
    shutil.copy(REPO / "engine/fetch_pack.py", IMAGE / "engine")
    (IMAGE / "pack").symlink_to(os.environ["WALK_IMAGE_PACK"], target_is_directory=True)
    outside = ThreadingHTTPServer(("127.0.0.1", OUTSIDE), Outside)
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.load_cert_chain(DIR / "cert.pem", DIR / "key.pem")
    outside.socket = tls.wrap_socket(outside.socket, server_side=True, do_handshake_on_connect=False)
    outside.handle_error = lambda *_: None  # a browser that closes early is no news
    threading.Thread(target=outside.serve_forever, daemon=True).start()
    ThreadingHTTPServer(("127.0.0.1", int(os.environ["WALK_PORT"])), Vercel).serve_forever()


if __name__ == "__main__":
    main()
