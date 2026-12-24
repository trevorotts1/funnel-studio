"""Vercel's sandbox service, played on this machine, and the outside world a page job meets in it.

The app's own Vercel client asks here for a computer (VERCEL_SANDBOX_API_URL). What it gets is a folder filled as
engine/image/build.sh and the Dockerfile fill the image, and its command runs there as a program of this machine. The
firewall is kept: a name that is not on the job's list is not found, and the model's key is put on by the firewall only.

Outside the product, and so played: Convert & Flow's pages (engine/tests/REALPUBLISH), the pictures of its media library,
and the eyes of the model. Settings: WALK_PORT, WALK_OUTSIDE_PORT, WALK_DIR (with cert.pem and key.pem), WALK_NAMES (each
name of the walk and the port it is on), WALK_IMAGE_PACK (the unpacked pack), WALK_LOCATION, WALK_VERCEL_TOKEN,
WALK_ONBOARDING (the onboarding source), and as for engine/tests/REALPUBLISH: UFA_AGENT_BROWSER, UFA_HEADLESS_SHELL.

    python build_computer.py              serves both
    python build_computer.py lay <folder> writes what Skill 71's earlier stages leave in a run, with the pictures served here
"""
import base64
import hashlib
import importlib.util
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
from functools import cache
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace

from PIL import Image, ImageDraw

REPO = Path(__file__).resolve().parents[4]
sys.path[:0] = [str(REPO), str(REPO / "engine/tests/REALPUBLISH")]
import test_real_publish as real  # noqa: E402
from engine.host.models import sight  # noqa: E402

DIR, NAMES = Path(os.environ["WALK_DIR"]), json.loads(os.environ["WALK_NAMES"])
OUTSIDE = int(os.environ["WALK_OUTSIDE_PORT"])
SHELL, AGENT_BROWSER = os.environ["UFA_HEADLESS_SHELL"], os.environ["UFA_AGENT_BROWSER"]
PICTURES, HOME = "storage.googleapis.com", "/vercel/sandbox"
real.PREVIEW = "link.convertandflow.com"  # where Convert & Flow's own Preview link led in the cloud proof of December 22, 2026
real.Played.test = SimpleNamespace(asked=[], tags=[], state={
    "location_id": os.environ["WALK_LOCATION"], "location_name": "Walk Bakery", "preview_host": real.PREVIEW, "funnels": {}, "pages": {}})
IMAGE, COMPUTERS, FIREWALL = DIR / "image", {}, {}


@cache
def picture(name):
    """A picture of the page, in the size its map names."""
    size = (240, 64) if "logo" in name else (780, 900) if "mobile" in name else (1600, 900)
    kept, drawn = io.BytesIO(), Image.new("RGB", size, "#b08d57")
    ImageDraw.Draw(drawn).ellipse([size[0] // 4, size[1] // 8, size[0] * 3 // 4, size[1] * 7 // 8], fill="#f2e8cf")
    kind = name.rpartition(".")[2]
    drawn.save(kept, kind)
    return kept.getvalue(), f"image/{kind}"


def letters_of(shown):
    """The word of either sight test, read from the picture itself."""
    grey = Image.open(io.BytesIO(shown)).convert("L")
    dark = lambda x, y: "1" if grey.getpixel((x, y)) < 128 else "0"  # noqa: E731
    if grey.height == 48 + 5 * 16:  # the app's own (engine/host/models/sight.py): 3 by 5 blocks of 16 pixels
        glyphs = {tuple(rows): letter for letter, rows in sight._GLYPHS.items() if letter in sight.CODE_ALPHABET}
        return "".join(glyphs[tuple("".join(dark(24 + (4 * n + x) * 16 + 8, 24 + y * 16 + 8) for x in range(3)) for y in range(5))]
                       for n in range((grey.width - 48 + 16) // 64))
    # Skill 71's: 5 by 7 squares of 18 pixels
    glyphs = json.loads(next((IMAGE / "pack").glob("71-*/assets/visual-standards/sight-test/letters.json")).read_text())
    rows = [["".join(dark((2 + 6 * n + x) * 18 + 9, (2 + y) * 18 + 9) for x in range(5)) for y in range(7)] for n in range(6)]
    return "".join(next(letter for letter, shape in glyphs.items() if shape == row) for row in rows)


def seen(content):
    """What the model says to pictures: a sight test is read, a page gets a good score for each line it is asked."""
    shown = [part["image_url"]["url"].split(",", 1)[1] for part in content if part["type"] == "image_url"]
    if len(shown) == 1:
        return letters_of(base64.b64decode(shown[0]))
    asked = json.loads(content[0]["text"].split("\n\n", 1)[1])
    note = "In section 1 the heading and the button line up and every word is easy to read."
    return json.dumps({"scores": {line: {"score": 9, "note": note} for line in asked["lines_to_score"]}, "automatic_failures": []})


class Outside(real.Played):
    """Every address a page job may reach, by its name."""

    def answer(self, body):
        host, path = self.headers["Host"].split(":")[0], self.path.split("?")[0]
        if host == PICTURES:
            return self.say(*picture(path))
        if host not in NAMES:
            return super().answer(body)
        headers = {name: value for name, value in self.headers.items() if name.lower() not in ("host", "connection", "content-length")}
        headers.update(FIREWALL.get(host, {}))
        request = urllib.request.Request(f"https://{host}:{NAMES[host]}{self.path}", body, headers, method=self.command)
        content = json.loads(body)["messages"][-1]["content"] if body and path.endswith("/chat/completions") else None
        if isinstance(content, list) and any(part["type"] == "image_url" for part in content):
            message = {"role": "assistant", "content": seen(content)}
            return self.say({"choices": [{"index": 0, "message": message, "finish_reason": "stop"}]} if headers.get("authorization") else {},
                            status=200 if headers.get("authorization") else 401)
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
    made = SimpleNamespace(id=f"sbx_{uuid.uuid4().hex}", name=asked["name"], home=box / "home", env=env, running=None, state="running")
    COMPUTERS[made.id] = made
    return made


def session(made):
    now = int(time.time() * 1000)
    return {"id": made.id, "memory": 2048, "vcpus": 1, "region": "walk", "timeout": 1, "status": made.state, "requestedAt": now, "createdAt": now,
            "updatedAt": now, "cwd": HOME}


class Vercel(BaseHTTPRequestHandler):
    """The five things lib/sandbox.ts asks of the sandbox service."""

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
        """For the walk itself: what the Convert & Flow stand-in holds."""
        self.say([{"id": page["id"], "name": page["name"], "html": "".join(block["html"] for block in page["blocks"])}
                  for page in real.Played.test.state["pages"].values()])

    def do_POST(self):
        body, path = self.rfile.read(int(self.headers.get("Content-Length") or 0)), self.path.split("?")[0]
        if self.headers.get("Authorization") != f"Bearer {os.environ['WALK_VERCEL_TOKEN']}":
            return self.say({}, status=403)
        if path == "/v3/sandboxes":
            made, now = new_computer(json.loads(body)), int(time.time() * 1000)
            return self.say({"session": session(made), "routes": [], "sandbox": {
                "name": made.name, "persistent": False, "createdAt": now, "updatedAt": now, "currentSessionId": made.id, "status": "running"}})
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
            made.state = "stopped"
            if made.running and made.running.poll() is None:
                os.killpg(made.running.pid, signal.SIGKILL)
            return self.say({"session": session(made)})
        asked = json.loads(body)
        command = {"id": f"cmd_{uuid.uuid4().hex}", "name": asked["command"], "args": asked["args"], "cwd": HOME, "sessionId": made.id,
                   "exitCode": None, "startedAt": int(time.time() * 1000)}
        made.running = subprocess.Popen([asked["command"], *map(here, asked["args"])], cwd=made.home, env=made.env, stdout=subprocess.PIPE,
                                        stderr=subprocess.PIPE, text=True, start_new_session=True)
        self.send_response(200)
        self.send_header("Content-Type", "application/x-ndjson")
        self.end_headers()
        line = lambda said: (self.wfile.write(json.dumps(said).encode() + b"\n"), self.wfile.flush())  # noqa: E731
        line({"command": command})
        said = dict(zip(("stdout", "stderr"), made.running.communicate()))
        print(json.dumps({"job": made.env.get("UFA_JOB_ID"), "exit": made.running.returncode, **said}), flush=True)
        for stream, text in said.items():
            if text:
                line({"stream": stream, "data": text})
        line({"command": {**command, "exitCode": made.running.returncode}})


def lay(folder):
    """The client's answers and Skill 71's earlier stages, from Skill 71's own test fixture."""
    path = Path(os.environ["WALK_ONBOARDING"]) / "shared-utils/signature_launch/design/version_b/tests/support.py"
    spec = importlib.util.spec_from_file_location("walk_design_fixture", path)
    support = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(support)
    fixture = support.Fixture(folder)
    fixture.write("intake.json", {**fixture.intake, "brand_owner": "Fixture Own Your Week"})
    photo = folder / fixture.brand["founder_photos"]
    photo.parent.mkdir(parents=True, exist_ok=True)
    photo.write_bytes(picture("founder.png")[0])
    held = json.loads((folder / "image-map-upload/image-map.json").read_text())
    digest = lambda address: hashlib.sha256(picture(address)[0]).hexdigest()  # noqa: E731
    for one in held["images"] + held["brand_assets"]:
        one["sha256"] = digest(one["ghl_media_url"])
        one.pop("desktop_slot_px", None)  # the fixture's sizes are not this layout's
        for copy in one.get("derivatives", []):
            copy.update(sha256=digest(copy["ghl_media_url"]), made_from=one["sha256"])
    fixture.write("image-map-upload/image-map.json", held)
    words = "Save your place for the steady week."  # version B's one new line, approved by the owner
    fixture.write("page/solo/version-b-changes.json", {"form_headline": words})
    fixture.write("page/solo/version-b-approved-copy.md", words + "\n")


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
    lay(Path(sys.argv[2])) if sys.argv[1:2] == ["lay"] else main()
