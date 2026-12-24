"""FA-5 bridge tests: a pack approval.ask writes the one Funnel Studio approval record.

Standard library only: an in-memory sqlite stand-in for public.approvals sits
behind the worker connection the bridge opens through the host, so no network,
no PostgreSQL and no pack are needed.  The pack's own Result/Command checks run
when the pack happens to be importable.
"""
from __future__ import annotations

import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parents[3]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from engine.api import command as command_entry  # noqa: E402
from engine.host.approvals import (  # noqa: E402
    ApprovalError,
    CloudApprovalsModule,
    SupabaseApprovalStore,
    cloud_approvals_module,
)
from engine.host.approvals.bridge import StoredPublishPages, _split  # noqa: E402
from engine.host.approvals.records import approval_display  # noqa: E402
from engine.host.conductor import Conductor, MemoryTurnStateStore  # noqa: E402
from engine.host.store_conn import CloudStoreHost  # noqa: E402

COMPANY_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
COMPANY_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
LOCATION = "location_demo"
RUN = "run_demo_1"
WORKSPACE = "workspace_demo"
OWNER = "owner_demo_a"
T0 = datetime(2026, 12, 23, 12, 0, 0, tzinfo=timezone.utc)


class Clock:
    def __init__(self, moment=T0):
        self.moment = moment

    def __call__(self):
        return self.moment


def plan_request(**patch):
    request = {
        "kind": "plan_build",
        "action": "campaign.build",
        "object": {"kind": "campaign", "id": RUN},
        "plan": "Build the campaign for solo owners.",
        "audience": "Solo owners",
        "amount": None,
        "expires_at": "2026-12-23T14:30:00Z",
        "undo": "No page has gone live; the draft stays as it is.",
    }
    request.update(patch)
    return request


def engine_command(action="approval.ask", request=None, *, request_key="request_demo_1", command_id="command_demo_1",
                   client_id=COMPANY_A, principal=None, source_channel="chat"):
    command = {
        "schema_version": "1.0",
        "client_id": client_id,
        "workspace_id": WORKSPACE,
        "location_id": LOCATION,
        "run_id": RUN,
        "command_id": command_id,
        "request_key": request_key,
        "source_channel": source_channel,
        "principal": principal or {"kind": "agent", "id": "agent_demo"},
        "binding_id": "binding_demo",
        "action": action,
        "target": {"kind": "campaign", "id": RUN},
        "expected_revision": 0,
        "inputs": {"request": request or plan_request()},
        "approval_refs": [],
        "origin": {"door": "app", "ref": "studio:chat_demo_1"},
    }
    return command


class FakeStudioStore:
    """The engine store's find, events and emit: an event id is stored once."""

    def __init__(self, stored=()):
        self.stored, self.emitted = list(stored), []

    def find(self, client_id, kind, *, run_id=None):
        return [r for r in self.stored if (r["client_id"], r["kind"], r["run_id"]) == (client_id, kind, run_id)]

    def get(self, client_id, kind, record_id, *, revision=None):
        found = [r for r in self.stored if (r["client_id"], r["kind"], r["record_id"]) == (client_id, kind, record_id)
                 and revision in (None, r["revision"])]
        return max(found, key=lambda r: r["revision"]) if found else None

    def events(self, client_id, run_id, *, after=None):
        return [e for e in self.emitted if (e["client_id"], e["run_id"]) == (client_id, run_id)]

    def emit(self, event):
        assert all(known["event_id"] != event["event_id"] for known in self.emitted)
        self.emitted.append(event)
        return event


def stored_record(kind, version, body, *, location_id=LOCATION, page="solo", suffix=""):
    return {"client_id": COMPANY_A, "location_id": location_id, "run_id": RUN, "kind": kind,
            "record_id": f"{RUN}:{page}:{version}{suffix}", "revision": 1,
            "body": {"page_key": page, "version": version, **body}}


def destination(address, destination_id="destination-1", location_id=LOCATION):
    """Where the page lives (ufa/core/contracts/schemas/destination.json): a record with no body."""
    return {"client_id": COMPANY_A, "location_id": location_id, "run_id": RUN, "kind": "destination", "revision": 1,
            "destination_id": destination_id, "pages": [{"page_key": "solo", "address": address, "state": "draft"},
                                                        {"page_key": "other", "address": "https://www.example.com/other"}]}


def publication_records():
    """The same stored page as publicationRows() in apps/web/tests/unit/approvals.test.ts."""
    checks = [{"check_name": "Page checks", "passed": True, "detail": None}]
    current = {"funnel_name": "Solo owners page", "preview_address": "https://app.example.com/preview/page_a", "pictures": []}
    return [
        stored_record("page_revision", "A", {
            "pictures": [{"view": "phone", "media_id": "media_page_a_phone"}, {"view": "desktop", "file": "media_page_a_desktop"}],
            "look_receipt": {"status": "passed", "round": 1, "failing_lines": [], "automatic_fails": []},
            "measured_checks": checks,
        }),
        stored_record("page_revision", "B", {
            "pictures": [{"view": "phone", "file": "media_page_b_phone"}, {"view": "desktop", "file": "media_page_b_desktop"}],
            "look_receipt": {"status": "passed", "round": 2, "automatic_fails": [],
                             "failing_lines": ["Second look passed after one repair."]},
            "measured_checks": checks,
        }),
        stored_record("skill06_current", "A", current),
        stored_record("skill06_current", "B", current),
        stored_record("skill06_current", "A", current, location_id="location_other", page="other"),
        stored_record("page_revision", "A", {}, page="not_installed"),
        destination("https://www.example.com/solo"),
    ]


def expected_page():
    """expectedPublicationPage() in apps/web/tests/unit/approvals.test.ts."""
    checks = [{"check_name": "Page checks", "passed": True, "detail": None}]
    return {
        "page_id": f"{RUN}:solo", "page_name": "Solo owners page", "address": "https://www.example.com/solo", "split": None,
        "versions": [
            {"version": "A", "version_name": "Version A", "look": "passed", "look_lines": [],
             "narrow_picture_ref": "media_page_a_phone", "wide_picture_ref": "media_page_a_desktop", "measured_checks": checks},
            {"version": "B", "version_name": "Version B", "look": "round 2 of 3",
             "look_lines": ["Second look passed after one repair."],
             "narrow_picture_ref": "media_page_b_phone", "wide_picture_ref": "media_page_b_desktop", "measured_checks": checks},
        ],
    }


class StoredPublishPagesTests(unittest.TestCase):
    def test_the_installed_revision_is_shown_with_the_engines_kept_pictures_and_page_checks(self):
        """The same records and the same answer as the SEEIT test in apps/web/tests/unit/approvals.test.ts."""
        page = f"{RUN}:solo:A"

        def files(name):
            return [{"view": view, "file": f"runs/{COMPANY_A}/{RUN}/solo/{name}-{view}.png"} for view in ("phone", "desktop")]

        def looked(status):
            return {"status": status, "round": 1, "failing_lines": [], "automatic_fails": []}

        checks = [{"check_name": "Page check", "passed": True, "detail": None},
                  {"check_name": "Measured design check", "passed": False, "detail": "the button is 40 pixels high"}]

        def shown(live):
            draft = {**stored_record("page_revision", "A", {"pictures": files("r4"), "look_receipt": looked("failed")}), "revision": 4}
            built = {**stored_record("page_revision", "A", {"pictures": files("r3"), "look_receipt": looked("passed")}), "revision": 3}
            store = FakeStudioStore([
                built, draft,
                stored_record("page_checks", "A", {"revision": 3, "measured_checks": checks}, suffix=":r3"),
                stored_record("page_checks", "A", {"revision": 4, "measured_checks": []}, suffix=":r4"),
                stored_record("skill06_current", "A", {"page_revision": 3, "funnel_name": "Solo owners page",
                                                       "preview_address": "https://www.example.com/solo", "pictures": live}),
            ])
            return StoredPublishPages(lambda: store).load_publish_pages(COMPANY_A, LOCATION, RUN)[0]["versions"][0]

        version = shown(files("live-A-r3"))
        self.assertEqual(version["look"], "passed")
        self.assertEqual(version["narrow_picture_ref"], f"{page}:r3:live_phone")
        self.assertEqual(version["wide_picture_ref"], f"{page}:r3:live_desktop")
        self.assertEqual(version["measured_checks"], checks)
        self.assertEqual(shown([])["wide_picture_ref"], f"{page}:r3:desktop")


class TheSplitAfterTheRealFinishCode(unittest.TestCase):
    """F107-A4: finish_records.json holds what the pack's own split and finish code leave in the store after each
    ending (finish_records.py runs that code). The same file is read in apps/web/tests/unit/approvals.test.ts."""
    HERE = Path(__file__).resolve().parent
    KEPT = json.loads((HERE / "finish_records.json").read_text(encoding="utf-8"))
    ENGINE_SOURCE = os.environ.get("UFA_ENGINE_SOURCE")
    READS = {
        "running": "Running now: version A gets 50 percent, version B gets 50 percent",
        "stopped": None,
        "not settled": "Not settled: a finish of this test was begun and is not confirmed, so the split may be running "
                       "or stopped; read the live page",
    }

    def test_every_ending_of_a_finish_reads_as_running_stopped_or_not_settled(self):
        kept = self.KEPT
        self.assertEqual({case["reads"] for case in kept["cases"]}, set(self.READS))
        for case in kept["cases"]:
            with self.subTest(case["name"]):
                store = FakeStudioStore([{**row["record"], "kind": row["kind"]} for row in case["records"]])
                # A begun command with no result of another action and of another test sits beside each and must change nothing.
                others = [{"result_text": None, "command_text": row["command_text"].replace(*swap)} for row in case["commands"]
                          for swap in (('"action":"split.finish"', '"action":"split.start"'),
                                       ('"experiment_id":"experiment-1"', '"experiment_id":"experiment-9"'))]
                split = _split(store, kept["company_id"], kept["location_id"], kept["run_id"], kept["page_key"],
                               case["commands"] + others)
                self.assertEqual(split, self.READS[case["reads"]])

    @unittest.skipUnless(ENGINE_SOURCE, "needs the engine's own source and tests (UFA_ENGINE_SOURCE)")
    def test_the_kept_records_are_what_the_real_finish_code_writes(self):
        made = subprocess.run(
            [sys.executable, str(self.HERE / "finish_records.py"), self.ENGINE_SOURCE, self.KEPT["engine_commit"]],
            capture_output=True, text=True, env={**os.environ, "PYTHONDONTWRITEBYTECODE": "1"})
        self.assertEqual(made.returncode, 0, made.stderr[-2000:])
        self.assertEqual(json.loads(made.stdout), self.KEPT)


class FakeApprovalError(Exception):
    pass


class FakeApprovalUniqueViolation(FakeApprovalError):
    sqlstate = "23505"


class _FakeCursor:
    def __init__(self, rows):
        self._rows = list(rows)

    def fetchone(self):
        return self._rows[0] if self._rows else None

    def fetchall(self):
        return list(self._rows)


def _translate(sql):
    text = sql.replace("public.approvals", "approvals").replace("public.approval_queue", "approval_queue")
    for cast in ("::uuid", "::jsonb", "::timestamptz"):
        text = text.replace("%s" + cast, "?")
    return text.replace("%s", "?")


class FakeApprovalConnection:
    """SQLite public.approvals behind the store's SQL, with the worker's company wall simulated."""

    def __init__(self, database, company_id):
        self.database = database
        self.company_id = company_id
        self.closed = False
        self._raw = sqlite3.connect(database.uri, uri=True, isolation_level=None, timeout=10)

    def execute(self, sql, params=()):
        if self.closed:
            raise FakeApprovalError("the connection is closed")
        self.database.statements.append(sql)
        values = tuple(params or ())
        if sql.lower().startswith("insert into public.approvals"):
            if not values or values[0] != self.company_id:
                raise FakeApprovalError("new row violates row-level security policy for table approvals")
        try:
            cursor = self._raw.execute(_translate(sql), values)
        except sqlite3.IntegrityError as exc:
            raise FakeApprovalUniqueViolation(str(exc)) from None
        except sqlite3.Error as exc:
            raise FakeApprovalError(str(exc)) from None
        if cursor.description is None:
            return _FakeCursor([])
        names = [column[0] for column in cursor.description]
        rows = []
        for row in cursor.fetchall():
            item = dict(zip(names, row))
            if str(item.get("company_id", item.get("client_id"))) == self.company_id:
                rows.append(item)
        return _FakeCursor(rows)

    def close(self):
        if not self.closed:
            self.closed = True
            self._raw.close()


class FakeApprovalDatabase:
    _count = 0

    def __init__(self):
        type(self)._count += 1
        self.uri = f"file:ufa_approvals_{id(self)}_{self._count}?mode=memory&cache=shared"
        self.statements = []
        self.anchor = sqlite3.connect(self.uri, uri=True, isolation_level=None)
        self.anchor.execute(
            "CREATE TABLE approvals ("
            "id INTEGER PRIMARY KEY AUTOINCREMENT, company_id TEXT NOT NULL, approval_id TEXT NOT NULL, "
            "location_id TEXT NOT NULL, run_id TEXT NOT NULL, request TEXT NOT NULL, status TEXT NOT NULL, "
            "decided_by TEXT, decided_at TEXT, decided_in TEXT, publish_detail TEXT, "
            "created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')), "
            "UNIQUE (company_id, approval_id))"
        )
        # The engine store's own command log (ufa/core/store/dialect.py), which the publish detail reads split.finish from.
        self.anchor.execute(
            "CREATE TABLE commands (client_id TEXT NOT NULL, request_key TEXT NOT NULL, seq INTEGER NOT NULL, "
            "run_id TEXT NOT NULL, digest TEXT NOT NULL, command_text TEXT NOT NULL, result_state TEXT, result_text TEXT, "
            "PRIMARY KEY (client_id, request_key))"
        )
        self.anchor.execute(
            "CREATE VIEW approval_queue AS SELECT id, company_id, approval_id, location_id, run_id, request, "
            "status, created_at FROM approvals WHERE status = 'pending'"
        )

    def rows(self, company_id=COMPANY_A):
        cursor = self.anchor.execute(
            "SELECT * FROM approvals WHERE company_id = ? ORDER BY approval_id", (company_id,)
        )
        names = [column[0] for column in cursor.description]
        return [dict(zip(names, row)) for row in cursor.fetchall()]

    def close(self):
        self.anchor.close()


class FakeApprovalHost:
    def __init__(self, database, company_id=COMPANY_A):
        self.database = database
        self.company_id = company_id
        self.connections = []

    def store_connection(self):
        connection = FakeApprovalConnection(self.database, self.company_id)
        self.connections.append(connection)
        return connection


class FakePackApprovals:
    """The box's CC-child approvals adapter: in the cloud build it must never be reached."""

    module = "approvals"

    def __init__(self):
        self.handled = []

    def handle(self, command):
        self.handled.append(command)
        raise AssertionError("the CC-child approvals adapter handled approval.ask in the cloud build")

    def read(self, client_id, approval_id):
        raise AssertionError("the CC-child approvals adapter read an approval in the cloud build")

    def read_for_write_gate(self, client_id, run_id, approval_id):
        raise AssertionError("the CC-child approvals adapter read an approval in the cloud build")

    def copy_for_publish_gate(self, client_id, run_id, approval_id, page_ids):
        return {"delegated": approval_id}


class BridgeTestCase(unittest.TestCase):
    def setUp(self):
        self.database = FakeApprovalDatabase()
        self.addCleanup(self.database.close)
        self.host = FakeApprovalHost(self.database, COMPANY_A)
        self.clock = Clock()
        self.module = cloud_approvals_module(self.host, now=self.clock)

    def stored_approvals(self):
        return self.database.rows(COMPANY_A)


class TestEngineApprovalAskCreatesFsRecord(BridgeTestCase):
    def test_approval_ask_writes_one_pending_public_approvals_row_and_reads_back(self):
        self.assertIsInstance(self.module, CloudApprovalsModule)
        result = self.module.handle(engine_command(request=plan_request()))
        self.assertEqual(result["state"], "done")
        self.assertEqual(result["action"], "approval.ask")
        self.assertEqual(set(result["details"]), {"approval_id", "status"})
        approval_id = result["details"]["approval_id"]
        self.assertEqual(result["details"]["status"], "pending")
        self.assertTrue(approval_id.startswith("apr_"))
        self.assertEqual(result["object_refs"], [{"kind": "approval", "id": approval_id}])

        rows = self.stored_approvals()
        self.assertEqual(len(rows), 1)
        row = rows[0]
        self.assertEqual((row["company_id"], row["approval_id"], row["location_id"], row["run_id"]),
                         (COMPANY_A, approval_id, LOCATION, RUN))
        self.assertEqual((row["status"], row["decided_by"], row["decided_at"], row["decided_in"], row["publish_detail"]),
                         ("pending", None, None, None, None))
        self.assertEqual(json.loads(row["request"]), plan_request())
        self.assertRegex(row["created_at"], r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$")

        # The engine reads the frozen approval shape (client_id, no company_id or publish_detail).
        engine_approval = self.module.read(COMPANY_A, approval_id)
        self.assertEqual(engine_approval["approval_id"], approval_id)
        self.assertEqual(engine_approval["client_id"], COMPANY_A)
        self.assertEqual(engine_approval["status"], "pending")
        self.assertEqual(engine_approval["request"], plan_request())
        self.assertNotIn("company_id", engine_approval)
        self.assertNotIn("publish_detail", engine_approval)
        self.assertEqual(self.module.approvals.waiting_on_you(COMPANY_A)[0]["approval_id"], approval_id)
        self.assertEqual(self.module.approvals.list_all(COMPANY_A)[0]["approval_id"], approval_id)
        self.assertIsNone(self.module.read(COMPANY_B, approval_id))
        self.assertTrue(any("INSERT INTO public.approvals" in sql for sql in self.database.statements))
        self.assertTrue(all(connection.closed for connection in self.host.connections))

    def test_the_same_request_key_makes_one_record_and_changed_content_is_a_conflict(self):
        first = self.module.handle(engine_command(request=plan_request(), request_key="request_same"))
        again = self.module.handle(engine_command(request=plan_request(), request_key="request_same",
                                                  command_id="command_demo_2"))
        self.assertEqual(again["state"], "done")
        self.assertEqual(again["details"], first["details"])
        self.assertEqual(len(self.stored_approvals()), 1)

        other = self.module.handle(engine_command(request=plan_request(), request_key="request_other",
                                                  command_id="command_demo_3"))
        self.assertEqual(other["state"], "done")
        self.assertNotEqual(other["details"]["approval_id"], first["details"]["approval_id"])
        self.assertEqual(len(self.stored_approvals()), 2)

        conflict = self.module.handle(engine_command(
            request=plan_request(plan="A different plan under the same request key."),
            request_key="request_same", command_id="command_demo_4",
        ))
        self.assertEqual(conflict["state"], "refused")
        self.assertEqual(conflict["failure_code"], "conflict")
        self.assertEqual(len(self.stored_approvals()), 2)

    def test_an_expired_or_bad_request_is_refused_and_writes_nothing(self):
        expired = self.module.handle(engine_command(
            request=plan_request(expires_at="2026-12-23T11:59:59Z"), request_key="request_expired",
        ))
        self.assertEqual((expired["state"], expired["failure_code"]), ("refused", "invalid_input"))
        bad = self.module.handle(engine_command(
            request=plan_request(kind="publish"), request_key="request_publish_no_detail",
        ))
        self.assertEqual((bad["state"], bad["failure_code"]), ("refused", "missing_prerequisite"))
        self.assertEqual(self.stored_approvals(), [])

    def test_the_engine_module_never_decides_and_the_worker_store_refuses_a_decision(self):
        self.assertFalse(hasattr(self.module, "decide"))
        store = SupabaseApprovalStore(self.host)
        with self.assertRaises(ApprovalError) as caught:
            store.decide(COMPANY_A, "approval_demo_1", "approved", {"kind": "owner", "id": OWNER},
                         "2026-12-23T12:00:00Z", "app")
        self.assertEqual((caught.exception.code, caught.exception.status), ("not_allowed", 403))

    def test_a_blank_client_read_raises_like_the_engines_approval_interface(self):
        with self.assertRaises(Exception):
            self.module.read("", "approval_demo_1")


class TestEngineAskWithTheEngineStore(BridgeTestCase):
    def setUp(self):
        super().setUp()
        self.store = FakeStudioStore(publication_records())
        self.module = cloud_approvals_module(self.host, store=lambda: self.store, now=self.clock)

    def test_an_ask_emits_one_approval_event_in_the_chat_it_came_from(self):
        first = self.module.handle(engine_command())
        self.clock.moment = T0 + timedelta(minutes=5)
        again = self.module.handle(engine_command(command_id="command_demo_2"))
        self.assertEqual(again["details"], first["details"])
        self.assertEqual(len(self.store.emitted), 1)
        event = self.store.emitted[0]
        self.assertEqual(event["event_type"], "approval")
        self.assertEqual((event["client_id"], event["workspace_id"], event["location_id"], event["run_id"]),
                         (COMPANY_A, WORKSPACE, LOCATION, RUN))
        self.assertEqual(event["origin"], {"door": "app", "ref": "studio:chat_demo_1"})
        self.assertEqual(event["body"]["approval"]["approval_id"], first["details"]["approval_id"])
        self.assertEqual(event["body"]["approval"]["status"], "pending")

    def test_a_refused_ask_emits_nothing(self):
        refused = self.module.handle(engine_command(request=plan_request(expires_at="2026-12-23T11:59:59Z")))
        self.assertEqual(refused["state"], "refused")
        self.assertEqual(self.store.emitted, [])

    def test_a_publish_ask_shows_the_stored_pages(self):
        page = {"kind": "page", "id": f"{RUN}:solo:A"}
        result = self.module.handle(engine_command(request=plan_request(kind="publish", object=page)))
        self.assertEqual(result["state"], "done")
        self.assertEqual(json.loads(self.stored_approvals()[0]["publish_detail"]), {"pages": [expected_page()]})
        self.assertEqual(self.store.emitted[0]["body"]["approval"]["publish_detail"], {"pages": [expected_page()]})

    def test_a_publish_ask_shows_the_split_the_engine_stored_for_that_page(self):
        """The same cases as 'a publish approval shows the split' in apps/web/tests/unit/approvals.test.ts."""
        def experiment(state, page="solo"):   # ufa/core/contracts/schemas/experiment.json: a record with no body
            return {"client_id": COMPANY_A, "location_id": LOCATION, "run_id": RUN, "kind": "experiment", "revision": 1,
                    "experiment_id": "experiment-1", "state": state,
                    "route": {"destination_id": "destination-1", "page_key": page}}

        def split(kind, **body):              # the bodies ufa/experiments/native_split/split.py stores
            return {"client_id": COMPANY_A, "location_id": LOCATION, "run_id": RUN, "kind": kind, "revision": 1,
                    "record_id": f"{RUN}:experiment-1", "body": {"experiment_id": "experiment-1", **body}}

        run = split("split_run", page_key="solo", page_ids={"A": "page_a", "B": "page_b"}, allocation="even",
                    control_traffic=50, variant_traffic=50)
        finish = split("split_finish", kept="A", stopped=True, page_id="page_a")
        def begun(seq, company, campaign):    # a split.finish in the command log that was begun and has no result
            self.database.anchor.execute(
                "INSERT INTO commands VALUES (?, ?, ?, ?, 'digest', ?, NULL, NULL)",
                (company, f"request-{seq}", seq, campaign,
                 json.dumps({"action": "split.finish", "inputs": {"experiment_id": "experiment-1", "keep": "A"}},
                            sort_keys=True, separators=(",", ":"))))

        begun(1, COMPANY_B, RUN)              # another company's and another campaign's change nothing
        begun(2, COMPANY_A, "run_other")
        planned = "Test planned between version A and version B; it starts only with its own yes"
        running = "Running now: version A gets 50 percent, version B gets 50 percent"
        for name, stored, expected in (
                ("planned", [experiment("planned")], planned),
                ("running", [experiment("collecting"), run], running),
                ("analysis closed, split still on", [experiment("closed_to_analysis"), run], running),
                ("stopped", [experiment("closed_to_analysis"), run, finish], None),
                ("promoted", [experiment("verified"), run], None),
                ("another page", [experiment("collecting", "other"), run], None),
                # Last: from here on this campaign's own command log holds one.
                ("a split.finish that was begun and has no result", [experiment("collecting"), run],
                 TheSplitAfterTheRealFinishCode.READS["not settled"])):
            with self.subTest(name):
                if name.startswith("a split.finish"):
                    begun(3, COMPANY_A, RUN)
                self.store.stored = [*publication_records(), *stored]
                pages = self.module.approvals.publish_source.load_publish_pages(COMPANY_A, LOCATION, RUN)
                self.assertEqual([{**expected_page(), "split": expected}], pages)

    def test_a_publish_ask_shows_the_live_address_or_says_it_is_not_known(self):
        """The same cases as 'the live address or says it is not known' in apps/web/tests/unit/approvals.test.ts."""
        live = "https://www.example.com/solo"
        drafts = [r for r in publication_records() if r["kind"] != "destination"]
        published = stored_record("skill06_publish", "A", {"address": "https://live.example.com/solo"}, suffix=":r1")
        for name, stored, expected in (
                ("stored on the destination", [destination(live)], live),
                ("read back from an earlier publish", [destination(live), published], "https://live.example.com/solo"),
                ("a destination with no address yet", [destination(None)], None),
                ("another location", [destination(live, location_id="location_other")], None),
                ("two destinations that disagree", [destination(live), destination(live + "2", "destination-2")], None),
                ("no destination", [], None)):
            with self.subTest(name):
                self.store.stored = [*drafts, *stored]
                pages = self.module.approvals.publish_source.load_publish_pages(COMPANY_A, LOCATION, RUN)
                self.assertEqual([page["address"] for page in pages], [expected])
        page = {"kind": "page", "id": f"{RUN}:solo:A"}
        asked = self.module.handle(engine_command(request=plan_request(kind="publish", object=page)))
        self.assertEqual(asked["state"], "done")
        shown = " ".join(approval_display(self.store.emitted[0]["body"]["approval"])["goes_live"])
        self.assertIn("at a live address that is not known yet.", shown)
        self.assertNotIn("/preview/", shown)


class FakeEngineStore:
    def __init__(self, host, now):
        self.host, self.now = host, now


class FakeEngineDispatcher:
    def __init__(self, store, now, *, host=None, modules=(), **more):
        self.store, self.now, self.host = store, now, host
        self.modules = list(modules)
        self.more = dict(more)

    def module_named(self, name):
        return next((module for module in self.modules if getattr(module, "module", None) == name), None)


class TestMakeDispatcherWiring(unittest.TestCase):
    def test_make_dispatcher_installs_the_cloud_approvals_module_over_the_worker_host(self):
        outside = FakePackApprovals()
        authority = type("Authority", (), {"approvals": outside})()
        skill06 = type("Skill06", (), {"module": "skill06", "approvals": outside})()
        with mock.patch.object(command_entry, "engine_imports", return_value=(FakeEngineDispatcher, FakeEngineStore)):
            dispatcher = command_entry.make_dispatcher(
                pack_root_path="/unused", dsn="fake://worker", company_id=COMPANY_A,
                modules=[outside, skill06], now=Clock(), dispatcher_kwargs={"authority": authority},
            )
        self.assertIsInstance(dispatcher.host, CloudStoreHost)
        self.assertEqual(dispatcher.host.connector.company_id, COMPANY_A)
        self.assertFalse(dispatcher.host.connector.dynamic_company)
        bridge = dispatcher.module_named("approvals")
        self.assertIsInstance(bridge, CloudApprovalsModule)
        self.assertIs(dispatcher.modules[-1], bridge)
        self.assertIsNot(bridge, outside)
        self.assertIs(bridge.inner, outside)
        self.assertEqual(bridge.copy_for_publish_gate(COMPANY_A, RUN, "approval_demo_1", []), {"delegated": "approval_demo_1"})
        self.assertIs(authority.approvals, bridge)
        self.assertIs(skill06.approvals, bridge)
        self.assertIsInstance(bridge.approvals.store, SupabaseApprovalStore)
        self.assertIs(bridge.approvals.store.host, dispatcher.host)
        engine_store = mock.Mock(Store=FakeEngineStore)
        with mock.patch.dict(sys.modules, {"ufa": mock.Mock(), "ufa.core": mock.Mock(), "ufa.core.store": engine_store}):
            store = bridge.store()
        self.assertIs(store.host, dispatcher.host)
        self.assertIs(bridge.approvals.publish_source.store(), store)

    def test_make_dispatcher_answers_approval_ask_through_the_bridge_and_never_the_cc_child(self):
        database = FakeApprovalDatabase()
        self.addCleanup(database.close)
        host = FakeApprovalHost(database, COMPANY_A)
        outside = FakePackApprovals()
        with mock.patch.object(command_entry, "engine_imports", return_value=(FakeEngineDispatcher, FakeEngineStore)):
            dispatcher = command_entry.make_dispatcher(
                pack_root_path="/unused", host=host, modules=[outside], now=Clock(),
            )
        bridge = dispatcher.module_named("approvals")
        result = bridge.handle(engine_command(request=plan_request(), request_key="request_dispatcher"))
        self.assertEqual(result["state"], "done")
        self.assertEqual(result["details"]["status"], "pending")
        self.assertEqual(outside.handled, [])
        rows = database.rows(COMPANY_A)
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["approval_id"], result["details"]["approval_id"])

    def test_make_dispatcher_installs_the_bridge_when_no_modules_were_given(self):
        with mock.patch.object(command_entry, "engine_imports", return_value=(FakeEngineDispatcher, FakeEngineStore)):
            dispatcher = command_entry.make_dispatcher(
                pack_root_path="/unused", dsn="fake://worker", company_id=COMPANY_A, now=Clock(),
            )
        self.assertIsInstance(dispatcher.module_named("approvals"), CloudApprovalsModule)


class TestWriteGateYes(BridgeTestCase):
    """The pinned engine starts no Convert & Flow write until read_for_write_gate gives the owner's current yes."""

    ANSWERS = {"publish": "DRAFT", "reentry": "ONCE"}

    def ask(self, request):
        result = self.module.handle(engine_command(request=request))
        self.assertEqual(result["state"], "done", result)
        return result["details"]["approval_id"]

    def approve(self, approval_id):
        self.database.anchor.execute(
            "UPDATE approvals SET status = 'approved', decided_by = ?, decided_at = ?, decided_in = 'app' "
            "WHERE approval_id = ?", (json.dumps({"kind": "owner", "id": OWNER}), "2026-12-23T12:01:00Z", approval_id))

    def test_an_owners_yes_is_given_with_its_binding_and_the_follow_up_answers(self):
        request = plan_request(action="follow_up.draft", plan_answers=self.ANSWERS)
        approval_id = self.ask(request)
        self.assertEqual(self.module.read(COMPANY_A, approval_id)["request"], request)
        self.approve(approval_id)
        yes = self.module.read_for_write_gate(COMPANY_A, RUN, approval_id)
        self.assertEqual((yes["approval_id"], yes["action"], yes["object_key"], yes["scope"]),
                         (approval_id, "follow_up.draft", RUN, ["publish:DRAFT", "reentry:ONCE"]))
        self.assertRegex(yes["plan_sha256"], r"^[0-9a-f]{64}$")
        self.assertIn("Follow-up: only drafted, not switched on; one person can go through it once only.",
                      self.module.approvals.display(COMPANY_A, approval_id)["lines"])

    def test_a_long_plan_is_asked_and_shown_whole_and_one_character_more_is_refused(self):
        plan = "\U0001F642" * 2499 + "."
        approval_id = self.ask(plan_request(plan=plan))
        self.assertIn(f"Plan: {plan}", self.module.approvals.display(COMPANY_A, approval_id)["lines"])
        for patch in ({"plan": plan + "."}, {"plan": "One line.\n"}, {"audience": "x" * 301}, {"undo": "One line.\n"}):
            result = self.module.handle(engine_command(request=plan_request(**patch)))
            self.assertEqual((result["state"], result["failure_code"]), ("refused", "invalid_input"))

    def test_no_yes_an_old_yes_and_another_campaign_are_refused(self):
        approval_id = self.ask(plan_request())
        with self.assertRaisesRegex(Exception, "pending"):
            self.module.read_for_write_gate(COMPANY_A, RUN, approval_id)
        self.approve(approval_id)
        self.assertEqual(self.module.read_for_write_gate(COMPANY_A, RUN, approval_id)["scope"], [])
        for run, name in (("run_other", approval_id), (RUN, "apr_unknown")):
            with self.assertRaisesRegex(Exception, "no such approval"):
                self.module.read_for_write_gate(COMPANY_A, run, name)
        self.clock.moment = T0 + timedelta(hours=3)
        with self.assertRaisesRegex(Exception, "expired"):
            self.module.read_for_write_gate(COMPANY_A, RUN, approval_id)

    def test_follow_up_answers_are_checked_and_belong_only_to_a_plan_build(self):
        for request in (plan_request(plan_answers={"publish": "LIVE", "reentry": "ONCE"}),
                        plan_request(plan_answers={"publish": "DRAFT"}), plan_request(plan_answers=None),
                        plan_request(kind="automation_write", plan_answers=self.ANSWERS)):
            result = self.module.handle(engine_command(request=request))
            self.assertEqual((result["state"], result["failure_code"]), ("refused", "invalid_input"))
        self.assertEqual(self.stored_approvals(), [])


class FakeModel:
    def __init__(self, script):
        self.script = list(script)
        self.calls = []

    def turn(self, company_id, role, messages, tools=(), *, max_tokens=4096):
        self.calls.append({"company_id": company_id, "tools": list(tools)})
        return self.script.pop(0)


class BridgeEngine:
    """The F95 engine seam over the cloud approvals module, for one conductor turn."""

    def __init__(self, module, *, client_id=COMPANY_A, location_id=LOCATION, run_id=RUN):
        self.module = module
        self.client_id, self.location_id, self.run_id = client_id, location_id, run_id
        self.calls = []

    def registry(self):
        return [
            {
                "name": "approval.ask",
                "description": "Ask the owner for a yes",
                "input_schema": {"type": "object", "properties": {"request": {"type": "object"}}, "required": ["request"]},
            }
        ]

    def run_command(self, name, arguments, *, origin):
        self.calls.append({"name": name, "arguments": arguments, "origin": dict(origin)})
        command = engine_command(
            action=name, request=arguments["request"], request_key="request_turn_1",
            command_id="command_turn_1", client_id=self.client_id,
        )
        command["location_id"] = self.location_id
        command["run_id"] = self.run_id
        command["origin"] = dict(origin)
        return self.module.handle(command)


class TestConductorStopsOnEngineApproval(BridgeTestCase):
    def test_conductor_stops_with_the_approval_id_written_to_the_fs_record(self):
        self.assertIsInstance(self.module, CloudApprovalsModule)
        with tempfile.TemporaryDirectory() as folder:
            pack = Path(folder)
            instructions = pack / "86-ultimate-funnel-ai" / "INSTRUCTIONS.md"
            instructions.parent.mkdir(parents=True, exist_ok=True)
            instructions.write_text("# Skill 86 stand-in\n", encoding="utf-8")
            engine = BridgeEngine(self.module)
            model = FakeModel([
                {
                    "state": "done",
                    "text": "",
                    "tool_calls": [{"id": "call_1", "name": "approval.ask", "arguments": {"request": plan_request()}}],
                }
            ])
            events = []
            state_store = MemoryTurnStateStore()
            outcome = Conductor(
                model=model, engine=engine, emit=events.append, state_store=state_store, clock=self.clock,
            ).run_turn({
                "company_id": COMPANY_A,
                "chat_id": "chat_demo_1",
                "turn_id": "turn_bridge_1",
                "run_id": RUN,
                "working_mode": "do_it_for_me",
                "pack_dir": str(pack),
                "owner_message": "Build the campaign for solo owners.",
                "conversation": [],
                "notes": [],
                "max_commands": 10,
                "max_model_calls": 12,
            })

        self.assertEqual(outcome["state"], "waiting")
        self.assertEqual(outcome["waiting_on"], "approval")
        approval_id = outcome["approval_id"]
        self.assertTrue(approval_id.startswith("apr_"))
        self.assertIn("Waiting for the owner's yes", outcome["reason"])
        self.assertEqual(engine.calls[0]["origin"], {"door": "app", "ref": "studio:chat_demo_1"})
        self.assertEqual(len(model.calls), 1)
        self.assertEqual([tool["name"] for tool in model.calls[0]["tools"]], ["approval.ask"])

        state = state_store.load(f"{COMPANY_A}:turn:turn_bridge_1")
        result = state["steps"][0]["result"]
        self.assertEqual(result["state"], "done")
        self.assertEqual(result["details"], {"approval_id": approval_id, "status": "pending"})
        self.assertEqual(state["steps"][0]["name"], "approval.ask")

        rows = self.stored_approvals()
        self.assertEqual(len(rows), 1)
        self.assertEqual((rows[0]["approval_id"], rows[0]["status"], rows[0]["company_id"]),
                         (approval_id, "pending", COMPANY_A))
        self.assertEqual(json.loads(rows[0]["request"]), plan_request())
        read = self.module.read(COMPANY_A, approval_id)
        self.assertEqual((read["approval_id"], read["client_id"], read["status"]), (approval_id, COMPANY_A, "pending"))

    def test_a_decided_turn_goes_on_from_its_stored_steps_and_asks_nothing_twice(self):
        with tempfile.TemporaryDirectory() as folder:
            instructions = Path(folder) / "86-ultimate-funnel-ai" / "INSTRUCTIONS.md"
            instructions.parent.mkdir(parents=True)
            instructions.write_text("# Skill 86 stand-in\n", encoding="utf-8")
            engine, states, seen = BridgeEngine(self.module), MemoryTurnStateStore(), []
            ask = {"id": "call_1", "name": "approval.ask", "arguments": {"request": plan_request()}}

            class Model(FakeModel):
                def turn(self, company_id, role, messages, tools=(), *, max_tokens=4096):
                    seen.append(json.dumps(messages))
                    return super().turn(company_id, role, messages, tools, max_tokens=max_tokens)

            model = Model([{"state": "done", "text": "", "tool_calls": [ask]},
                           {"state": "done", "text": "It is being built.", "tool_calls": []}])
            conductor = Conductor(model=model, engine=engine, emit=lambda event: event, state_store=states, clock=self.clock)
            request = {"company_id": COMPANY_A, "chat_id": "chat_demo_1", "turn_id": "turn_bridge_2", "run_id": RUN,
                       "working_mode": "do_it_for_me", "pack_dir": folder, "owner_message": "Build it.",
                       "conversation": [], "notes": []}
            stopped = conductor.run_turn(request)
            self.assertEqual((stopped["state"], stopped["waiting_on"]), ("waiting", "approval"))

            # What decidedTurnState() in apps/web/src/lib/approvals.ts writes on the owner's yes.
            key = f"{COMPANY_A}:turn:turn_bridge_2"
            state = states.load(key)
            self.assertEqual((state["turn_id"], state["outcome"]["approval_id"]), ("turn_bridge_2", stopped["approval_id"]))
            result = state["steps"][0]["result"]
            result["message"] = "The owner said yes to campaign.build. The engine is carrying it out now."
            result["details"]["status"] = "approved"
            states.save(key, {**state, "done": False, "outcome": None})

            resumed = conductor.run_turn(request)
        self.assertEqual((resumed["state"], resumed["final_text"]), ("done", "It is being built."))
        self.assertIn("The owner said yes to campaign.build.", seen[1])
        self.assertEqual(len(engine.calls), 1)


if __name__ == "__main__":
    unittest.main()
