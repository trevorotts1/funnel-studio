"""ENGINEFN: POST /api/engine as it is deployed, prepared by scripts/prepare-engine.mjs from the pinned pack.

The signed-in rows need nothing.  The engine rows need the throwaway PostgreSQL of engine-pin.yml
(UFA_CLOUD_TEST_DSN, UFA_CLOUD_TEST_ADMIN_DSN) and the pinned pack (UFA_PACK_ARCHIVE).  The model is a stand-in on this machine and the company files are in memory.
"""
from __future__ import annotations

import contextlib
import importlib.util
import io
import itertools
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
import uuid
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock

REPO = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(REPO / "engine/tests/F95"))
import job_login  # noqa: E402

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

    def test_the_cloud_engine_writes_the_campaigns_that_moved_in(self):
        sys.path.insert(0, str(REPO))
        self.addCleanup(sys.path.remove, str(REPO))
        from engine.host.compose import EngineHost
        self.assertEqual("app", EngineHost.move_side, "the engine takes the box's side when its host names none")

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
        from engine.host.runner.files import FileNotThere
        if (company_id, run_id, path) not in self.kept:
            raise FileNotThere("no such file")
        return self.kept[company_id, run_id, path]


def pinned_pack(test):
    root = Path(tempfile.mkdtemp(prefix="ufa-question-"))
    test.addCleanup(shutil.rmtree, root, True)
    with tarfile.open(ARCHIVE) as pack:
        pack.extractall(root, filter="data")
    # Other tests load their own copy of the pack: theirs is set aside here and put back afterwards.
    test.enterContext(mock.patch.dict(sys.modules))
    for name in [name for name in sys.modules if name.split(".")[0] == "ufa"]:
        del sys.modules[name]
    test.enterContext(mock.patch.object(sys, "path", [str(REPO), str(root / "86-ultimate-funnel-ai"), *sys.path]))
    return root


class Site(BaseHTTPRequestHandler):
    """The stand-in web: `pages` answers (host, path) with (status, headers, body), and `asked` keeps every request."""
    pages, asked = {}, []

    def log_message(self, *args):
        return

    def do_GET(self):
        self.asked.append((self.headers["Host"], self.path, dict(self.headers)))
        status, headers, body = self.pages.get((self.headers["Host"], self.path), (404, {}, b""))
        self.send_response(status)
        for name, value in headers.items():
            self.send_header(name, value)
        self.end_headers()
        try:
            for part in [body] if isinstance(body, bytes) else body():
                self.wfile.write(part)
                self.wfile.flush()
        except OSError:
            return  # the reader hung up, as it may


def stand_in_web(test, names):
    """Host names resolve to what `names` says (a list of lists: one answer per lookup, the last one stays), and a
    connection to any address but this machine's own reaches `Site`. Returns the addresses connected to and the names proven."""
    server, _ = serve(Site)
    test.addCleanup(server.server_close)
    test.addCleanup(server.shutdown)
    Site.pages, Site.asked = {}, []
    lookup, connect, connected, proven = socket.getaddrinfo, socket.create_connection, [], []

    def getaddrinfo(host, *given, **more):
        if host not in names:
            return lookup(host, *given, **more)
        answers = names[host]
        found = answers.pop(0) if len(answers) > 1 else answers[0]
        return [(socket.AF_INET6 if ":" in ip else socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, 443)) for ip in found]

    def create_connection(address, *given, **more):
        if address[1] != 443:
            return connect(address, *given, **more)
        connected.append(address[0])
        return connect(server.server_address, *given, **more)

    context = mock.Mock(**{"wrap_socket.side_effect": lambda plain, server_hostname: proven.append(server_hostname) or plain})
    for patched in (mock.patch.object(socket, "getaddrinfo", getaddrinfo), mock.patch.object(socket, "create_connection", create_connection),
                    mock.patch("ssl.create_default_context", return_value=context)):
        test.enterContext(patched)
    return connected, proven


PUBLIC, OTHER = "93.184.216.34", "2606:2800:220:1:248:1893:25c8:1946"
HTML = {"Content-Type": "text/html; charset=utf-8"}


@unittest.skipUnless(ARCHIVE, "needs the pinned pack")
class WebPages(unittest.TestCase):
    """F100-A7: the pinned pack's own page scan through the composed engine's reader; the web and the owner's words are stand-ins."""

    def setUp(self):
        pinned_pack(self)
        from engine.host import compose
        from ufa.campaign.intake import website
        from ufa.core.contracts.interfaces import Refusal

        self.compose, self.website, self.Refusal = compose, website, Refusal
        self.names = {"www.example.com": [[PUBLIC, OTHER]], "example.com": [[PUBLIC]], "other.example.net": [[PUBLIC]]}
        self.connected, self.proven = stand_in_web(self, self.names)
        Site.pages.update({("www.example.com", "/class"): (200, HTML, PAGE.encode()), ("other.example.net", "/"): (200, HTML, PAGE.encode())})
        self.words = ["Make a page like this one: https://www.example.com/class."]
        self.enterContext(mock.patch.object(compose, "rows", lambda host, sql, params: [(text,) for text in self.words]))
        self.host = compose.EngineHost(company_id="company-1")
        self.host.store_connection = mock.MagicMock()
        self.dispatcher = compose.composed_dispatcher(self.host, lambda: datetime.now(timezone.utc))

    def scan(self, address="https://www.example.com/class"):
        return self.website.scan_page(address, False, self.dispatcher.engine.intake.fetch)

    def assert_refused(self, words, address="https://www.example.com/class"):
        with self.assertRaisesRegex(self.Refusal, words):
            self.scan(address)

    def test_the_page_the_owner_typed_is_read_and_carries_no_cookie_or_key(self):
        Site.pages["www.example.com", "/robots.txt"] = (200, {"Content-Type": "text/plain", "Set-Cookie": "a=b"}, b"User-agent: *\nDisallow: /private\n")
        read = self.scan()
        self.assertEqual((read["refused"], read["section_order"]), (None, ["hero", "story"]))
        self.assertEqual([asked[:2] for asked in Site.asked], [("www.example.com", "/robots.txt"), ("www.example.com", "/class")])
        self.assertEqual({name for asked in Site.asked for name in asked[2]}, {"Host", "User-Agent", "Accept", "Accept-Encoding"})
        self.assertEqual(set(self.proven), {"www.example.com"})
        Site.pages["www.example.com", "/robots.txt"] = (200, {}, b"User-agent: *\nDisallow: /class\n")
        self.assertIn("robots file does not allow", self.scan()["refused"])

    def test_the_agent_is_offered_both_commands_and_never_the_owners_yes(self):
        with mock.patch.object(self.dispatcher.store, "find", return_value=[]):
            offered = {tool["name"] for tool in self.compose.EngineBridge(self.dispatcher, {"company_id": "company-1", "turn_id": "turn-1"}).registry()}
        self.assertLessEqual({"offer.scan_page", "ads.match_page"}, offered)
        self.assertNotIn("approval.act", offered)
        self.assertNotIn("campaign.open_workspace", offered, "asked to build version A the agent opened the app, twice")

    def test_the_agent_is_told_every_name_the_page_writer_reads_an_answer_under(self):
        from ufa.adapters.skill71 import writing
        with mock.patch.object(self.dispatcher.store, "find", return_value=[]):
            tools = self.compose.EngineBridge(self.dispatcher, {"company_id": "company-1", "turn_id": "turn-1"}).registry()
        [told] = [tool["input_schema"]["properties"]["answers"].get("description", "") for tool in tools if tool["name"] == "offer.answer"]
        names = {line.split(":")[0].split(" ")[0] for line in told.splitlines()[1:]}
        asked = writing.QUESTIONS + writing.SALES_QUESTIONS + writing.OPTIONAL_QUESTIONS
        self.assertEqual({name for name, _ in asked} | {"page_pictures"}, names)
        fewest = int(re.search(r"\npage_pictures: .*?(\d+) (?:different ones )?at least", told)[1])
        self.assertLessEqual(fewest, 9, "an owner is asked for no more pictures than the smallest page needs")
        self.assertNotIn("answers", str(self.dispatcher._inputs["offer.answer"]["properties"]["answers"].get("description", "")))  # the engine's own shape is untouched

    def test_an_address_the_owner_did_not_type_whole_is_not_asked(self):
        for address in ("https://other.example.net/", "https://www.example.com/", "https://www.example.com/clas", "https://www.example.com/class?key=1",
                        "https://www.example.com/Class", "https://example.com/class"):
            with self.subTest(address):
                self.words = ["Make a page like this one: https://www.example.com/class."]
                Site.asked.clear()
                self.assert_refused("typed yourself", address)
                self.assertLessEqual({asked[1] for asked in Site.asked}, {"/robots.txt"})
        self.assertNotIn("other.example.net", self.proven)

    def test_the_sandbox_reads_no_page(self):
        self.host.sandbox = True
        self.assert_refused("typed yourself")
        self.assertEqual(self.connected, [])

    def test_only_plain_https_is_asked_even_when_the_owner_typed_it(self):
        for address in ("https://www.example.com:8443/class", "https://name:word@www.example.com/class", "https://[::1]/class"):
            with self.subTest(address):
                self.words = [address]
                self.assert_refused("plain https web address", address)
        self.words = ["http://www.example.com/class"]
        self.assertEqual(self.scan("http://www.example.com/class")["refused"], "Only an https page can be read.")
        self.assertEqual(self.connected, [])

    def test_an_address_inside_a_private_network_is_never_connected_to(self):
        for ip in ("10.0.0.1", "172.16.0.1", "192.168.1.1", "127.0.0.1", "0.0.0.0", "169.254.169.254", "100.100.100.200", "224.0.0.1", "240.0.0.1",
                   "::1", "::", "fe80::1", "fc00::1", "fd00:ec2::254", "ff02::1", "::ffff:169.254.169.254", "::ffff:93.184.216.34", "::7f00:1",
                   "64:ff9b::a9fe:a9fe", "2002:a9fe:a9fe::1", "2001:0:a9fe:a9fe::1", "2001:db8::1"):
            for found in ([ip], [PUBLIC, ip]):  # one private answer among public ones is enough
                with self.subTest(found):
                    self.names["www.example.com"] = [found]
                    self.assert_refused("not on the public internet")
        self.assertEqual(self.connected, [])

    def test_the_connection_goes_to_the_address_that_was_checked(self):
        self.names["www.example.com"] = [[PUBLIC], [OTHER], ["127.0.0.1"]]
        self.assertIsNone(self.scan()["refused"])
        self.assertEqual(self.connected, [PUBLIC, OTHER])  # one lookup for the robots file, one for the page, none in between

    def test_a_redirect_stays_on_the_site_and_every_hop_is_checked(self):
        def sends_to(address):
            Site.pages["example.com", "/"] = (301, {"Location": address, "Set-Cookie": "seen=1"}, b"")

        self.words = ["https://example.com"]
        sends_to("https://www.example.com/class")
        self.assertIsNone(self.scan("https://example.com/")["refused"])
        self.assertNotIn("Cookie", Site.asked[-1][2])
        for address in ("https://other.example.net/", "http://www.example.com/class", "https://www.example.com:8443/class", "https://www.example.com.other.example.net/"):
            with self.subTest(address):
                sends_to(address)
                self.connected.clear()
                self.assert_refused("another site", "https://example.com/")
                self.assertEqual(len(self.connected), 2)
        sends_to("https://www.example.com/class")
        self.names["www.example.com"] = [["169.254.169.254"]]
        self.assert_refused("not on the public internet", "https://example.com/")
        sends_to("/")
        Site.asked.clear()
        self.assertIn("could not be reached", self.scan("https://example.com/")["refused"])
        self.assertEqual(len(Site.asked), 5)  # the robots file, the page and three redirects

    def test_only_a_web_page_is_read_and_only_its_first_part(self):
        Site.pages["www.example.com", "/class"] = (200, {"Content-Type": "application/pdf"}, PAGE.encode())
        self.assertEqual(self.scan()["refused"], "The address is not an HTML page, so nothing was read.")
        fetch = self.dispatcher.engine.intake.fetch
        self.assertEqual(fetch("https://www.example.com/class").text, "")
        Site.pages["www.example.com", "/class"] = (200, HTML, b"x" * (self.website.MAX_BYTES + 5000))
        self.assertEqual(len(fetch("https://www.example.com/class").text), self.website.MAX_BYTES)

    def test_a_web_page_behind_a_bot_check_is_not_read(self):
        Site.pages["www.example.com", "/class"] = (403, {**HTML, "cf-mitigated": "challenge"}, b"Performing security verification")
        self.assertEqual(self.scan()["refused"], "The page answered 403, so nothing was read.")

    def test_a_page_that_drips_is_given_up_at_the_time_limit(self):
        def drip():
            for _ in range(30):
                time.sleep(0.1)
                yield b"x"

        Site.pages["www.example.com", "/class"] = (200, HTML, drip)
        started = time.monotonic()
        with mock.patch("engine.host.webpage.TIME_LIMIT", 0.5):
            self.assertIn("could not be reached", self.scan()["refused"])
        self.assertLess(time.monotonic() - started, 2)


@unittest.skipUnless(ARCHIVE, "needs the pinned pack")
class OwnPages(unittest.TestCase):
    """F100-A7: the engine reads a published page back only on the company's own page domain. The pinned pack's own commands
    and checks run on a throwaway store; the web is a stand-in."""

    def setUp(self):
        root = pinned_pack(self)
        from engine.host import compose
        from ufa.core.contracts import contract_tests, tables
        from ufa.core.store import dialect

        self.names = {"www.example.com": [[PUBLIC]], "example.com": [[PUBLIC]], "other.example.net": [[PUBLIC]]}
        self.connected, _ = stand_in_web(self, self.names)
        host = compose.EngineHost(company_id="company-1")
        host.store_connection = lambda: dialect.connect(str(root / "store.db"))
        dispatcher = compose.composed_dispatcher(host, lambda: datetime.now(timezone.utc))
        self.engine, self.store = dispatcher.engine, dispatcher.store
        self.enterContext(mock.patch.object(dispatcher.modules["approvals"].approvals, "list_all", return_value=[]))  # the app's own table
        self.account = self.store.put("binding", contract_tests.example("binding", client_id="company-1"))
        self.assertEqual(self.account["domain"], "www.example.com")
        self.bridge = compose.EngineBridge(dispatcher, {"company_id": "company-1", "chat_id": "chat-1", "turn_id": "turn-1"})
        self.example = tables.actions()["destination.save"]["example"]["inputs"]

    def agent_asks(self, name, inputs):
        result = self.bridge.run_command(name, inputs, origin={"door": "app", "ref": "studio:chat-1"})
        self.assertEqual(result["state"], "done", result)

    def test_an_address_the_agent_stored_is_asked_only_on_the_companys_own_domain(self):
        self.agent_asks("campaign.start", {"goal": "Sign up solo owners"})
        page = {"rules": {}, "state": "published", "versions": [{"version": "A", "revision": 1, "page_id": "page-1"}]}
        self.agent_asks("destination.save", {**self.example, "destination_id": None, "default_page_key": "foreign", "pages": [
            {**page, "page_key": "foreign", "address": "https://other.example.net/x"},
            {**page, "page_key": "own", "address": "https://www.example.com/class", "rules": {"audience_tag": self.example["approved_tags"][0]}}]})
        Site.pages["www.example.com", "/class"] = (200, HTML, PAGE.encode())
        self.engine.host.composed = False  # as the keeper's tick runs these checks
        with mock.patch("urllib.request.urlopen") as urlopen:
            self.engine.recovery.run_checks("company-1", self.bridge.run_id)
        urlopen.assert_not_called()
        self.assertEqual([asked[:2] for asked in Site.asked], [("www.example.com", "/class")])

    def test_the_read_back_of_a_restore_and_of_a_finished_test_follows_no_redirect_off_the_domain(self):
        for part in (self.engine.recovery, self.engine.finish):
            with self.subTest(part.module):
                Site.pages["example.com", "/"] = (301, {"Location": "https://www.example.com/class"}, b"")
                Site.pages["www.example.com", "/class"] = (200, HTML, b"x" * 1_000_000)
                read = part._read("https://example.com/")
                self.assertEqual((read["ok"], read["status"], len(read["body"])), (True, 200, 1_000_000))
                read = part._read("https://www.example.com/gone")
                self.assertEqual((read["ok"], read["status"], read["error"]), (False, 404, "HTTP 404"))
                Site.pages["example.com", "/"] = (301, {"Location": "https://other.example.net/"}, b"")
                self.assertEqual(part._read("https://example.com/")["status"], None)
                self.assertNotIn("other.example.net", {asked[0] for asked in Site.asked})
                self.connected.clear()
                for address in ("https://other.example.net/", "https://www.example.com.other.example.net/", "http://www.example.com/class",
                                "https://www.example.com:8443/class"):
                    self.assertEqual((part._read(address)["ok"], self.connected), (False, []), address)

    def test_a_bot_check_is_told_apart_from_a_page_that_refuses_and_is_asked_once(self):
        Site.pages["www.example.com", "/class"] = (403, {**HTML, "cf-mitigated": "challenge"}, b"Performing security verification")
        Site.pages["www.example.com", "/shut"] = (403, HTML, b"Forbidden")
        read = self.engine.finish.http_get
        checked, shut, gone = (read(f"https://www.example.com/{path}") for path in ("class", "shut", "gone"))
        self.assertEqual((checked["ok"], checked["status"], checked["body"], checked.get("bot_check")), (False, 403, "", True))
        self.assertEqual((shut["status"], shut.get("bot_check"), gone["status"], gone.get("bot_check")), (403, None, 404, None))
        self.assertEqual(len(Site.asked), 3, "nobody tries again in another guise")
        self.assertIn("UltimateFunnelBot", Site.asked[0][2]["User-Agent"])

    def test_the_installer_reads_a_forms_own_public_page_and_nothing_else_there(self):
        host = "api.leadconnectorhq.com"
        self.names[host] = [[PUBLIC]]
        Site.pages[host, "/widget/form/form-1"] = (200, HTML, b'"locationId":"location-a"')
        read = self.engine.finish._read
        found, gone = read(f"https://{host}/widget/form/form-1"), read(f"https://{host}/widget/form/form-2")
        self.assertEqual((found["ok"], found["body"], gone["ok"], gone["status"]), (True, '"locationId":"location-a"', False, 404))
        self.connected.clear()
        for path in ("/", "/widget/form/", "/widget/form/form-1/x", "/widget/form/form-1?x=1", "/widget/survey/form-1", "/forms/submit"):
            self.assertEqual((read(f"https://{host}{path}")["ok"], self.connected), (False, []), path)

    def stored_page(self, revision=1):
        from ufa.core.contracts import records, tables
        run_id = self.bridge.run_id
        body = {**tables.examples()["shapes"]["page_revision"], "page_key": "solo", "version": "A"}
        self.store.put("page_revision", records.new("stored_record", **self.bridge.scope(run_id), kind="page_revision",
                                                    record_id=f"{run_id}:solo:A", revision=revision, body=body))

    def test_a_wrong_page_name_is_refused_with_the_right_ones_before_a_cloud_computer_starts(self):
        self.agent_asks("campaign.start", {"goal": "Sign up solo owners"})
        run_id, look = self.bridge.run_id, {"version": "A", "with_look": True, "look_only": False}

        def check(page_key, revision=1):
            return self.bridge.run_command("page.check", {**look, "page_key": page_key, "revision": revision}, origin={"door": "app", "ref": "studio:chat-1"})
        with mock.patch("engine.host.compose.queue_for_sandbox", return_value={"state": "running", "details": {}}) as queued:
            self.assertIn("build one first", check("solo")["recovery_action"])
            self.stored_page()
            for page_key, revision, code in ((f"{run_id}:solo:A", 1, "invalid_input"), ("main", 1, "missing_prerequisite"), ("solo", 9, "missing_prerequisite")):
                refused = check(page_key, revision)
                self.assertEqual((refused["state"], refused["failure_code"]), ("refused", code), refused)
                self.assertIn("solo (version A, revision 1)", refused["recovery_action"])
            queued.assert_not_called()
            self.assertEqual(check("solo")["state"], "running")  # the control: the right name goes on
            queued.assert_called_once()

        tools = {tool["name"]: tool["input_schema"].get("properties") for tool in self.bridge.registry()}
        self.assertIn("short name only", tools["page.check"]["page_key"]["description"])
        self.assertIn("full id", tools["page.versions"]["page"]["description"])

    def test_a_page_is_recorded_only_when_its_files_are_home(self):
        self.agent_asks("campaign.start", {"goal": "Sign up solo owners"})
        host, run_id = self.engine.dispatcher.host, self.bridge.run_id
        host.sandbox, page = True, f"{run_id}:solo:A"
        ask = host.base_host.workspace / "files-home"
        self.enterContext(mock.patch.dict(os.environ, {"UFA_FILES_HOME_ASK": str(ask)}))
        says, asked, over = "home", [], threading.Event()

        def runner():  # engine/host/runner/runner.py answers like this
            while not over.wait(0.01):
                if ask.exists():
                    token = ask.read_text()
                    ask.unlink()
                    asked.append(host.store_connection().execute("SELECT count(*) FROM records WHERE kind = 'page_revision'").fetchone()[0])
                    (ask.parent / "answer.half").write_text(f"{token} {says}")
                    (ask.parent / "answer.half").replace(ask.with_name("files-home.answer"))
        listening = threading.Thread(target=runner)
        listening.start()
        self.addCleanup(listening.join)
        self.addCleanup(over.set)

        def build(revision):
            """The end of page.build in the engine: the files are kept, and one write records the page."""
            host.keep_file("company-1", run_id, f"solo/A/r{revision}.html", PAGE.encode())
            with self.store.transaction("company-1"):
                self.stored_page(revision)

        build(1)
        self.assertEqual(asked, [0], "asked once, before the page is on record, and not again inside the write")
        self.assertEqual(self.store.get("company-1", "page_revision", page)["revision"], 1)
        with self.store.transaction("company-1"):  # no file was kept since, so nothing is asked
            pass
        self.assertEqual(len(asked), 1)

        says = "not home"
        with self.assertRaisesRegex(Exception, "could not be put with your company's files, so nothing was recorded") as refused:
            build(2)
        self.assertEqual(refused.exception.code, "unavailable")
        self.assertIsNone(self.store.get("company-1", "page_revision", page, revision=2))

    def test_the_owners_words_for_the_groups_reach_the_engine(self):
        self.agent_asks("campaign.start", {"goal": "Sign up solo owners"})
        for inputs in ({"request": "Solo owners"}, {}):  # the first one crashed: the engine takes every request for an ask for a yes
            answer = self.bridge.run_command("audiences.propose", inputs, origin={"door": "app", "ref": "studio:chat-1"})
            self.assertIn("no confirmed offer", answer["message"])
        for request in ("yes", None):
            answer = self.bridge.run_command("approval.ask", {"request": request}, origin={"door": "app", "ref": "studio:chat-1"})
            self.assertEqual((answer["state"], answer["failure_code"]), ("refused", "invalid_input"), answer)

    def test_a_page_plan_drops_what_the_page_does_not_have(self):
        self.agent_asks("campaign.start", {"goal": "Sign up solo owners"})
        with mock.patch.object(self.bridge, "with_yes", side_effect=lambda command: {**command, "approval_refs": ["apr_1"]}), \
                mock.patch.object(self.bridge.dispatcher, "submit", return_value={"state": "done", "failure_code": None, "details": {}}) as submit:
            self.bridge.run_command("pages.plan", {"promise_id": "promise-1", "form_id": None, "picture_approval_id": "", "page_kind": "sales"},
                                    origin={"door": "app", "ref": "studio:chat-1"})
        self.assertEqual(submit.call_args.args[0]["inputs"], {"promise_id": "promise-1", "page_kind": "sales"})

    def test_a_command_refused_before_the_owners_yes_is_asked_anew_when_the_turn_goes_on(self):
        self.agent_asks("campaign.start", {"goal": "Sign up solo owners"})
        run_id = self.bridge.run_id

        def propose():  # each time as a turn that goes on: a new bridge, so its counter begins at 1
            bridge = type(self.bridge)(self.bridge.dispatcher, {"company_id": "company-1", "chat_id": "chat-1", "turn_id": "turn-1", "run_id": run_id})
            return bridge.run_command("audiences.propose", {}, origin={"door": "app", "ref": "studio:chat-1"})
        self.assertIn("no confirmed offer", propose()["message"])
        for name, value in {"offer_name": "The free class", "primary_action": "Register", "quality_outcome": "Attended", "terms": "none",
                            "start_date": "none", "audience_profile": "Solo owners; Creators"}.items():
            self.engine.intake.answer("company-1", run_id, name, value)
        done = propose()
        self.assertEqual(done["state"], "done", done["message"])
        self.assertEqual(propose(), done, "a turn cut off after the command gets the kept answer, and nothing runs twice")

    def test_a_crash_inside_a_command_leaves_its_kind_and_place_in_the_server_log(self):
        self.agent_asks("campaign.start", {"goal": "Sign up solo owners"})
        log = io.StringIO()
        with mock.patch.object(self.engine.personas, "propose", side_effect=RuntimeError("password=not-for-the-log")), contextlib.redirect_stderr(log):
            answer = self.bridge.run_command("audiences.propose", {}, origin={"door": "app", "ref": "studio:chat-1"})
        self.assertEqual(answer["state"], "unknown")
        self.assertRegex(log.getvalue(), r"engine crash: the engine's audiences\.propose: RuntimeError at .*own_actions\.py:\d+ _audiences_propose")
        self.assertNotIn("not-for-the-log", log.getvalue())

    def test_a_yes_that_is_work_for_the_agent_is_not_a_failure_on_the_owners_screen(self):
        from ufa.core.contracts import records
        self.agent_asks("campaign.start", {"goal": "Sign up solo owners"})
        run_id, campaign = self.bridge.run_id, {"kind": "campaign", "id": self.bridge.run_id}
        yes = {"approval_id": "apr_1", "status": "approved", "run_id": run_id, "request": {
            "kind": "plan_build", "action": "page.build", "object": campaign, "plan": "One page.", "audience": "Solo owners", "amount": None,
            "expires_at": "2099-01-01T00:00:00Z", "undo": "Nothing is live yet."}}
        dispatcher = self.bridge.dispatcher
        with mock.patch.object(dispatcher.modules["approvals"], "read", return_value=yes, create=True):
            result = dispatcher.submit(records.new(
                "command", **self.bridge.scope(run_id), command_id="command-act", request_key="act", source_channel="command_line",
                principal={"kind": "owner", "id": "owner-1"}, binding_id="binding-a", action="approval.act", target=campaign,
                expected_revision=self.store.get("company-1", "campaign", run_id)["revision"], inputs={"approval_id": "apr_1"}, approval_refs=[]))
        self.assertEqual((result["state"], result["recovery_action"]), ("refused", "Ask the agent to do it with this yes."), result)
        self.assertIn("promise_id", result["details"]["why"])
        step = [event for event in self.store.events("company-1", run_id) if event["event_type"] == "step"][-1]
        self.assertEqual((step["state"], step["line"]), ("waiting", "You said yes, and the agent does this next."))

    def test_a_yes_whose_action_waits_for_the_owners_own_click_is_not_a_failure_in_the_chat(self):
        """A publish the engine leaves to the owner's own click (details.by_hand) waits on the owner's step, never 'Failed'."""
        from engine.host import compose
        from ufa.core.contracts import contract_tests, records, tables
        self.agent_asks("campaign.start", {"goal": "Sign up solo owners"})
        run_id, campaign = self.bridge.run_id, {"kind": "campaign", "id": self.bridge.run_id}
        page, dispatcher = f"{run_id}:solo:A", self.bridge.dispatcher
        self.store.put("destination", contract_tests.example("destination", client_id="company-1", run_id=run_id))
        body = json.loads(json.dumps(tables.examples()["shapes"]["page_revision"]))
        self.store.put("page_revision", records.new("stored_record", **self.bridge.scope(run_id), kind="page_revision",
                                                    record_id=page, revision=1, body=body))
        yes = {"approval_id": "apr_publish", "client_id": "company-1", "location_id": "location-a", "run_id": run_id,
               "status": "approved", "decided_by": {"kind": "owner", "id": "owner-1"}, "decided_at": "2026-12-25T18:00:00Z",
               "decided_in": "app", "request": {
                   "kind": "publish", "action": "page.publish", "object": {"kind": "page", "id": page, "revision": 1},
                   "plan": "Publish version A.", "audience": "Solo owners", "amount": None,
                   "expires_at": "2099-01-01T00:00:00Z", "undo": "Empty the Domain field."}}
        message = "Your yes is good and every check passed. Version A of solo waits for your press of Publish."
        by_hand = lambda command: records.result_for(command, "refused", message, records.time_text(datetime.now(timezone.utc)),
                                                    failure_code="unavailable", retry="after_owner",
                                                    recovery_action="Open the page editor and click Publish.", details={"by_hand": ["Click Publish."]})
        with mock.patch.object(compose, "last_stop", return_value=""), \
                mock.patch.dict(dispatcher._handlers, {"page.publish": by_hand}), \
                mock.patch.object(dispatcher.modules["approvals"], "read", return_value=yes, create=True):
            result = dispatcher.submit(records.new(
                "command", **self.bridge.scope(run_id), command_id="command-act", request_key="act", source_channel="command_line",
                principal={"kind": "owner", "id": "owner-1"}, binding_id="binding-a", action="approval.act", target=campaign,
                expected_revision=self.store.get("company-1", "campaign", run_id)["revision"], inputs={"approval_id": "apr_publish"},
                approval_refs=[], origin={"door": "app", "ref": "studio:chat-1"}))
        self.assertEqual((result["state"], result["details"].get("by_hand")), ("refused", ["Click Publish."]), result)
        steps = [event for event in self.store.events("company-1", run_id) if event["event_type"] == "step"]
        self.assertEqual((steps[-1]["step"], steps[-1]["state"], steps[-1]["line"]), ("command.run", "waiting", message))
        self.assertEqual([s for s in steps if s["state"] == "failed"], [])

    def test_the_agent_is_told_which_pages_are_live(self):
        self.agent_asks("campaign.start", {"goal": "Sign up solo owners"})
        self.assertIn("Live in this campaign now: nothing.", self.bridge.page_state())
        page = {"rules": {}, "address": "https://www.example.com/class", "versions": [{"version": "A", "revision": 1, "page_id": "page-1"}]}
        self.agent_asks("destination.save", {**self.example, "destination_id": None, "default_page_key": "solo", "pages": [
            {**page, "page_key": "solo", "state": "published"}, {**page, "page_key": "other", "state": "draft",
                                                               "rules": {"audience_tag": self.example["approved_tags"][0]}}]})
        self.assertIn("Live in this campaign now: solo version A.", self.bridge.page_state())

    def test_a_new_chat_is_told_what_the_company_has_and_only_its_own(self):
        """The owner of five campaigns asked a new chat for the pages made so far and read 'there are no pages on record for you'."""
        from engine.host import compose
        from ufa.core.contracts import tables

        def told(company="company-1"):
            bridge = compose.EngineBridge(self.bridge.dispatcher, {"company_id": company, "chat_id": "chat-new", "turn_id": "turn-new"})
            return bridge.page_state()

        self.assertIn("read just now: it has no campaign and no page yet", told())
        self.agent_asks("campaign.start", {"goal": "Sign up solo owners"})
        self.assertIn("- Sign up solo owners: no page yet.", told())
        self.stored_page()
        self.assertRegex(told(), r"- Sign up solo owners: solo version A is (not )?ready\.\nAsked what there is or what was made, answer from this list, "
                                 "and never say that there is nothing")
        self.assertNotIn("Live in this campaign now: nothing", told())
        example = tables.examples()["shapes"]["page_revision"]
        for look, needs, word in (({**(example["look_receipt"] or {}), "status": "passed"}, False, "ready"), (None, True, "not ready")):
            with mock.patch.object(self.store, "find", lambda company, kind, run_id=None: {
                    "campaign": [{"run_id": "run-1", "offer_name": "Own Your Week"}],
                    "page_revision": [{"run_id": "run-1", "record_id": "run-1:main:A", "body": {
                        "page_key": "main", "version": "A", "look_receipt": look, "needs_look": needs}}]}.get(kind, []) if company == "company-1" else []):
                self.assertIn(f"- Own Your Week: main version A is {word}.\n", told())
                nothing = told("company-2")
                self.assertIn("no campaign and no page yet", nothing)
                self.assertNotIn("Own Your Week", nothing)

    def bridge_on(self, model):
        from engine.host import compose
        return compose.EngineBridge(self.bridge.dispatcher, {
            "company_id": "company-1", "chat_id": "chat-1", "turn_id": "turn-1", "run_id": self.bridge.run_id,
            "model_connections": [{"connection_id": "old", "model": "deepseek-chat", "chosen": False},
                                  {"connection_id": "new", "model": model, "chosen": True}]})

    def test_a_model_that_cannot_make_a_page_is_named_before_the_yes_and_before_a_cloud_computer(self):
        self.agent_asks("campaign.start", {"goal": "Sign up solo owners"})
        origin = {"door": "app", "ref": "studio:chat-1"}
        ask = {"request": {"kind": "plan_build", "action": "page.build", "plan": "Build the solo page."}}
        for model, why in (("deepseek-chat", "never passed the page checks"), ("ds/DeepSeek-V4-Pro", "cannot see pictures")):
            bridge = self.bridge_on(model)
            with mock.patch.object(bridge.dispatcher, "submit") as submit, mock.patch("engine.host.compose.queue_for_sandbox") as queued:
                for name, inputs in (("approval.ask", ask), ("page.build", {}), ("page_set.build", {}), ("page.build_version_b", {})):
                    said = bridge.run_command(name, inputs, origin=origin)
                    self.assertEqual((said["state"], said["failure_code"]), ("refused", "missing_prerequisite"), (model, name, said))
                    self.assertIn(why, said["message"])
                    self.assertIn("Add deepseek-flash in Connections", said["message"])
                submit.assert_not_called()
                queued.assert_not_called()
            self.assertIn(why, bridge.page_state())

    def test_an_unproven_model_is_used_and_the_owner_reads_that_it_is_unproven_on_the_yes(self):
        self.agent_asks("campaign.start", {"goal": "Sign up solo owners"})
        for model, words in (("some/other-model", "some/other-model, is not proven for pages yet"), ("deepseek-flash", None), ("ds/deepseek-flash", None), (None, None)):
            bridge = self.bridge_on(model)
            for name, inputs in (("page.build", {}), ("approval.ask", {"request": {"action": "page.build", "plan": "Build it."}})):
                self.assertIsNone(bridge.model_first(name, inputs), model)  # it goes on
            plan = inputs["request"]["plan"]
            self.assertTrue(plan.startswith("Build it."))
            if words:
                self.assertIn(words, plan)
                self.assertIn(words, bridge.page_state())
            else:
                self.assertEqual(plan, "Build it.")
                self.assertNotIn("proven", bridge.page_state())
            other = {"request": {"action": "page.publish", "plan": "Publish it."}}
            bridge.model_first("approval.ask", other)
            self.assertEqual(other["request"]["plan"], "Publish it.")

    def test_a_company_with_no_page_domain_has_no_page_read(self):
        self.store.put("binding", {**self.account, "domain": None, "revision": self.account["revision"] + 1})
        self.assertFalse(self.engine.recovery._read("https://www.example.com/class")["ok"])
        self.assertEqual(self.connected, [])


@unittest.skipUnless(ARCHIVE, "needs the pinned pack")
class Question(unittest.TestCase):
    """What a turn says and asks, kept through the pinned pack's own event contract; only the disk is a stand-in."""

    def test_a_question_is_stored_and_the_turn_waits_on_the_owner(self):
        root = pinned_pack(self)
        from engine.host.compose import EngineBridge
        from engine.host.conductor import Conductor, MemoryTurnStateStore

        kept = []
        store = mock.Mock(**{"find.return_value": [], "get.return_value": None, "emit.side_effect": lambda e: kept.append(e) or e})
        request = {"company_id": "company-1", "chat_id": "chat-1", "turn_id": "turn-1", "run_id": None,
                   "owner_message": "make me a page", "pack_dir": str(root)}
        bridge = EngineBridge(mock.Mock(store=store), request)
        engine = mock.Mock(**{
            "registry.return_value": [{"name": "audience.ask", "description": "Ask", "input_schema": {"type": "object", "properties": {}}}],
            "run_command.return_value": {"state": "waiting_on_owner", "message": "One question.", "details": {
                "question_id": "q_1", "question": "Which class?", "why": "It matters.", "choices": ["Morning", "Evening"]}}})
        model = mock.Mock(**{"turn.return_value": {"state": "done", "text": "I can do that.", "tool_calls": [
            {"id": "call-1", "name": "audience.ask", "arguments": {}}]}})
        outcome = Conductor(model=model, engine=engine, emit=bridge.emit, state_store=MemoryTurnStateStore()).run_turn(request)

        self.assertEqual((outcome["state"], outcome["waiting_on"], outcome["question_id"], outcome["choices"]),
                         ("waiting", "owner", "q_1", ["Morning", "Evening"]))
        said, asked = kept
        self.assertEqual((said["event_type"], said["body"]["text"]), ("message", "I can do that."))
        self.assertEqual((asked["event_type"], asked["origin"]["ref"]), ("question", "studio:chat-1"))
        body = asked["body"]
        self.assertEqual((body["chat_id"], body["turn_id"], body["kind"], body["card_kind"]), ("chat-1", "turn-1", "card", "question"))
        self.assertEqual(body["record"], {"kind": "question", "id": "q_1"})
        self.assertEqual(body["payload"]["questions"][0]["prompt"], "Which class?")


@unittest.skipUnless(DSN and ADMIN and ARCHIVE, "needs the throwaway PostgreSQL and the pinned pack")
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
        assert sorted(p.name for p in (web / "api/_engine/pack").iterdir()) == ["44-convert-and-flow-operator", "86-ultimate-funnel-ai"]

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
                    paste_ready_file=host.keep_file(self.company, run_id, "solo/A/r1-paste.html", PAGE.encode()), undo_point=None)
        self.store.put("page_revision", records.new(
            "stored_record", client_id=self.company, workspace_id="workspace-a", location_id="location-a", run_id=run_id,
            kind="page_revision", record_id=f"{run_id}:solo:A", revision=1, body=body))
        return f"{run_id}:solo:A"

    def engine_command(self, run_id, action, inputs, target_id, key, kind="page"):
        from ufa.core.contracts import records
        return records.new("command", client_id=self.company, workspace_id="workspace-a", location_id="location-a", run_id=run_id,
                           command_id=f"command-{key}", request_key=key, source_channel="command_line",
                           principal={"kind": "owner", "id": "owner-1"}, binding_id="binding-a", action=action,
                           target={"kind": kind, "id": target_id}, expected_revision=1, inputs=inputs, approval_refs=[],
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

    def says(self, text, role="owner", company=None, chat=None):
        self.sql("INSERT INTO public.turns (company_id, chat_id, seq, role, text, origin_tag) SELECT %s, %s, count(*) + 1, %s, %s, 'studio:x' "
                 "FROM public.turns WHERE chat_id = %s", company or self.company, chat or self.chat, role, text, chat or self.chat)

    def test_the_agent_reads_only_a_page_the_owner_of_this_company_typed(self):
        page, other, picked, stranger = (f"https://{name}.example.com/class" for name in ("www", "other", "picked", "stranger"))
        names = ("www", "other", "picked", "stranger")
        stand_in_web(self, {f"{name}.example.com": [[PUBLIC]] for name in names})
        Site.pages.update({(f"{name}.example.com", "/class"): (200, HTML, PAGE.encode()) for name in names})
        company, chat = str(uuid.uuid4()), str(uuid.uuid4())
        self.sql("INSERT INTO public.companies (company_id, company_name) VALUES (%s, 'Another Company')", company)
        self.sql("INSERT INTO public.chats (id, company_id, title) VALUES (%s, %s, 'One'), (%s, %s, 'Two')", self.chat, self.company, chat, company)
        run_id = self.start()
        self.says(f"Make a page like this one: {page}")
        self.says(f"I found {other}", role="agent")
        self.says(f"Read {stranger}", company=company, chat=chat)
        # A question card offered this address and the owner only picked it.
        from engine.host.compose import EngineBridge
        from engine.host.conductor import Conductor, MemoryTurnStateStore
        request = {"company_id": self.company, "chat_id": self.chat, "turn_id": "turn-ask", "run_id": run_id, "owner_message": "Go on.",
                   "pack_dir": str(self.command.pack_root())}
        engine = mock.Mock(**{"registry.return_value": [{"name": "audience.ask", "description": "Ask", "input_schema": {"type": "object", "properties": {}}}],
                              "run_command.return_value": {"state": "waiting_on_owner", "message": "One question.", "details": {
                                  "question_id": "q_1", "question": "Which page?", "why": "It matters.", "choices": [picked, "None"]}}})
        model = mock.Mock(**{"turn.return_value": {"state": "done", "text": "", "tool_calls": [{"id": "c", "name": "audience.ask", "arguments": {}}]}})
        Conductor(model=model, engine=engine, emit=EngineBridge(self.command.make_dispatcher(company_id=self.company), request).emit,
                  state_store=MemoryTurnStateStore()).run_turn(request)
        self.says(picked)

        def scans(turn_id, name, inputs):
            StandInModel.script[:] = [(name, inputs), "That is what I found."]
            Site.asked.clear()
            outcome = self.turn(turn_id, run_id=run_id)[1]
            self.assertEqual(outcome["state"], "done", outcome)
            return json.loads(StandInModel.asked[-1]["messages"][-1]["content"]), {asked[0] for asked in Site.asked}

        read, asked = scans("turn-page", "offer__scan_page", {"address": page, "own_site": False})
        self.assertEqual((read["state"], read["details"]["section_order"], asked), ("done", ["hero", "story"], {"www.example.com"}), read)
        for number, address in enumerate((other, picked, stranger)):
            read, asked = scans(f"turn-no-{number}", "offer__scan_page", {"address": address, "own_site": False})
            self.assertEqual((read["state"], asked), ("refused", set()), (address, read))
            self.assertIn("typed yourself", read["message"])

        intake = self.command.make_dispatcher(company_id=self.company).engine.intake
        for name, value in (("offer_name", "The solo class"), ("primary_action", "Sign up"), ("quality_outcome", "Sign-ups"), ("terms", "none"), ("start_date", "none")):
            intake.answer(self.company, run_id, name, value)
        ad = {"promise": "Start today", "offer": "The solo class"}
        read, asked = scans("turn-ad", "ads__match_page", {"supplied_ad": ad, "reference_address": page})
        self.assertEqual((read["state"], read["details"]["ad_match_brief"]["section_order"], asked), ("done", ["hero", "story"], {"www.example.com"}), read)
        for number, inputs in enumerate(({"supplied_ad": ad, "reference_address": other}, {"supplied_ad": {**ad, "link": other}})):
            read, asked = scans(f"turn-ad-no-{number}", "ads__match_page", inputs)
            self.assertEqual((read["state"], read["details"]["ad_match_brief"]["section_order"], asked), ("done", [], set()), read)
            self.assertIn("typed yourself", " ".join(read["details"]["notes"]))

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

        done, answer = self.sandbox(run_id, jobs[0][5]["command"])  # this pack has no Skill 71, and the engine says so in its own Result
        self.assertEqual((done.returncode, answer["action"], answer["failure_code"]), (4, "page.check", "missing_prerequisite"), done.stderr)

    def test_a_list_of_the_account_is_read_inside_the_turn_and_waits_behind_no_build(self):
        """The real Skill 44 out of the pack; only the web is a stand-in: Convert & Flow's one answer."""
        self.start()
        key = "stand-in-account-key-0123456789"
        with tempfile.TemporaryDirectory() as folder:
            (Path(folder) / "sitecustomize.py").write_text(
                "try:\n    import requests\nexcept ImportError:\n    requests = None\n"
                "def send(self, request, **_):\n"
                "    answer = requests.Response()\n"
                f"    good = request.headers.get('Authorization') == 'Bearer {key}' and request.method == 'GET' and '/forms/' in request.url\n"
                "    answer.status_code, answer.url, answer.request = 200 if good else 401, request.url, request\n"
                "    answer._content = b'{\"forms\": [{\"id\": \"form-64\", \"name\": \"Form 64\"}], \"total\": 1}' if good else b'{\"message\": \"wrong key\"}'\n"
                "    return answer\n"
                "if requests:\n    requests.Session.send = send\n", encoding="utf-8")
            account = {"GOHIGHLEVEL_API_KEY": key, "GOHIGHLEVEL_LOCATION_ID": "location-a"}
            forms = ("records__read", {"what": "forms", "filter": {}})
            with mock.patch.object(sys, "path", [folder, *sys.path]):
                StandInModel.script[:] = [forms, "You have one form, Form 64."]
                outcome = self.turn("turn-2", "which forms do I have?", account=account)[1]
                self.assertEqual((outcome["state"], outcome["final_text"], self.heavy_jobs()), ("done", "You have one form, Form 64.", []), outcome)
                brought = json.loads(StandInModel.asked[-1]["messages"][-1]["content"])
                self.assertEqual((brought["state"], brought["details"]["rows"]), ("done", [{"id": "form-64", "name": "Form 64"}]), brought)
                self.assertNotIn(key, json.dumps(StandInModel.asked))
                self.assertNotIn(key, str(self.sql("SELECT command_text, result_text FROM ufa.commands WHERE client_id = %s", self.company)))

                # A key the account refuses is said at once: a cloud computer would hear the same.
                StandInModel.script[:] = [forms, "The key is refused."]
                self.turn("turn-3", "again", account={**account, "GOHIGHLEVEL_API_KEY": "another-stand-in-key-0123456789"})
                brought = json.loads(StandInModel.asked[-1]["messages"][-1]["content"])
                self.assertEqual((brought["state"], self.heavy_jobs()), ("failed", []), brought)
                self.assertIn("401", brought["message"])

                # One workflow needs the sign-in, which no turn is given.
                StandInModel.script[:] = [("records__read", {"what": "workflow", "filter": {"workflow_id": "w-1"}})]
                self.assertTrue(self.turn("turn-4", "show me that workflow", account=account)[1]["long_job_id"])

                # Where Skill 44 cannot run, the read is a job of its own as it was.
                with mock.patch.dict(os.environ, {"PATH": folder}):
                    StandInModel.script[:] = [forms]
                    self.assertTrue(self.turn("turn-5", "my forms", account=account)[1]["long_job_id"])
            StandInModel.script[:] = [forms]
            self.assertTrue(self.turn("turn-6", "my forms")[1]["long_job_id"])
        self.assertEqual(len(self.heavy_jobs()), 3)

    def test_a_yes_the_owner_gave_is_carried_out_in_the_sandbox(self):
        run_id = self.start()
        page = self.approved_page(run_id)
        soon = (datetime.now(timezone.utc) + timedelta(days=1)).strftime("%Y-%m-%dT%H:%M:%SZ")
        request = {"kind": "publish", "action": "page.publish", "object": {"kind": "page", "id": page, "revision": 1}, "plan": "Put the page live.",
                   "audience": "Solo owners", "amount": None, "expires_at": soon, "undo": "The page can be put back."}
        asked = self.ask(self.engine_command(run_id, "approval.ask", {"request": request}, page, "ask-1"))
        self.assertEqual((asked["state"], asked["details"].get("status")), ("done", "pending"), asked)
        approval_id = asked["details"]["approval_id"]
        act = self.engine_command(run_id, "approval.act", {"approval_id": approval_id}, run_id, "act-1", kind="campaign")
        self.assertEqual(self.ask({**act, "command_id": "command-early", "request_key": "early"})["failure_code"], "not_authorized")
        self.sql("UPDATE public.approvals SET status = 'approved', decided_by = %s::jsonb, decided_at = now(), decided_in = 'app' "
                 "WHERE company_id = %s AND approval_id = %s", json.dumps({"kind": "owner", "id": "owner-1"}), self.company, approval_id)

        for _ in range(2):
            result = self.ask(act)
            self.assertEqual(result["state"], "running", result)
        jobs = self.heavy_jobs()
        self.assertEqual([job[0] for job in jobs], [result["details"]["job_id"]])
        self.assertEqual([key for key, state in self.commands() if state is None], [])

        done, answer = self.sandbox(run_id, jobs[0][1]["command"])
        self.assertEqual(answer["action"], "approval.act", done.stderr)
        self.assertTrue(answer["message"].endswith("Skill 6 is not on this machine."), answer)  # this pack has no Skill 6

    def offer_answered(self, run_id):
        """The offer with everything a page asks its owner first (an engine that writes pages asks before any yes)."""
        from ufa.core.contracts import records
        names = ("business_name offer_name offer_description audience offer_transformation pains deliverables funnel_shape logo_colors design_style price "
                 "checkout_url checkout_price page_pictures form_reassurance").split()
        told = {"deliverables": "a jar; a card; a class; a recording; a plan",  # an engine since 1.0.6 asks for five things and as many pictures as the page can show
                "page_pictures": "\n".join(f"https://www.example.com/{number}.jpg A picture" for number in range(15)),
                # an engine since 1.0.21 asks what a sign-up form tells the visitor before a sign-up page can be written
                "form_reassurance": "We email you the class details and how to join, and never share your details."}
        self.store.put("offer", records.new(
            "stored_record", client_id=self.company, workspace_id="workspace-a", location_id="location-a", run_id=run_id, kind="offer",
            record_id=run_id, revision=1, body={
                "name": "Evening class", "primary_action": "Register", "quality_outcome": "Attended", "terms": None, "restricted_category": None,
                "confirmed": True, "facts": [{"name": name, "value": told.get(name, "said"), "source": "the owner", "state": "confirmed"} for name in names]}))

    def page_plan(self, run_id, **changes):
        soon = (datetime.now(timezone.utc) + timedelta(days=1)).strftime("%Y-%m-%dT%H:%M:%SZ")
        version = {"page.build_version_b": "B"}.get(changes.get("action"), "A")
        thing = {"kind": "campaign", "id": run_id} if changes.get("action") == "pages.plan" else {"kind": "page", "id": f"{run_id}:solo:{version}"}
        return {"kind": "plan_build", "action": "page.build", "object": thing, "plan": "One page for solo owners.",
                "audience": "Solo owners", "amount": None, "expires_at": soon, "undo": "Nothing is live yet.", **changes}

    def publish_detail(self, run_id):
        version = {"version": "A", "version_name": "Version A", "look": "passed", "look_lines": [], "narrow_picture_ref": None,
                   "wide_picture_ref": None, "measured_checks": []}
        return {"pages": [{"page_id": f"{run_id}:solo", "page_name": "Solo", "address": "https://www.example.com/solo", "split": None, "versions": [version]}]}

    def page_yes(self, run_id, approval_id, status="approved", **changes):
        """One stored approval of this company, as the app keeps it."""
        self.sql("INSERT INTO public.approvals (company_id, approval_id, location_id, run_id, request, status, decided_by, decided_at, decided_in, publish_detail) "
                 "VALUES (%s, %s, 'location-a', %s, %s::jsonb, %s, %s::jsonb, CASE WHEN %s THEN now() END, %s, %s::jsonb)",
                 self.company, approval_id, run_id, json.dumps(self.page_plan(run_id, **changes)), status,
                 *((json.dumps({"kind": "owner", "id": "owner-1"}), True, "app") if status != "pending" else (None, False, None)),
                 json.dumps(self.publish_detail(run_id)) if changes.get("kind") == "publish" else None)

    def owner_says_yes(self, approval_id):
        """What the app writes on a yes: the approval, and decidedTurnState() of apps/web/src/lib/approvals.ts. Gives what is left for the agent."""
        self.sql("UPDATE public.approvals SET status = 'approved', decided_by = %s::jsonb, decided_at = now(), decided_in = 'app' "
                 "WHERE company_id = %s AND approval_id = %s", json.dumps({"kind": "owner", "id": "owner-1"}), self.company, approval_id)
        (key, state), = self.sql("SELECT state_key, state FROM public.turn_states WHERE company_id = %s AND state -> 'outcome' ->> 'approval_id' = %s",
                                 self.company, approval_id)
        result = state["steps"][-1]["result"]
        if result["state"] == "waiting_on_owner":
            result.update(state="ready", recovery_action="The owner has decided: do not ask for this yes again.")
        result["details"]["status"] = "approved"
        self.sql("UPDATE public.turn_states SET state = %s::jsonb WHERE company_id = %s AND state_key = %s",
                 json.dumps({**state, "done": False, "outcome": None}), self.company, key)
        return state["steps"][-1]["result"]["details"]["left"]

    def test_the_owners_word_about_the_offer_is_kept_when_the_agent_sends_it_again_after_the_yes(self):
        run_id = self.start()
        words = ("offer__answer", {"name": "offer_name", "value": "Sourdough at Home"})
        offers = lambda: self.store.find(self.company, "offer", run_id=run_id)  # noqa: E731
        StandInModel.script[:] = [words]
        stopped = self.turn("turn-offer", "it is called Sourdough at Home")[1]
        self.assertEqual((stopped["state"], stopped["waiting_on"]), ("waiting", "approval"), stopped)
        self.assertEqual(offers(), [])
        # An engine whose command takes several answers names every part of both its shapes; one with a single shape names the one part.
        self.assertIn(sorted(self.owner_says_yes(stopped["approval_id"])), (["name"], ["answers", "name", "value"]))
        StandInModel.script[:] = [words, "Kept."]
        self.assertEqual(self.turn("turn-offer", "it is called Sourdough at Home")[1]["final_text"], "Kept.")
        self.assertIn("Sourdough at Home", json.dumps(offers()))

    def test_a_yes_that_was_not_used_never_counts_for_other_words_and_never_stops_the_question_for_them(self):
        run_id = self.start()
        first, other = (("offer__answer", {"name": "offer_name", "value": value}) for value in ("Sourdough at Home", "Sourdough for Two"))
        offers = lambda: json.dumps(self.store.find(self.company, "offer", run_id=run_id))  # noqa: E731
        StandInModel.script[:] = [first]
        asked = self.turn("turn-word", "it is called Sourdough at Home")[1]
        self.owner_says_yes(asked["approval_id"])

        StandInModel.script[:] = [other]  # the yes was to the first words, and the agent now sends others
        again = self.turn("turn-word", "it is called Sourdough at Home")[1]
        self.assertEqual((again["state"], again["waiting_on"]), ("waiting", "approval"), again)
        self.assertNotEqual(again["approval_id"], asked["approval_id"])
        self.assertNotIn("Sourdough", offers())
        self.owner_says_yes(again["approval_id"])
        StandInModel.script[:] = [other, "Kept."]
        self.assertEqual(self.turn("turn-word", "it is called Sourdough at Home")[1]["final_text"], "Kept.")
        self.assertIn("Sourdough for Two", offers())
        self.assertNotIn("Sourdough at Home", offers())

        StandInModel.script[:] = [("offer__answer", {"name": "price", "value": "$49"})]  # and later, in another turn
        self.assertEqual(self.turn("turn-later", "it costs $49")[1]["waiting_on"], "approval")

    def test_the_owners_yes_to_a_page_plan_builds_it_once_and_nothing_is_built_without_it(self):
        from ufa.core.contracts import tables
        run_id = self.start()
        self.offer_answered(run_id)
        inputs = {**tables.actions()["page.build"]["example"]["inputs"], "form_id": "form-1"}

        # No yes: the build is refused, the agent asks, and the ask says what is left for the agent.
        StandInModel.script[:] = [("page__build", inputs), ("approval__ask", {"request": self.page_plan(run_id)})]
        stopped = self.turn("turn-2", "make me a page")[1]
        self.assertEqual((stopped["state"], stopped["waiting_on"]), ("waiting", "approval"), stopped)
        self.assertIn("Nothing is built", json.dumps(StandInModel.asked[-1]["messages"]))
        self.assertEqual(self.heavy_jobs(), [])
        self.assertIn("promise_id", self.owner_says_yes(stopped["approval_id"]))

        # The app's own job for that yes leaves the work to the agent, in the words apps/web/src/lib/job-runner.ts knows it by.
        act = self.engine_command(run_id, "approval.act", {"approval_id": stopped["approval_id"]}, run_id, "act-plan", kind="campaign")
        self.assertEqual(self.ask(act)["recovery_action"], "Ask the agent to do it with this yes.")
        self.assertEqual(self.heavy_jobs(), [])

        # A build the engine refuses uses nothing up; the same command that was refused before the yes is now carried out.
        StandInModel.script[:] = [("page__build", {**inputs, "picture_limit": 1, "picture_approval_id": None}), ("page__build", inputs)]
        built = self.turn("turn-2", "make me a page")[1]
        self.assertEqual((built["state"], bool(built["long_job_id"])), ("done", True), built)
        self.assertIn("A paid picture needs the owner's yes", json.dumps(StandInModel.asked[-1]["messages"]))
        jobs = self.heavy_jobs()
        self.assertEqual([job[0] for job in jobs], [built["long_job_id"]])
        argv = jobs[0][1]["command"]
        self.assertEqual((argv[argv.index("--action") + 1], argv[argv.index("--approval") + 1]), ("page.build", stopped["approval_id"]))

        # The yes is used: another page gets nothing from it, and the same page is the same job.
        StandInModel.script[:] = [("page__build", {**inputs, "page_key": "other"}), "I need your yes again.", ("page__build", inputs)]
        self.assertEqual(self.turn("turn-3", "one more page")[1]["final_text"], "I need your yes again.")
        self.assertEqual(self.turn("turn-4", "build it")[1]["long_job_id"], built["long_job_id"])
        self.assertEqual(self.heavy_jobs(), jobs)

        done, answer = self.sandbox(run_id, argv)  # this pack has no Skill 71, and the engine says so in its own Result
        self.assertEqual((answer["action"], answer["failure_code"]), ("page.build", "missing_prerequisite"), done.stderr)

    def test_an_owner_whose_model_cannot_make_pages_is_told_and_never_asked_for_a_yes(self):
        run_id = self.start()
        self.offer_answered(run_id)
        connection = {"connection_id": "conn-1", "company_id": self.company, "connection_name": "Mine", "kind": "9router_style",
                      "address": self.model_address, "key_name": "MODEL_KEY", "chosen": True, "healthy": True, "last_passed_at": None}
        ask = ("approval__ask", {"request": self.page_plan(run_id)})
        StandInModel.script[:] = [ask, "Your model cannot make a page."]
        outcome = self.turn("turn-2", "make me a page", model_connections=[{**connection, "model": "deepseek-chat"}])[1]
        self.assertEqual((outcome["state"], outcome["waiting_on"]), ("done", None), outcome)
        self.assertIn("Add deepseek-flash in Connections", json.dumps(StandInModel.asked[-1]["messages"][-1]))
        self.assertEqual(self.heavy_jobs(), [])
        StandInModel.script[:] = [ask]  # the control: the proven model gets to the yes
        outcome = self.turn("turn-3", "make me a page", model_connections=[{**connection, "model": "deepseek-flash"}])[1]
        self.assertEqual(outcome["waiting_on"], "approval", outcome)

    def test_a_build_whose_job_failed_used_no_yes_and_is_built_when_asked_again_and_a_stopped_one_is_not(self):
        from ufa.core.contracts import tables
        run_id = self.start()
        self.offer_answered(run_id)
        inputs = {**tables.actions()["page.build"]["example"]["inputs"], "form_id": "form-1"}
        self.page_yes(run_id, "apr_yes")
        made = []
        for number, ended in enumerate(("failed", "failed", None)):
            StandInModel.script[:] = [("page__build", inputs)]
            made.append(self.turn(f"turn-again-{number}", "build it")[1]["long_job_id"])
            self.assertEqual([job[0] for job in self.heavy_jobs()], made)
            argv = self.heavy_jobs()[-1][1]["command"]
            self.assertEqual(argv[argv.index("--approval") + 1], "apr_yes")
            if ended:
                self.sql("UPDATE public.jobs SET state = %s WHERE company_id = %s AND id = %s", ended, self.company, made[-1])

        # The last job is not over, so the yes is used: another page gets nothing from it.
        StandInModel.script[:] = [("page__build", {**inputs, "page_key": "other"}), "I need your yes again."]
        self.assertEqual(self.turn("turn-other", "one more page")[1]["final_text"], "I need your yes again.")
        self.assertEqual([job[0] for job in self.heavy_jobs()], made)

        # A failed build may be tried again for the page on the card, never for another one.
        self.sql("UPDATE public.jobs SET state = 'failed' WHERE company_id = %s AND id = %s", self.company, made[-1])
        StandInModel.script[:] = [("page__build", {**inputs, "page_key": "other"}), "I need your yes again."]
        self.assertEqual(self.turn("turn-other-2", "try again")[1]["final_text"], "I need your yes again.")
        self.sql("UPDATE public.jobs SET state = 'stopped' WHERE company_id = %s AND id = %s", self.company, made[-1])
        StandInModel.script[:] = [("page__build", inputs), "I need your yes again."]
        self.assertEqual(self.turn("turn-stopped", "try again")[1]["final_text"], "I need your yes again.")
        self.assertIn("there is no unused yes", json.dumps(StandInModel.asked[-1]["messages"][-1]))
        self.assertEqual([job[0] for job in self.heavy_jobs()], made)

    def test_the_same_yes_after_a_finished_build_does_not_answer_running_again(self):
        from ufa.core.contracts import tables
        run_id = self.start()
        self.offer_answered(run_id)
        inputs = {**tables.actions()["page.build"]["example"]["inputs"], "form_id": "form-1"}
        self.page_yes(run_id, "apr_yes")
        StandInModel.script[:] = [("page__build", inputs)]
        built = self.turn("turn-build", "build it")[1]
        self.assertTrue(built["long_job_id"], built)
        job = built["long_job_id"]
        self.assertEqual([one[0] for one in self.heavy_jobs()], [job])

        for state in ("queued", "running"):
            self.sql("UPDATE public.jobs SET state = %s WHERE company_id = %s AND id = %s", state, self.company, job)
            StandInModel.script[:] = [("page__build", inputs)]
            again = self.turn(f"turn-same-{state}", "build it")[1]
            self.assertEqual(again["long_job_id"], job, state)
            self.assertEqual(len(self.heavy_jobs()), 1, state)

        self.sql("UPDATE public.jobs SET state = 'done' WHERE company_id = %s AND id = %s", self.company, job)
        StandInModel.script[:] = [("page__build", inputs), "It is already built."]
        done = self.turn("turn-same-done", "build it")[1]
        self.assertEqual(done["final_text"], "It is already built.")
        told = json.dumps(StandInModel.asked[-1]["messages"][-1])
        self.assertIn("page.build was already built with this yes", told)
        self.assertIn("needs a new yes", told)
        self.assertIsNone(done["long_job_id"])
        self.assertEqual(len(self.heavy_jobs()), 1)

        self.sql("UPDATE public.jobs SET state = 'failed' WHERE company_id = %s AND id = %s", self.company, job)
        StandInModel.script[:] = [("page__build", inputs)]
        again = self.turn("turn-same-failed", "build it")[1]
        self.assertNotEqual(again["long_job_id"], job)
        self.assertEqual(len(self.heavy_jobs()), 2)

        self.sql("UPDATE public.jobs SET state = 'stopped' WHERE company_id = %s AND id = %s", self.company, job)
        StandInModel.script[:] = [("page__build", inputs), "I need your yes again."]
        stopped = self.turn("turn-same-stopped", "build it")[1]
        self.assertEqual(stopped["final_text"], "I need your yes again.")
        self.assertIn("there is no unused yes", json.dumps(StandInModel.asked[-1]["messages"][-1]))
        self.assertEqual(len(self.heavy_jobs()), 2)

    def test_after_the_owners_stop_every_action_needs_a_new_yes(self):
        from ufa.core.contracts import tables
        run_id = self.start()
        self.offer_answered(run_id)
        page = self.approved_page(run_id)
        inputs = {**tables.actions()["page.build"]["example"]["inputs"], "form_id": "form-1"}
        live = ("page__publish", {"page_key": "solo", "version": "A", "revision": 1, "page_id": "page-1"})
        count = itertools.count()

        def agent_sends(*command):
            StandInModel.script[:] = [command, "I need your yes."]
            self.turn(f"turn-{next(count)}", "go on")
            return len(self.heavy_jobs())

        def yes(name, **changes):
            self.page_yes(run_id, name, **changes)
            self.sql("UPDATE public.approvals SET decided_at = now() - interval '1 minute' WHERE company_id = %s AND approval_id = %s", self.company, name)

        publish = {"kind": "publish", "action": "page.publish", "object": {"kind": "page", "id": page, "revision": 1}}
        yes("apr_build")
        yes("apr_live", **publish)
        StandInModel.script[:] = [("campaign__stop", {"run_id": run_id}), "Stopped."]
        self.turn("turn-stop", "stop it")
        self.assertEqual(agent_sends("page__build", inputs), 0)
        self.assertIn("no longer after a Stop", json.dumps(StandInModel.asked[-1]["messages"][-1]))
        self.assertEqual(agent_sends(*live), 0)
        for name in ("apr_build", "apr_live"):  # the app's own job for that yes carries it out no more either
            act = self.engine_command(run_id, "approval.act", {"approval_id": name}, run_id, f"act-{name}", kind="campaign")
            self.assertNotEqual(self.ask(act)["state"], "running")
        self.assertEqual(self.heavy_jobs(), [])

        # The control: the same two commands with a yes from after the stop.
        self.sql("UPDATE public.approvals SET decided_at = now() + interval '1 minute' WHERE company_id = %s", self.company)
        self.assertEqual(agent_sends("page__build", inputs), 1)
        self.assertEqual(agent_sends(*live), 2)

    def test_the_apps_stop_counts_from_its_press_before_the_engine_has_carried_it_out(self):
        from ufa.core.contracts import tables
        run_id = self.start()
        self.offer_answered(run_id)
        self.page_yes(run_id, "apr_build")
        self.sql("INSERT INTO public.jobs (company_id, kind, request_key, chat_id, run_id, created_at) VALUES (%s, 'light', 'stop_job-1', %s, %s, "
                 "now() + interval '2 seconds')", self.company, self.chat, run_id)
        StandInModel.script[:] = [("page__build", {**tables.actions()["page.build"]["example"]["inputs"], "form_id": "form-1"}), "I need your yes."]
        self.assertEqual(self.turn("turn-again", "go on")[1]["final_text"], "I need your yes.")
        self.assertEqual(self.heavy_jobs(), [])

    def test_a_card_for_one_page_names_it_or_is_not_shown(self):
        run_id = self.start()
        self.offer_answered(run_id)
        named = self.page_plan(run_id)
        for wrong in ({"kind": "campaign", "id": run_id}, {"kind": "page", "id": "solo"}, {"kind": "page", "id": f"{run_id}:solo:B"}):
            StandInModel.script[:] = [("approval__ask", {"request": {**named, "object": wrong}}), "Not asked."]
            self.assertEqual(self.turn(f"turn-{wrong['kind']}-{wrong['id'][-1]}")[1]["final_text"], "Not asked.", wrong)
            self.assertIn(f"kind page and id {run_id}:<page_key>:A", json.dumps(StandInModel.asked[-1]["messages"][-1]))
        StandInModel.script[:] = [("approval__ask", {"request": named})]
        self.assertEqual(self.turn("turn-named")[1]["waiting_on"], "approval")

    def test_a_check_asked_in_place_of_the_build_the_owner_said_yes_to_is_answered_with_the_build(self):
        from ufa.core.contracts import tables
        run_id = self.start()
        self.offer_answered(run_id)
        self.save_page(run_id)
        actions = tables.actions()
        check = ("page__check", actions["page.check"]["example"]["inputs"])
        plan_b = {"action": "page.build_version_b",
                  "plan": "Version B changes only the opening claim, the big headline at the top. The writer chooses the words."}
        done = []
        for name, idea, plan in (("page.build", {"form_id": "form-1"}, {}), ("page.build_version_b", {"idea": "B3"}, plan_b)):
            self.page_yes(run_id, f"apr_{name}", **plan)
            StandInModel.script[:] = [check, "I looked at the page."]  # an agent that never sends the build: nothing is started for it
            self.assertEqual(self.turn(f"turn-look-{name}", "yes")[1]["final_text"], "I looked at the page.")
            self.assertEqual([one[0] for one in self.heavy_jobs()], done)
            StandInModel.script[:] = [check, (name.replace(".", "__"), {**actions[name]["example"]["inputs"], **idea})]
            built = self.turn(f"turn-{name}", "you have my yes")[1]
            self.assertIn(f"Send {name} now", json.dumps(StandInModel.asked[-1]["messages"]))
            self.assertTrue(built["long_job_id"], built)
            done.append(built["long_job_id"])
            jobs = self.heavy_jobs()
            self.assertEqual([one[0] for one in jobs], done)
            argv = jobs[-1][1]["command"]
            self.assertEqual((argv[argv.index("--action") + 1], argv[argv.index("--approval") + 1]), (name, f"apr_{name}"))

            for state in ("running", "stopped"):  # the yes is used, so the page is checked, also when the owner stopped that build
                self.sql("UPDATE public.jobs SET state = %s WHERE company_id = %s AND id = %s", state, self.company, built["long_job_id"])
                StandInModel.script[:] = [check]
                done.append(self.turn(f"turn-after-{state}-{name}", "check the page")[1]["long_job_id"])
                self.assertEqual([one[0] for one in self.heavy_jobs()], done)

    def test_a_check_after_a_newer_yes_built_the_page_starts_the_check(self):
        from ufa.core.contracts import tables
        run_id = self.start()
        self.offer_answered(run_id)
        self.save_page(run_id)
        actions = tables.actions()
        check = ("page__check", actions["page.check"]["example"]["inputs"])
        inputs = {**actions["page.build"]["example"]["inputs"], "form_id": "form-1"}
        self.page_yes(run_id, "apr_old")
        self.sql("UPDATE public.approvals SET created_at = now() - interval '2 minutes', decided_at = now() - interval '1 minute' "
                 "WHERE company_id = %s AND approval_id = 'apr_old'", self.company)
        self.page_yes(run_id, "apr_new")  # the newer yes
        StandInModel.script[:] = [("page__build", inputs)]
        built = self.turn("turn-build", "you have my yes")[1]
        self.assertTrue(built["long_job_id"], built)
        (job,) = self.heavy_jobs()
        argv = job[1]["command"]
        self.assertEqual((argv[argv.index("--action") + 1], argv[argv.index("--approval") + 1]), ("page.build", "apr_new"))
        self.sql("UPDATE public.jobs SET state = 'done' WHERE company_id = %s AND id = %s", self.company, job[0])

        # The newer yes built the page; the older yes from before that build is not pointed at for the check.
        StandInModel.script[:] = [check, "I looked at the page."]
        checked = self.turn("turn-check", "check the page")[1]
        self.assertTrue(checked["long_job_id"], checked)
        jobs = self.heavy_jobs()
        self.assertEqual([one[0] for one in jobs], [job[0], checked["long_job_id"]])
        argv = jobs[-1][1]["command"]
        self.assertEqual(argv[argv.index("--action") + 1], "page.check")

    def test_a_page_whose_file_never_came_home_is_built_again_and_not_checked(self):
        from ufa.core.contracts import tables
        run_id = self.start()
        self.offer_answered(run_id)
        self.page_yes(run_id, "apr_yes")
        inputs = {**tables.actions()["page.build"]["example"]["inputs"], "form_id": "form-1"}
        StandInModel.script[:] = [("page__build", inputs)]
        cut = self.turn("turn-build", "build it")[1]["long_job_id"]
        self.save_page(run_id)
        self.sql("UPDATE public.jobs SET state = 'failed' WHERE company_id = %s AND id = %s", self.company, cut)
        self.files.kept.pop((self.company, run_id, "solo/A/r1.html"))

        check = ("page__check", tables.actions()["page.check"]["example"]["inputs"])
        StandInModel.script[:] = [check, ("page__build", inputs)]
        again = self.turn("turn-again", "please try again")[1]
        said = json.dumps(StandInModel.asked[-1]["messages"][-1])
        self.assertIn("it counts as not built", said)
        self.assertIn("The owner's yes to it still stands: send page.build now", said)
        self.assertNotIn("runs/", said)
        jobs = self.heavy_jobs()
        self.assertEqual([job[0] for job in jobs], [cut, again["long_job_id"]])
        argv = jobs[-1][1]["command"]
        self.assertEqual((argv[argv.index("--action") + 1], argv[argv.index("--approval") + 1]), ("page.build", "apr_yes"))

        # Stop takes the yes away, so the owner is asked first.
        self.sql("UPDATE public.jobs SET state = 'stopped' WHERE company_id = %s AND id = %s", self.company, again["long_job_id"])
        StandInModel.script[:] = [check, "I ask you first."]
        self.assertEqual(self.turn("turn-stopped", "check it")[1]["final_text"], "I ask you first.")
        self.assertIn("Ask the owner with approval.ask for a yes to page.build", json.dumps(StandInModel.asked[-1]["messages"][-1]))
        self.assertEqual(len(self.heavy_jobs()), 2)

    def test_a_page_is_checked_as_asked_when_no_yes_to_building_it_stands(self):
        from ufa.core.contracts import tables
        run_id = self.start()
        self.save_page(run_id)
        check = ("page__check", tables.actions()["page.check"]["example"]["inputs"])
        self.page_yes("run-other", "apr_run", object={"kind": "campaign", "id": "run-other"})
        self.page_yes(run_id, "apr_other_page", object={"kind": "page", "id": f"{run_id}:other:A"})
        self.page_yes(run_id, "apr_action", action="page.publish")
        self.page_yes(run_id, "apr_kind", kind="automation_write")
        self.page_yes(run_id, "apr_old", expires_at="2026-01-01T00:00:00Z")
        self.page_yes(run_id, "apr_no", status="changes_requested")
        StandInModel.script[:] = [check]
        first = self.turn("turn-check", "check the page")[1]["long_job_id"]
        self.assertEqual([one[0] for one in self.heavy_jobs()], [first])

        self.page_yes(run_id, "apr_yes")  # a yes, and then the owner's stop: the yes is not pointed at any more
        StandInModel.script[:] = [("campaign__stop", {"run_id": run_id}), "Stopped."]
        self.assertEqual(self.turn("turn-stop", "stop it")[1]["final_text"], "Stopped.")
        StandInModel.script[:] = [check]
        self.turn("turn-check-2", "check the page")
        self.assertEqual({job[1]["command"][job[1]["command"].index("--action") + 1] for job in self.heavy_jobs()}, {"page.check"})
        self.assertEqual(len(self.heavy_jobs()), 2)

    def test_the_owners_written_stop_stops_the_builds_of_this_chat_and_no_others(self):
        run_id, other = self.start(), str(uuid.uuid4())
        self.sql("INSERT INTO public.companies (company_id, company_name) VALUES (%s, 'Another Company')", other)

        def job(company, chat, state):
            return self.sql("INSERT INTO public.jobs (company_id, kind, request_key, chat_id, run_id, state) VALUES (%s, 'heavy', %s, %s, %s, %s) "
                            "RETURNING id::text", company, f"heavy:{uuid.uuid4()}", chat, run_id, state)[0][0]
        mine = [job(self.company, self.chat, "running"), job(self.company, self.chat, "queued"), job(self.company, self.chat, "done")]
        others = [job(self.company, str(uuid.uuid4()), "queued"), job(other, self.chat, "queued")]
        StandInModel.script[:] = [("campaign__stop", {"run_id": run_id}), "Stopped."]
        self.assertEqual(self.turn("turn-stop", "stop it")[1]["final_text"], "Stopped.")
        state = dict((row[0], row[1:]) for row in self.sql("SELECT id::text, state, stop_requested FROM public.jobs WHERE id = ANY(%s::uuid[])", mine + others))
        self.assertEqual([state[one] for one in mine], [("running", True), ("stopped", True), ("done", False)])
        self.assertEqual([state[one] for one in others], [("queued", False)] * 2)

    def test_the_stop_card_names_the_build_that_was_told_to_stop_and_none_that_is_over(self):
        from ufa.core.contracts import tables
        inputs = {**tables.actions()["page.build"]["example"]["inputs"], "form_id": "form-1"}
        run_id = self.start()
        self.offer_answered(run_id)
        self.page_yes(run_id, "apr_yes")
        StandInModel.script[:] = [("page__build", inputs)]
        job = self.turn("turn-build", "build it")[1]["long_job_id"]
        for nth, (state, named) in enumerate((("done", 0), ("failed", 0), ("running", 1), ("stopped", 1))):
            with self.subTest(state):
                self.sql("UPDATE public.jobs SET state = %s WHERE company_id = %s AND id = %s", state, self.company, job)
                StandInModel.script[:] = [("campaign__stop", {"run_id": run_id}), "Stopped."]
                self.assertEqual(self.turn(f"turn-stop-{nth}", "stop it")[1]["final_text"], "Stopped.")
                text, = self.sql("SELECT result_text FROM ufa.commands WHERE client_id = %s AND command_text::jsonb ->> 'action' = 'campaign.stop' "
                                 "ORDER BY seq DESC LIMIT 1", self.company)[0]
                details = json.loads(text)["details"]
                self.assertEqual(len(details["to_reconcile"]), named, details)

    def test_version_b_is_the_idea_on_the_card_or_nothing_is_built(self):
        from ufa.core.contracts import tables
        try:
            from ufa.campaign.commands import ideas  # noqa: F401
        except ImportError:
            self.skipTest("the pinned engine is older than 1.0.9")
        run_id = self.start()
        self.save_page(run_id)
        plan = 'Version B changes only the opening claim, the big headline at the top: "Print one sunrise of your own."'
        inputs = {**tables.actions()["page.build_version_b"]["example"]["inputs"], "idea": "B1", "words": "Print one sunrise of your own."}
        vague = self.page_plan(run_id, action="page.build_version_b", plan="Only the opening promise changes, to: Print one sunrise.")
        StandInModel.script[:] = [("approval__ask", {"request": vague}), ("approval__ask", {"request": {**vague, "plan": plan}})]
        asked = self.turn("turn-b", "make a version B")[1]
        self.assertEqual((asked["state"], asked["waiting_on"]), ("waiting", "approval"), asked)
        told = json.dumps(StandInModel.asked[-1])
        self.assertIn("The owner cannot see which idea this version B is", told)
        self.assertIn("B3: the opening claim, the big headline at the top", told)
        self.assertIn("There is no promise record", told)

        self.owner_says_yes(asked["approval_id"])
        StandInModel.script[:] = [("page__build_version_b", inputs), "That was another idea."]
        self.assertEqual(self.turn("turn-b", "make a version B")[1]["final_text"], "That was another idea.")
        self.assertIn("The owner said yes to idea B3", json.dumps(StandInModel.asked[-1]["messages"]))
        self.assertEqual(self.heavy_jobs(), [])
        StandInModel.script[:] = [("page__build_version_b", {**inputs, "idea": "B3"})]
        built = self.turn("turn-b-2", "build it")[1]
        self.assertEqual([one[0] for one in self.heavy_jobs()], [built["long_job_id"]])

    def test_version_b_needs_a_yes_of_its_own_and_one_yes_builds_one(self):
        from ufa.core.contracts import tables
        run_id = self.start()
        self.save_page(run_id)
        action, inputs = "page.build_version_b", {**tables.actions()["page.build_version_b"]["example"]["inputs"], "idea": "B3"}
        count = itertools.count()

        def agent_sends(**changes):
            StandInModel.script[:] = [("page__build_version_b", {**inputs, **changes}), "I need your yes."]
            outcome = self.turn(f"turn-b-{next(count)}", "make a version B")[1]
            return outcome, json.dumps(StandInModel.asked[-1]["messages"][-1])

        self.page_yes(run_id, "apr_page")  # a yes to another page
        self.page_yes(run_id, "apr_pay", kind="paid_asset_budget", action=action, amount={"amount_minor": 100, "currency": "USD"})  # and one to a picture's price
        outcome, told = agent_sends()
        self.assertEqual((outcome["final_text"], self.heavy_jobs()), ("I need your yes.", []))
        self.assertIn("there is no unused yes from the owner to this page plan for page.build_version_b", told)
        self.assertIn("approval.ask", told)

        self.page_yes(run_id, "apr_b", action=action,
                      plan="Version B changes only the opening claim, the big headline at the top. The writer chooses the words.")
        built = agent_sends()[0]["long_job_id"]
        self.assertEqual([one[0] for one in self.heavy_jobs()], [built])
        argv = self.heavy_jobs()[0][1]["command"]
        self.assertEqual([argv[at + 1] for at, word in enumerate(argv) if word == "--approval"], ["apr_b"])
        self.assertEqual(agent_sends(idea="B4")[0]["final_text"], "I need your yes.")
        self.assertEqual([one[0] for one in self.heavy_jobs()], [built], "the yes is used")

    def test_a_failed_version_b_used_no_yes_and_is_built_when_asked_again(self):
        from ufa.core.contracts import tables
        run_id = self.start()
        self.save_page(run_id)
        inputs = {**tables.actions()["page.build_version_b"]["example"]["inputs"], "idea": "B3"}
        self.page_yes(run_id, "apr_b", action="page.build_version_b",
                      plan="Version B changes only the opening claim, the big headline at the top. The writer chooses the words.")
        made = []
        for number in range(2):
            StandInModel.script[:] = [("page__build_version_b", inputs)]
            made.append(self.turn(f"turn-b-{number}", "build version B")[1]["long_job_id"])
            self.assertEqual([one[0] for one in self.heavy_jobs()], made)
            self.sql("UPDATE public.jobs SET state = 'failed' WHERE company_id = %s AND id = %s", self.company, made[-1])

    def test_a_publish_that_did_not_carry_out_its_yes_is_queued_again_when_the_agent_sends_it_again(self):
        run_id = self.start()
        page = self.approved_page(run_id)
        request = self.page_plan(run_id, kind="publish", action="page.publish", object={"kind": "page", "id": page, "revision": 1})
        approval_id = self.ask(self.engine_command(run_id, "approval.ask", {"request": request}, page, "ask-live"))["details"]["approval_id"]
        self.sql("UPDATE public.approvals SET status = 'approved', decided_by = %s::jsonb, decided_at = now(), decided_in = 'app' "
                 "WHERE company_id = %s AND approval_id = %s", json.dumps({"kind": "owner", "id": "owner-1"}), self.company, approval_id)
        inputs, count = {"page_key": "solo", "version": "A", "revision": 1, "page_id": "page-1"}, itertools.count()

        def agent_sends():
            StandInModel.script[:] = [("page__publish", inputs), "Sent."]
            self.turn(f"turn-publish-{next(count)}", "I clicked Publish")
            return self.heavy_jobs()

        def job_is(state):
            self.sql("UPDATE public.jobs SET state = %s WHERE company_id = %s AND id = %s", state, self.company, self.heavy_jobs()[-1][0])

        self.assertEqual(len(agent_sends()), 1)
        for state in ("queued", "running"):  # still at work: the same job
            job_is(state)
            self.assertEqual(len(agent_sends()), 1, state)
        for made, over in enumerate(("done", "failed"), 2):  # over, and the page was not live yet
            job_is(over)
            jobs = agent_sends()
            self.assertEqual(len(jobs), made, over)
            argv = jobs[-1][1]["command"]
            self.assertEqual((argv[argv.index("--action") + 1], argv[argv.index("--approval") + 1]), ("page.publish", approval_id))

        job_is("stopped")  # the owner stopped it: this yes starts it no more
        self.assertEqual(len(agent_sends()), len(jobs))

        # The sandbox's own command carried the yes out: it is used, whatever the agent sends.
        job_is("done")
        self.sql("INSERT INTO ufa.commands (client_id, request_key, seq, run_id, digest, command_text, result_state, result_text) VALUES (%s, 'live', 900, %s, 'x', %s, "
                 "'done', '{}')", self.company, run_id, json.dumps({"action": "page.publish", "approval_refs": [approval_id]}))
        self.assertEqual(agent_sends(), jobs)

    def test_the_owners_yes_to_end_a_split_makes_its_winner_final(self):
        from ufa.core.contracts import contract_tests, records
        run_id = self.start()
        experiment = contract_tests.example("experiment", client_id=self.company, run_id=run_id, state="closed_to_analysis", revision=1)
        test = {"kind": "experiment", "id": experiment["experiment_id"], "revision": 1}
        self.store.put("experiment", experiment)
        self.store.put("test_cohort", records.new(
            "stored_record", **{key: experiment[key] for key in records.SCOPE}, kind="test_cohort", record_id=f"{run_id}:{test['id']}", revision=1,
            body={"experiment_id": test["id"], "cohort_cutoff": "2026-01-01T00:00:00Z"}))
        inputs, count = {"experiment_id": test["id"], "keep": "B", "decision_id": "decision-none", "release_id": "release-1",
                         "baseline_revision": 1, "challenger_revision": 1}, itertools.count()

        def agent_sends(**more):
            StandInModel.script[:] = [("finish__promote", {**inputs, **more}), "Sent."]
            self.turn(f"turn-finish-{next(count)}", "Keep version B")
            (command, result), = self.sql("SELECT command_text::jsonb, result_text::jsonb FROM ufa.commands WHERE client_id = %s ORDER BY seq DESC LIMIT 1", self.company)
            self.assertEqual((command["action"], command["target"]), ("finish.promote", {"kind": "experiment", "id": test["id"]}))
            return command["approval_refs"], result["failure_code"]

        yes = {"kind": "traffic_routing", "plan": "End the split and keep version B."}
        self.page_yes(run_id, "apr_start", action="split.start", object=test, **yes)
        self.page_yes(run_id, "apr_other", action="split.finish", object={**test, "id": "experiment-other"}, **yes)
        self.page_yes(run_id, "apr_older", action="split.finish", object={**test, "revision": 2}, **yes)
        self.assertEqual(agent_sends(), ([], "not_authorized"), "a yes to another step, test or revision is none to this")
        self.page_yes(run_id, "apr_finish", action="split.finish", object=test, **yes)
        refs, code = agent_sends()
        self.assertEqual(refs, ["apr_finish"])
        self.assertNotIn(code, ("not_authorized", "invalid_input"), "it is past the owner's yes: only the decision is not there")
        # The owner got the clicks that end the split, made them, and the same yes carries the word that it is done.
        self.sql("UPDATE ufa.commands SET result_state = 'waiting_on_owner' WHERE client_id = %s AND command_text::jsonb -> 'approval_refs' @> '[\"apr_finish\"]'", self.company)
        self.assertEqual(agent_sends(operator_confirmed=True)[0], ["apr_finish"])

    def test_a_yes_to_one_page_is_none_to_the_pages_of_every_group(self):
        from ufa.campaign.personas.module import _bounded_id
        from ufa.core.contracts import records
        try:
            from ufa.campaign.commands.ideas import page_count  # noqa: F401
        except ImportError:
            self.skipTest("the pinned engine does not count the pages yet")
        run_id = self.start()
        self.offer_answered(run_id)
        self.store.put("audience_set", records.new(
            "stored_record", client_id=self.company, workspace_id="workspace-a", location_id="location-a", run_id=run_id, kind="audience_set",
            record_id=_bounded_id(run_id, "audiences", prefix="set"), revision=1, body={"status": "confirmed", "audiences": [{"tag": tag} for tag in ("solo", "teams", "makers")]}))
        words = "This builds 7 pages: one main page, and for each of the 3 groups of people a page in two versions, A and B."
        one = "Build one sales page, version A."

        def agent(turn, *sends):
            StandInModel.script[:] = [*sends, "Done."]
            return self.turn(turn)[1], json.dumps(StandInModel.asked[-1]["messages"][-1])

        self.page_yes(run_id, "apr_one", plan=one)
        told = agent("turn-plan", ("pages__plan", {"promise_id": "promise-1"}))[1]
        self.assertIn("there is no unused yes from the owner to this page plan for pages.plan", told)
        plan = self.page_plan(run_id, action="pages.plan", plan=one)
        told = agent("turn-ask", ("approval__ask", {"request": plan}))[1]
        self.assertIn("The owner cannot see how many pages this builds. One page the owner asked for is page.build.", told)
        self.assertIn(words, told)
        self.assertEqual(self.sql("SELECT approval_id FROM public.approvals WHERE company_id = %s", self.company), [("apr_one",)], "no card is shown")
        self.page_yes(run_id, "apr_vague", action="pages.plan", plan=one)  # a yes from before the number was shown
        told = agent("turn-vague", ("pages__plan", {"promise_id": "promise-1"}))[1]
        self.assertIn("The owner's yes was not to these pages.", told)
        self.assertEqual(self.heavy_jobs(), [])

        self.page_yes(run_id, "apr_all", action="pages.plan", plan=f"A page for everybody. {words}")
        told = agent("turn-all", ("pages__plan", {"promise_id": "promise-1"}))[1]
        self.assertNotIn("The owner's yes was not", told)  # the yes holds; this campaign has no playbook, so the plan stops at its own next step
        self.assertNotIn("there is no unused yes", told)
        self.assertIn("refused", told)

    def test_a_yes_to_something_else_builds_nothing(self):
        from ufa.core.contracts import tables
        run_id = self.start()
        self.offer_answered(run_id)
        inputs = {**tables.actions()["page.build"]["example"]["inputs"], "form_id": "form-1"}
        self.page_yes("run-other", "apr_run", object={"kind": "campaign", "id": "run-other"})
        self.page_yes(run_id, "apr_page", object={"kind": "page", "id": f"{run_id}:other:A"})
        self.page_yes(run_id, "apr_action", action="page.publish")
        self.page_yes(run_id, "apr_kind", kind="automation_write")
        self.page_yes(run_id, "apr_late", expires_at="2026-01-01T00:00:00Z")
        for number, action in enumerate(("page__build", "pages__plan")):
            StandInModel.script[:] = [(action, inputs if number == 0 else {"promise_id": "promise-1"}), "I need your yes first."]
            self.assertEqual(self.turn(f"turn-other-{number}")[1]["final_text"], "I need your yes first.")
        self.assertEqual(self.heavy_jobs(), [])

        self.page_yes(run_id, "apr_yes")
        self.page_yes(run_id, "apr_newer", status="pending")  # the owner has not answered the newer plan
        StandInModel.script[:] = [("page__build", inputs), "I am waiting for your yes."]
        self.assertEqual(self.turn("turn-newer")[1]["final_text"], "I am waiting for your yes.")
        self.assertEqual(self.heavy_jobs(), [])
        self.sql("DELETE FROM public.approvals WHERE company_id = %s AND approval_id = 'apr_newer'", self.company)
        StandInModel.script[:] = [("page__build", inputs)]  # the control: only that was in the way
        self.assertTrue(self.turn("turn-control")[1]["long_job_id"])

    def test_a_command_the_engine_refused_before_the_yes_is_done_when_the_same_turn_sends_it_again(self):
        from engine.host.compose import EngineBridge
        from ufa.campaign.commands.dispatcher import target_of
        from ufa.core.contracts import tables
        run_id = self.start()
        inputs = tables.actions()["records.write"]["example"]["inputs"]

        def send():  # each time as a turn that is taken up again: the same turn, the same command
            bridge = EngineBridge(self.command.make_dispatcher(company_id=self.company),
                                  {"company_id": self.company, "chat_id": "chat-1", "turn_id": "turn-again", "run_id": run_id})
            return bridge.run_command("records.write", inputs, origin={"door": "app", "ref": "studio:chat-1"})
        refused = send()
        self.assertEqual((refused["state"], refused["failure_code"]), ("refused", "not_authorized"), refused)
        again = send()  # no yes yet: nothing is done, and the answer is the same
        self.assertEqual({**again, **{key: refused[key] for key in ("command_id", "request_key", "observed_at")}}, refused)
        self.page_yes(run_id, "apr_records", kind="automation_write", action="records.write", object=target_of("records.write", run_id, inputs))
        self.assertNotEqual(send()["failure_code"], "not_authorized")

    def test_only_the_rows_the_command_began_itself_are_taken_back(self):
        run_id = self.start()
        page = self.save_page(run_id)
        dispatcher = self.command.make_dispatcher(company_id=self.company)
        from ufa.core.contracts import tables
        inputs = {"page_key": "solo", "version": "A", "revision": 1, "with_look": False, "look_only": False}
        other = self.engine_command(run_id, "page.check", inputs, page, "someone-else")
        self.assertIsNone(self.store.begin_command(other))  # another request that is still at work
        dispatcher.hand_over(self.company, run_id, next(iter(tables.steps())), "page.check", inputs, doer="agent")

        result = self.ask(self.engine_command(run_id, "campaign.go", {}, run_id, "go-1", kind="campaign"))
        self.assertEqual(result["state"], "running", result)
        self.assertEqual([key for key, state in self.commands() if state is None], ["someone-else"])
        self.assertEqual([(job["state"], job["runner"]) for job in self.store.jobs(self.company, run_id)], [("queued", None)])

        done, answer = self.sandbox(run_id, self.heavy_jobs()[0][1]["command"])
        self.assertEqual((answer["action"], answer["failure_code"]), ("campaign.go", "missing_prerequisite"), done.stderr)

    def test_the_write_gate_reads_the_cloud_yes(self):
        from ufa.core.contracts.interfaces import NotAuthorized
        run_id = self.start()
        soon = (datetime.now(timezone.utc) + timedelta(days=1)).strftime("%Y-%m-%dT%H:%M:%SZ")
        request = {"kind": "automation_write", "action": "form.build", "object": {"kind": "form", "id": "form-1"}, "plan": "Build the form.",
                   "audience": "Solo owners", "amount": None, "expires_at": soon, "undo": "The form can be taken away."}
        self.sql("INSERT INTO public.approvals (company_id, approval_id, location_id, run_id, request, status, decided_by, decided_at, decided_in) "
                 "VALUES (%s, 'apr_form', 'location-a', %s, %s::jsonb, 'approved', %s::jsonb, now(), 'app')",
                 self.company, run_id, json.dumps(request), json.dumps({"kind": "owner", "id": "owner-1"}))
        gate = self.command.make_dispatcher(company_id=self.company).engine.authority.approvals
        yes = gate.read_for_write_gate(self.company, run_id, "apr_form")
        self.assertEqual((yes["approval_id"], yes["action"], yes["object_key"], len(yes["plan_sha256"])), ("apr_form", "form.build", "form-1", 64))
        for wrong in ((self.company, "run-other", "apr_form"), (self.company, run_id, "apr_none")):
            with self.assertRaises(NotAuthorized):
                gate.read_for_write_gate(*wrong)

    def test_a_yes_that_was_carried_out_is_not_handed_to_skill_6_again(self):
        from ufa.core.contracts.interfaces import NotAuthorized
        run_id = self.start()
        soon = (datetime.now(timezone.utc) + timedelta(days=1)).strftime("%Y-%m-%dT%H:%M:%SZ")
        request = {"kind": "publish", "action": "page.publish", "object": {"kind": "page", "id": f"{run_id}:solo:A", "revision": 1},
                   "plan": "Put the page live.", "audience": "Solo owners", "amount": None, "expires_at": soon, "undo": "It can be put back."}
        self.sql("INSERT INTO public.approvals (company_id, approval_id, location_id, run_id, request, status, decided_by, decided_at, decided_in, publish_detail) "
                 "VALUES (%s, 'apr_page_yes', 'location-a', %s, %s::jsonb, 'approved', %s::jsonb, now(), 'app', %s::jsonb)",
                 self.company, run_id, json.dumps(request), json.dumps({"kind": "owner", "id": "owner-1"}), json.dumps(self.publish_detail(run_id)))
        gate = self.command.make_dispatcher(company_id=self.company).engine.authority.approvals

        def ran(action, state, key):
            command = {"action": action, "approval_refs": ["apr_page_yes"]}
            self.sql("INSERT INTO ufa.commands (client_id, request_key, seq, run_id, digest, command_text, result_state, result_text) "
                     "VALUES (%s, %s, %s, %s, 'x', %s, %s, '{}')", self.company, key, 900 + len(self.commands()), run_id, json.dumps(command), state)

        ran("page.publish", "refused", "try-1")
        ran("page.install", "done", "step-1")
        self.assertEqual(gate.copy_for_publish_gate(self.company, run_id, "apr_page_yes", ["page-1"])["approval_ref"], "apr_page_yes")
        ran("page.publish", "done", "try-2")
        with self.assertRaises(NotAuthorized):
            gate.copy_for_publish_gate(self.company, run_id, "apr_page_yes", ["page-1"])

    def test_the_keepers_tick_runs_the_timed_work_of_one_company(self):
        self.start()
        first, self.company = self.company, str(uuid.uuid4())
        self.assertEqual(self.tick(self.company), {"ok": True, "summary": None})  # nothing connected yet, so nothing is due
        self.sql("INSERT INTO public.companies (company_id, company_name) VALUES (%s, 'Second Company')", self.company)
        self.store = self.command.make_dispatcher(company_id=self.company).store
        from ufa.core.contracts import contract_tests
        self.store.put("binding", contract_tests.example("binding", client_id=self.company))
        run_id = self.start()

        def kept(company):
            return self.sql("SELECT (SELECT count(*) FROM ufa.records WHERE client_id = %s), (SELECT count(*) FROM ufa.events WHERE client_id = %s)",
                            company, company)
        untouched = kept(first)
        self.assertEqual(self.tick(self.company)["ok"], True)  # the first tick makes the schedule
        self.sql("UPDATE ufa.records SET text = regexp_replace(text, '(\"next_due_at\": ?\")[^\"]*', '\\12020-01-01T00:00:00Z', 'g') "
                 "WHERE client_id = %s AND kind = 'schedule'", self.company)
        ran = self.tick(self.company)["summary"]["ran"]
        self.assertTrue(any(line.startswith(f"health_check {run_id}: ") and "failed" not in line for line in ran), ran)
        self.assertEqual(kept(first), untouched)
        self.assertEqual(self.heavy_jobs(), [])

    def tick(self, company):
        status, answer = post(self.address, {"op": "command", "company_id": company, "command": {
            "client_id": company, "action": "engine.tick", "inputs": {"period_key": "2026-12-23"}}})
        self.assertEqual(status, 200, answer)
        return answer

    def ask(self, command):
        status, result = post(self.address, {"op": "command", "company_id": self.company, "command": command})
        self.assertEqual(status, 200, result)
        return result

    def heavy_jobs(self):
        return self.sql("SELECT id::text, payload FROM public.jobs WHERE company_id = %s AND kind = 'heavy' ORDER BY created_at", self.company)

    def approved_page(self, run_id):
        """The saved page as Skill 6 leaves it once it is installed and its look has passed."""
        from ufa.core.contracts import contract_tests, records
        page = self.save_page(run_id)
        self.store.put("skill06_current", records.new(
            "stored_record", client_id=self.company, workspace_id="workspace-a", location_id="location-a", run_id=run_id, kind="skill06_current",
            record_id=page, revision=1, body={"page_key": "solo", "version": "A", "page_revision": 1, "page_id": "page-1", "funnel_name": "Solo",
                                              "preview_address": "https://www.example.com/solo", "blocks": [{"receipt": "receipts/one.json", "marker": "Start today"}],
                                              "order_ok": True, "look_passed": True}))
        self.store.put("destination", contract_tests.example("destination", client_id=self.company, run_id=run_id))
        return page

    def sandbox(self, run_id, argv):
        """The run folder is the working folder, and the engine's own run entry answers on the cloud store."""
        self.assertEqual(argv[:3], ["python3", "-m", "engine.host.compose"])
        with tempfile.TemporaryDirectory() as folder:
            for (company, run, path), content in self.files.kept.items():
                if (company, run) == (self.company, run_id):
                    (Path(folder) / path).parent.mkdir(parents=True, exist_ok=True)
                    (Path(folder) / path).write_bytes(content)
            engine = self.root / "apps/web/api/_engine"
            # As the keeper does it: the job runs, and the sandbox holds that job's own login, never the shared worker.
            job_id = self.sql("UPDATE public.jobs SET state = 'running', attempts = 1 WHERE company_id = %s AND kind = 'heavy' AND id = "
                              "(SELECT id FROM public.jobs WHERE company_id = %s AND kind = 'heavy' ORDER BY created_at LIMIT 1) RETURNING id",
                              self.company, self.company)[0][0]
            login = job_login.open_login(ADMIN, job_id)
            self.addCleanup(self.sql, "SELECT public.app_close_job_logins(%s)", login.name)
            done = subprocess.run([sys.executable, *argv[1:]], cwd=folder, capture_output=True, text=True, timeout=120, env={
                **os.environ, "PYTHONPATH": os.pathsep.join([str(engine), os.environ.get("PYTHONPATH", "")]),
                "UFA_PACK_ROOT": str(engine / "pack"), "UFA_WORKER_DB_URL": login.dsn})
        return done, json.loads(done.stdout)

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

    def test_abilities_are_the_companys_own_and_come_with_the_pack_skills(self):
        def abilities(company):
            status, answer = post(self.address, {"op": "abilities", "company_id": company})
            self.assertEqual(status, 200, answer)
            return answer
        self.start()
        answer = abilities(self.company)
        self.assertEqual(answer["capability_report"]["client_id"], self.company)
        self.assertIn("page.build", [entry["operation"] for entry in answer["capability_report"]["operations"]])
        self.assertIs(answer["design_linked"], False)
        folders = {skill["skill"]: skill["ready"] for skill in answer["pack_skills"]}
        self.assertLessEqual({"06-ghl-install-pages", "71-blackceo-signature-page"}, set(folders))
        self.assertEqual(set(folders.values()), {True})
        self.assertIsNone(abilities(str(uuid.uuid4()))["capability_report"])  # nothing is connected there
        self.assertEqual(self.heavy_jobs(), [])  # a read starts no job

    def test_connect_keeps_the_one_account_convert_and_flow_confirmed_and_a_campaign_starts_on_it(self):
        other, self.company = self.company, str(uuid.uuid4())
        self.sql("INSERT INTO public.companies (company_id, company_name) VALUES (%s, 'New Company')", self.company)
        self.store = self.command.make_dispatcher(company_id=self.company).store
        theirs = self.sql("SELECT text FROM ufa.records WHERE client_id = %s ORDER BY seq", other)
        StandInModel.script[:] = [("campaign__start", {"goal": "Sign up solo owners"}), "Your account is not connected."]
        self.turn()
        self.assertEqual(self.store.find(self.company, "campaign"), [])  # nothing starts before the account is known

        def connect(company=self.company, **account):
            return post(self.address, {"op": "connect", "company_id": company, "account": account})

        first = {"location_id": "loc-new", "location_name": " New  Company ", "domain": "https://www.Example.com/", "timezone": "US/Eastern",
                 "currency": None}
        for bad in ({}, {"location_id": 7}, {"location_id": "two words"}):
            self.assertEqual(connect(**bad)[0], 400)
        self.assertEqual(connect(**first), (200, {"state": "done", "binding_id": "binding-loc-new", "revision": 1}))
        [kept] = self.store.find(self.company, "binding")
        self.assertEqual({name: kept[name] for name in ("client_id", "workspace_id", "location_id", "location_name", "domain", "timezone", "currency",
                                                        "ad_account_id")},
                         {"client_id": self.company, "workspace_id": self.company, "location_id": "loc-new", "location_name": "New Company",
                          "domain": "www.example.com", "timezone": "US/Eastern", "currency": "USD", "ad_account_id": None})
        self.assertIn("page.install", kept["permitted_operations"])
        StandInModel.script[:] = [("campaign__start", {"goal": "Sign up solo owners"}), "Your campaign has started."]
        self.turn("turn-2")
        [campaign] = self.store.find(self.company, "campaign")
        self.assertEqual(campaign["location_id"], "loc-new")

        # The same account again brings the record up to date; what Convert & Flow leaves out or says badly stays as it was.
        self.assertEqual(connect(location_id="loc-new", location_name="New Name", timezone="not a zone")[1]["revision"], 2)
        [kept] = self.store.find(self.company, "binding")
        self.assertEqual((kept["location_name"], kept["domain"], kept["timezone"]), ("New Name", "www.example.com", "US/Eastern"))
        status, answer = connect(location_id="loc-other", location_name="Other")
        self.assertEqual((status, answer["state"]), (200, "refused"), answer)
        self.assertIn("New Name", answer["message"])
        self.assertEqual(self.store.find(self.company, "binding"), [kept])
        self.assertEqual(self.sql("SELECT text FROM ufa.records WHERE client_id = %s ORDER BY seq", other), theirs)

    def test_test_model_asks_the_connection_one_question(self):
        connection = {"connection_id": "conn-1", "connection_name": "Stand-in", "kind": "9router_style",
                      "address": self.model_address, "key_name": "MODEL_KEY", "model": "stand-in-model"}
        StandInModel.script[:] = [("check_connection", {"status": "ok"})]
        ask = {"op": "test_model", "company_id": self.company, "connection": connection, "secret": "stand-in"}
        proof = post(self.address, ask)[1]
        self.assertTrue(proof["passed"])
        self.assertIn("not proven for pages yet", proof["reason"])
        StandInModel.script[:] = ["I would rather not."]
        self.assertFalse(post(self.address, ask)[1]["passed"])


if __name__ == "__main__":
    unittest.main()
