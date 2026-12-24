"""F95-A3, A4 and A5: the cloud connection, the pack's store tests through it, the wall, the command entry
and the pull-request check that guards a moved pin."""
from __future__ import annotations

import io
import json
import re
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

TESTS_DIR = Path(__file__).resolve().parent
REPO_ROOT = TESTS_DIR.parents[2]
for path in (str(REPO_ROOT), str(TESTS_DIR)):
    if path not in sys.path:
        sys.path.insert(0, path)

import fakepg  # noqa: E402
import standin_pack  # noqa: E402
from engine.api import command as command_entry  # noqa: E402
from engine.host.store_conn import (  # noqa: E402
    COMPANY_SETTING,
    CloudStoreConnector,
    CloudStoreError,
    Row,
    adapt_sql,
    apply_wall_policy,
    client_tables,
    install_cloud_dialect,
    wall_statements,
)
from engine.host.store_conn.cloud import CloudConnection  # noqa: E402

ENGINE_DDL = (
    "CREATE TABLE IF NOT EXISTS store_meta (meta_key TEXT PRIMARY KEY, meta_value TEXT NOT NULL)",
    "CREATE TABLE IF NOT EXISTS records (client_id TEXT NOT NULL, kind TEXT NOT NULL, record_id TEXT NOT NULL, "
    "revision INTEGER NOT NULL, seq INTEGER NOT NULL, run_id TEXT, text TEXT NOT NULL, "
    "PRIMARY KEY (client_id, kind, record_id, revision))",
    "CREATE TABLE IF NOT EXISTS commands (client_id TEXT NOT NULL, request_key TEXT NOT NULL, seq INTEGER NOT NULL, "
    "run_id TEXT NOT NULL, digest TEXT NOT NULL, command_text TEXT NOT NULL, result_state TEXT, result_text TEXT, "
    "PRIMARY KEY (client_id, request_key))",
    "CREATE TABLE IF NOT EXISTS events (client_id TEXT NOT NULL, event_id TEXT NOT NULL, run_id TEXT NOT NULL, "
    "kind TEXT NOT NULL, seq INTEGER NOT NULL, given_text TEXT NOT NULL, text TEXT NOT NULL, "
    "PRIMARY KEY (client_id, event_id))",
    "CREATE TABLE IF NOT EXISTS outbox (client_id TEXT NOT NULL, seq INTEGER NOT NULL, event_id TEXT NOT NULL, "
    "run_id TEXT NOT NULL, sent_at TEXT, PRIMARY KEY (client_id, seq))",
    "CREATE TABLE IF NOT EXISTS jobs (client_id TEXT NOT NULL, job_id TEXT NOT NULL, request_key TEXT NOT NULL, "
    "run_id TEXT NOT NULL, doer TEXT NOT NULL, state TEXT NOT NULL, runner TEXT, claimed_until TEXT, "
    "seq INTEGER NOT NULL, text TEXT NOT NULL, PRIMARY KEY (client_id, job_id), UNIQUE (client_id, request_key))",
    "CREATE TABLE IF NOT EXISTS leases (client_id TEXT NOT NULL, name TEXT NOT NULL, holder TEXT NOT NULL, "
    "epoch INTEGER NOT NULL, until TEXT NOT NULL, PRIMARY KEY (client_id, name))",
)


def _admin_fake():
    return fakepg.connect("fake://admin", autocommit=True, prepare_threshold=None)


class TestF95A3CloudConnection(unittest.TestCase):
    def setUp(self) -> None:
        fakepg.reset()

    def tearDown(self) -> None:
        fakepg.reset()

    def test_connection_uses_pooler_prepared_statements_off_and_adapts_parameters(self):
        connector = CloudStoreConnector("fake://worker", schema="ufa_conn", driver=fakepg)
        conn = connector.connect()
        self.addCleanup(conn.close)
        self.assertIsInstance(conn, CloudConnection)
        self.assertTrue(fakepg.calls)
        kwargs = fakepg.calls[-1]["kwargs"]
        self.assertIs(kwargs["prepare_threshold"], None, "prepared statements must be off for the shared pooler")
        self.assertIs(kwargs["autocommit"], True)
        sql, values = adapt_sql("SELECT '?' AS q, 'it''s ?' AS s, text FROM records WHERE client_id = ?", ("company-a",))
        self.assertEqual(sql, "SELECT '?' AS q, 'it''s ?' AS s, text FROM records WHERE client_id = %s")
        self.assertEqual(values, ("company-a",))
        row = Row(["text", "seq"], ("hello", 3))
        self.assertEqual((row["text"], row[0], row["seq"], row[1]), ("hello", "hello", 3, 3))
        self.assertEqual(list(row), ["hello", 3])

    def test_adapt_sql_casts_a_parameter_compared_only_with_null(self):
        sql = ("SELECT text FROM jobs WHERE client_id = ? AND state = 'queued' "
               "AND (? IS NULL OR run_id = ?) AND (? IS NOT NULL OR doer = ?) ORDER BY seq LIMIT 1")
        adapted, values = adapt_sql(sql, ("company-a", None, None, None, None))
        self.assertEqual(
            adapted,
            "SELECT text FROM jobs WHERE client_id = %s AND state = 'queued' "
            "AND (CAST(%s AS TEXT) IS NULL OR run_id = %s) AND (CAST(%s AS TEXT) IS NOT NULL OR doer = %s) "
            "ORDER BY seq LIMIT 1",
        )
        self.assertEqual(values, ("company-a", None, None, None, None))

    def test_fixed_company_connection_sets_the_company_and_the_wall_holds(self):
        admin = _admin_fake()
        admin.execute('CREATE SCHEMA "ufa_wall"')
        admin.execute('SET search_path TO "ufa_wall", public')
        admin.execute("CREATE TABLE standin_records (client_id TEXT NOT NULL, value TEXT NOT NULL)")
        apply_wall_policy(admin, "standin_records")
        admin.close()
        self.assertIn(
            'ALTER TABLE "standin_records" FORCE ROW LEVEL SECURITY', fakepg.statements,
        )
        self.assertTrue(any(
            statement.startswith("CREATE POLICY engine_worker_company ON \"standin_records\"")
            and "client_id = nullif(current_setting('app.company_id', true), '')" in statement
            for statement in fakepg.statements
        ), "the row rule compares client_id with the company named for the transaction")

        a = CloudStoreConnector("fake://worker", schema="ufa_wall", company_id="company-a", driver=fakepg).connect()
        b = CloudStoreConnector("fake://worker", schema="ufa_wall", company_id="company-b", driver=fakepg).connect()
        none = CloudStoreConnector("fake://worker", schema="ufa_wall", driver=fakepg).connect()
        self.addCleanup(a.close)
        self.addCleanup(b.close)
        self.addCleanup(none.close)
        a.execute("INSERT INTO standin_records (client_id, value) VALUES (%s, %s)", ("company-a", "alpha"))
        b.execute("INSERT INTO standin_records (client_id, value) VALUES (%s, %s)", ("company-b", "beta"))
        self.assertEqual(["alpha"], [row["value"] for row in a.execute("SELECT value FROM standin_records ORDER BY value").fetchall()])
        self.assertEqual(["beta"], [row["value"] for row in b.execute("SELECT value FROM standin_records ORDER BY value").fetchall()])
        self.assertEqual(0, a.execute("SELECT COUNT(*) FROM standin_records WHERE client_id = %s", ("company-b",)).fetchone()[0])
        self.assertEqual(0, none.execute("SELECT COUNT(*) FROM standin_records").fetchone()[0])
        with self.assertRaises(Exception):
            a.execute("INSERT INTO standin_records (client_id, value) VALUES (%s, %s)", ("company-b", "cross"))
        with self.assertRaises(Exception):
            none.execute("INSERT INTO standin_records (client_id, value) VALUES (%s, %s)", ("company-a", "none"))
        self.assertTrue(any("SELECT set_config(%s, %s, true)" in statement for statement in fakepg.statements))
        self.assertNotIn("company-a", " ".join(fakepg.statements))

    def test_explicit_transaction_sets_company_takes_one_writer_lock_and_rolls_back(self):
        admin = _admin_fake()
        admin.execute('CREATE SCHEMA "ufa_tx"')
        admin.execute('SET search_path TO "ufa_tx", public')
        admin.execute("CREATE TABLE standin_records (client_id TEXT NOT NULL, value TEXT NOT NULL)")
        apply_wall_policy(admin, "standin_records")
        admin.close()
        conn = CloudStoreConnector("fake://worker", schema="ufa_tx", company_id="company-a", driver=fakepg).connect()
        self.addCleanup(conn.close)
        conn.begin_write()
        conn.lock_client("company-a")
        self.assertTrue(conn.in_transaction)
        conn.execute("INSERT INTO standin_records (client_id, value) VALUES (%s, %s)", ("company-a", "rolled-back"))
        conn.rollback()
        self.assertFalse(conn.in_transaction)
        self.assertTrue(any("pg_advisory_xact_lock" in statement for statement in fakepg.statements))
        self.assertEqual(0, conn.execute("SELECT COUNT(*) FROM standin_records").fetchone()[0])
        conn.begin_write()
        conn.lock_client("company-a")
        conn.execute("INSERT INTO standin_records (client_id, value) VALUES (%s, %s)", ("company-a", "kept"))
        conn.commit()
        self.assertEqual(["kept"], [row["value"] for row in conn.execute("SELECT value FROM standin_records").fetchall()])

    def test_install_cloud_dialect_creates_engine_tables_and_applies_the_six_row_rules(self):
        class FakeDialect:
            DDL = ENGINE_DDL
            HAS_TABLE = "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?"
            BEGIN_WRITE = "BEGIN IMMEDIATE"

        class FakeStoreModule:
            dialect = FakeDialect

        self.assertEqual(
            client_tables(ENGINE_DDL),
            ["records", "commands", "events", "outbox", "jobs", "leases"],
        )
        install_cloud_dialect(FakeStoreModule)
        self.assertEqual(FakeDialect.HAS_TABLE, "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?")
        self.assertEqual(FakeDialect.BEGIN_WRITE, "BEGIN IMMEDIATE")
        conn = CloudStoreConnector("fake://worker", schema="ufa_engine", company_id="company-a", driver=fakepg).connect()
        self.addCleanup(conn.close)
        self.assertFalse(FakeDialect.has_table(conn, "records"))
        conn.begin_write()
        FakeDialect.create_tables(conn)
        conn.commit()
        self.assertTrue(FakeDialect.has_table(conn, "records"))
        for table in ("records", "commands", "events", "outbox", "jobs", "leases"):
            self.assertTrue(any(
                statement.startswith(f'CREATE POLICY engine_worker_company ON "{table}"')
                and "client_id = nullif(current_setting('app.company_id', true), '')" in statement
                for statement in fakepg.statements
            ), table)
        conn.execute(
            "INSERT INTO records (client_id, kind, record_id, revision, seq, run_id, text) VALUES (%s, %s, %s, %s, %s, %s, %s)",
            ("company-a", "campaign", "run-a", 1, 1, "run-a", "{}"),
        )
        self.assertEqual(1, conn.execute("SELECT COUNT(*) FROM records").fetchone()[0])
        other = CloudStoreConnector("fake://worker", schema="ufa_engine", company_id="company-b", driver=fakepg).connect()
        self.addCleanup(other.close)
        self.assertEqual(0, other.execute("SELECT COUNT(*) FROM records").fetchone()[0])
        self.assertEqual(0, other.execute("SELECT COUNT(*) FROM records WHERE client_id = %s", ("company-a",)).fetchone()[0])
        with self.assertRaises(Exception):
            other.execute(
                "INSERT INTO records (client_id, kind, record_id, revision, seq, run_id, text) VALUES (%s, %s, %s, %s, %s, %s, %s)",
                ("company-a", "campaign", "run-cross", 1, 1, "run-cross", "{}"),
            )

    def test_store_conn_holds_no_table_or_data_query_of_its_own(self):
        source = (REPO_ROOT / "engine" / "host" / "store_conn" / "cloud.py").read_text(encoding="utf-8")
        upper = source.upper()
        self.assertNotIn("CREATE TABLE", upper)
        for table in ("records", "commands", "events", "outbox", "jobs", "leases", "store_meta"):
            self.assertNotIn(f"FROM {table}", source.lower())
        self.assertNotIn("INSERT INTO", upper)
        self.assertNotIn("DELETE FROM", upper)
        self.assertIn("prepare_threshold=None", source)
        self.assertIn("6543", source)
        self.assertIn('WORKER_ROLE = "worker"', source)
        wall = " ".join(wall_statements("records"))
        self.assertIn("FORCE ROW LEVEL SECURITY", wall)
        self.assertIn("TO worker", wall)
        self.assertIn("client_id = nullif(current_setting('app.company_id', true), '')", wall)

    def test_missing_worker_address_is_refused_without_a_value(self):
        old = os.environ.pop("UFA_WORKER_DB_URL", None)
        try:
            connector = CloudStoreConnector(driver=fakepg)
            with self.assertRaises(CloudStoreError) as caught:
                connector.connect()
            self.assertIn("UFA_WORKER_DB_URL", str(caught.exception))
        finally:
            if old is not None:
                os.environ["UFA_WORKER_DB_URL"] = old


class TestF95A3A4PackStoreTestsAndWall(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="f95-pack-"))
        self.addCleanup(shutil.rmtree, self.tmp, True)

    def test_a3_a4_the_packs_own_store_tests_and_wall_run_through_the_cloud_connection(self):
        info = standin_pack.write_standin_pack(self.tmp / "pack")
        pin = standin_pack.write_pin(self.tmp / "pin.json", info)
        scratch = self.tmp / "tmp"
        scratch.mkdir()
        env = dict(os.environ)
        env.update({"TMPDIR": str(scratch), "TMP": str(scratch), "TEMP": str(scratch)})
        for key in ("UFA_CLOUD_TEST_DSN", "UFA_CLOUD_TEST_ADMIN_DSN", "UFA_CLOUD_TEST_FAKE", "UFA_STORE_TEST_DB"):
            env.pop(key, None)
        proc = subprocess.run(
            [sys.executable, "-I", str(TESTS_DIR / "pack_checks.py"), "--pin", str(pin), "--source", info["archive"], "--fake"],
            cwd=str(REPO_ROOT), env=env, capture_output=True, text=True, timeout=180,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr[-3000:] + proc.stdout[-3000:])
        lines = [line for line in proc.stdout.splitlines() if line.startswith("{")]
        self.assertTrue(lines, proc.stdout[-2000:])
        summary = json.loads(lines[-1])
        self.assertFalse(summary["real_engine"])
        self.assertEqual(summary["failures"], 0)
        self.assertEqual(summary["errors"], 0)
        self.assertEqual(summary["tests_run"], 1)
        self.assertIn("OK", proc.stderr + proc.stdout)


class TestF95CommandEntry(unittest.TestCase):
    def test_command_entry_hands_the_command_to_the_engine_dispatcher_unchanged(self):
        command = {"client_id": "company-a", "action": "sample.action", "inputs": {"x": 1}, "run_id": "run-a"}
        seen = []

        class FakeDispatcher:
            def submit(self, asked):
                seen.append(asked)
                return {"state": "done", "action": asked["action"], "client_id": asked["client_id"]}

        result = command_entry.handle_command({"command": command, "company_id": "company-a"},
                                              dispatcher_factory=FakeDispatcher)
        self.assertEqual(result["state"], "done")
        self.assertEqual(seen, [command])

        mismatch = command_entry.handle_command({"command": command, "company_id": "company-b"},
                                                dispatcher_factory=FakeDispatcher)
        self.assertFalse(mismatch["ok"])
        for bad in (None, [], {}, {"client_id": "company-a"}, {"client_id": "", "action": "x"}):
            self.assertFalse(command_entry.handle_command(bad, dispatcher_factory=FakeDispatcher)["ok"])

    def test_wsgi_entry_answers_post_and_refuses_get_and_bad_json(self):
        class FakeDispatcher:
            def submit(self, asked):
                return {"state": "done", "action": asked["action"]}

        app = command_entry.make_app(dispatcher_factory=FakeDispatcher)
        captured = {}

        def start_response(status, headers):
            captured["status"] = status
            captured["headers"] = headers

        body = json.dumps({"client_id": "company-a", "action": "sample.action"}).encode("utf-8")
        environ = {"REQUEST_METHOD": "POST", "CONTENT_LENGTH": str(len(body)), "wsgi.input": io.BytesIO(body)}
        chunks = app(environ, start_response)
        self.assertEqual(captured["status"], "200 OK")
        self.assertEqual(json.loads(b"".join(chunks))["state"], "done")
        self.assertIn(("Cache-Control", "no-store"), captured["headers"])

        get_environ = {"REQUEST_METHOD": "GET", "wsgi.input": io.BytesIO(b"")}
        chunks = app(get_environ, start_response)
        self.assertEqual(captured["status"], "405 Method Not Allowed")
        self.assertFalse(json.loads(b"".join(chunks))["ok"])

        bad_environ = {"REQUEST_METHOD": "POST", "CONTENT_LENGTH": "3", "wsgi.input": io.BytesIO(b"bad")}
        chunks = app(bad_environ, start_response)
        self.assertEqual(captured["status"], "400 Bad Request")
        self.assertFalse(json.loads(b"".join(chunks))["ok"])

    def test_command_entry_holds_no_funnel_rule(self):
        source = (TESTS_DIR.parents[1] / "api" / "command.py").read_text(encoding="utf-8")
        for action in (
            "page.block_map", "page.move_section_up", "campaign.stop", "map.read", "tile.data",
            "approval.ask", "quiz.step_pages", "design.import",
        ):
            self.assertNotIn(action, source)
        self.assertIn("dispatcher.submit", source)
        self.assertIn("CloudStoreHost", source)


class TestF95A5PinMoveWorkflow(unittest.TestCase):
    def test_a5_engine_pin_workflow_runs_rows_a1_to_a4_on_every_pull_request(self):
        import yaml

        path = REPO_ROOT / ".github" / "workflows" / "engine-pin.yml"
        workflow_text = path.read_text(encoding="utf-8")
        doc = yaml.safe_load(workflow_text)
        self.assertIsInstance(doc, dict)
        on = doc.get("on", doc.get(True))
        self.assertIn("pull_request", on)
        self.assertNotIn("paths", on["pull_request"])
        self.assertNotIn("paths-ignore", on["pull_request"])
        self.assertIn("main", on["pull_request"].get("branches", []))
        self.assertIn("push", on)
        self.assertNotIn("continue-on-error", workflow_text)
        jobs = doc["jobs"]
        self.assertTrue(jobs)
        text = json.dumps(jobs, sort_keys=True)
        for needed in ("engine/pin.json", "engine/tests/F95", "pack_checks.py", "build_pack.py"):
            self.assertIn(needed, text, needed)
        for needed in ("pull_request", "postgresql", "engine/pin.json", "pack_checks.py"):
            self.assertIn(needed, workflow_text.lower(), needed)
        job = next(iter(jobs.values()))
        self.assertNotIn("if", job, "the check must run on every pull request, including one that moves the pin")
        self.assertEqual(set(re.findall(r"secrets\.(\w+)", text)), {"UFA_PACK_TOKEN"}, "the one key: reading a private onboarding repository")


if __name__ == "__main__":
    unittest.main()
