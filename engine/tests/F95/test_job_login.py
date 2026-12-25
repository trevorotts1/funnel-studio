"""COMPANYLOGIN: a page job's own database login (0015_job_logins.sql) on a real PostgreSQL.

It reads and writes its job's company and nothing of another, cannot change that by any means it has, and is
dead when its time or its job is over. It needs the throwaway PostgreSQL of engine-pin.yml, which asks a job's
login for its password."""
from __future__ import annotations

import os
import sys
import time
import unittest
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

TESTS_DIR = Path(__file__).resolve().parent
REPO_ROOT = TESTS_DIR.parents[2]
for path in (str(REPO_ROOT), str(TESTS_DIR)):
    if path not in sys.path:
        sys.path.insert(0, path)

import test_f95_store_conn as f95  # noqa: E402
from engine.host.store_conn import CloudStoreConnector, install_cloud_dialect  # noqa: E402
from job_login import open_login, verifier  # noqa: E402

WORKER_DSN = os.environ.get("UFA_CLOUD_TEST_DSN", "")
ADMIN_DSN = os.environ.get("UFA_CLOUD_TEST_ADMIN_DSN", "")
EVENT = "INSERT INTO ufa.events (client_id, event_id, run_id, kind, seq, given_text, text) VALUES (%s, %s, 'run-1', 'x', 1, '{}', %s)"
APPROVAL = ("INSERT INTO public.approvals (company_id, approval_id, location_id, run_id, request) "
            "VALUES (%s, %s, 'loc-1', 'run-1', '{\"kind\": \"plan_build\"}')")


@unittest.skipUnless(WORKER_DSN and ADMIN_DSN, "needs the throwaway PostgreSQL of engine-pin.yml")
class TestJobLogin(unittest.TestCase):
    def setUp(self) -> None:
        import psycopg

        self.pg = psycopg
        self.admin = psycopg.connect(ADMIN_DSN, autocommit=True)
        self.addCleanup(self.admin.close)

        class StoreModule:
            class dialect:
                DDL = f95.ENGINE_DDL

        install_cloud_dialect(StoreModule)
        worker = CloudStoreConnector(WORKER_DSN, company_id="set-up").connect()
        worker.begin_write()
        StoreModule.dialect.create_tables(worker)
        worker.commit()
        worker.close()

        self.a, self.b = str(uuid.uuid4()), str(uuid.uuid4())
        self.jobs = {}
        for company in (self.a, self.b):
            self.admin.execute("INSERT INTO public.companies (company_id, company_name) VALUES (%s, 'Example')", (company,))
            self.jobs[company] = self.admin.execute(
                "INSERT INTO public.jobs (company_id, kind, state, attempts, request_key) VALUES (%s, 'heavy', 'running', 1, 'heavy-1') "
                "RETURNING id", (company,)).fetchone()[0]
            self.admin.execute(EVENT, (company, "event-1", "theirs"))
            self.admin.execute(APPROVAL, (company, "approval-1"))
        self.addCleanup(self.close_all)

    def close_all(self) -> None:
        self.admin.execute("UPDATE public.jobs SET state = 'done' WHERE id = ANY(%s)", (list(self.jobs.values()),))
        self.close()
        self.assertEqual(self.logins(), [], "no login is left behind")

    def close(self, role=None) -> int:
        with self.admin.transaction():
            self.admin.execute("SET LOCAL ROLE service_role")
            return self.admin.execute("SELECT public.app_close_job_logins(%s)", (role,)).fetchone()[0]

    def logins(self):
        return [r[0] for r in self.admin.execute("SELECT rolname::text FROM pg_roles WHERE rolname ~ '^ufa_job_'").fetchall()]

    def connect(self, login):
        connection = self.pg.connect(login.dsn, autocommit=True, connect_timeout=10)
        self.addCleanup(connection.close)
        return connection

    def refused(self, connection, sql, params=()):
        with self.assertRaises(self.pg.Error, msg=sql) as caught:
            connection.execute(sql, params)
        self.assertEqual(caught.exception.sqlstate, "42501", f"{sql}: {caught.exception}")  # insufficient_privilege

    def seen(self, connection):
        """Every company named in any row of any table this login can read, in every schema."""
        found = set()
        tables = connection.execute(
            "SELECT c.oid::regclass::text, a.attname::text FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid "
            "WHERE c.relkind IN ('r', 'v', 'm', 'p', 'f') AND a.attname IN ('company_id', 'client_id') AND NOT a.attisdropped "
            "AND has_schema_privilege(c.relnamespace, 'USAGE') AND has_column_privilege(c.oid, a.attnum, 'SELECT')").fetchall()
        for table, column in tables:
            found |= {str(row[0]) for row in connection.execute(f"SELECT {column} FROM {table}").fetchall()}
        return found, {table for table, _ in tables}

    def test_it_reads_and_writes_its_own_company_only_in_every_table(self):
        job = self.connect(open_login(ADMIN_DSN, self.jobs[self.a]))
        found, tables = self.seen(job)
        self.assertEqual(found, {self.a})
        self.assertEqual(tables, {"approval_queue", "approvals", "commands", "events", "jobs", "leases", "outbox", "records"})
        self.assertEqual(job.execute("SELECT 'jobs'::regclass = 'ufa.jobs'::regclass").fetchone()[0], True, "the engine's jobs, not the app's")

        job.execute(EVENT, (self.a, "event-2", "mine"))
        self.assertEqual(job.execute("UPDATE ufa.events SET text = 'new'").rowcount, 2)
        self.assertEqual(job.execute("DELETE FROM ufa.events WHERE event_id = 'event-2'").rowcount, 1)
        job.execute(APPROVAL, (self.a, "approval-2"))
        self.refused(job, EVENT, (self.b, "event-9", "x"))
        self.refused(job, "UPDATE ufa.events SET client_id = %s", (self.b,))
        self.refused(job, APPROVAL, (self.b, "approval-9"))
        self.refused(job, "UPDATE public.approvals SET status = 'approved'")
        self.assertEqual(self.admin.execute("SELECT text FROM ufa.events WHERE client_id = %s", (self.b,)).fetchall(), [("theirs",)])

        # Two jobs at once: each login has its own company.
        self.assertEqual(self.seen(self.connect(open_login(ADMIN_DSN, self.jobs[self.b])))[0], {self.b})

    def test_it_cannot_name_another_company_or_become_another_role(self):
        login = open_login(ADMIN_DSN, self.jobs[self.a])
        other = open_login(ADMIN_DSN, self.jobs[self.b])
        job = self.connect(login)
        for setting in ("app.company_id", "app.worker_company_id", "request.jwt.claim.company_id"):
            job.execute("SELECT set_config(%s, %s, false)", (setting, self.b))
        job.execute("SELECT set_config('request.jwt.claims', %s, false)", ('{"app_metadata": {"company_id": "%s"}}' % self.b,))
        self.assertEqual(self.seen(job)[0], {self.a})
        job.execute("SET ROLE job_worker")  # the group it is in: no rule names it, so it sees nothing
        self.assertEqual(self.seen(job)[0], set())
        job.execute("RESET ROLE")
        for role in ("worker", "service_role", "authenticated", "job_files", "postgres", other.name):
            self.refused(job, f"SET ROLE {role}")
            self.refused(job, f"SET SESSION AUTHORIZATION {role}")
            self.refused(job, f"GRANT {role} TO {login.name}")
        for sql in (
            "SELECT * FROM job_private.logins", "UPDATE job_private.logins SET ends_at = now()", "SELECT * FROM job_private.live_logins",
            "SELECT public.app_close_job_logins(NULL)", "SELECT public.worker_set_company(NULL)", "SELECT public.app_engine_walls()",
            "SELECT * FROM public.jobs", "SELECT * FROM public.companies", "SELECT rolpassword FROM pg_authid",
            "UPDATE ufa.store_meta SET meta_value = 'x'", "ALTER TABLE ufa.events DISABLE ROW LEVEL SECURITY",
            f"DROP POLICY {login.name} ON ufa.events", "CREATE TABLE ufa.x (x int)", "CREATE TABLE public.x (x int)",
            f"ALTER ROLE {login.name} VALID UNTIL 'infinity'", f"ALTER ROLE {login.name} BYPASSRLS",
        ):
            self.refused(job, sql)
        with self.assertRaises(self.pg.errors.FeatureNotSupported):
            job.execute(f"ALTER ROLE {login.name} RENAME TO {other.name}_x")
        self.refused(job, "SELECT public.app_open_job_login(%s, 1, 60, %s)", (self.jobs[self.b], verifier("x")))
        allowed = job.execute("SELECT proname::text FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND prosecdef "
                              "AND has_function_privilege(oid, 'EXECUTE')").fetchall()
        self.assertEqual(allowed, [("job_company_id",)])
        self.assertEqual(self.seen(job)[0], {self.a})

    def test_it_cannot_take_the_rules_of_other_logins_away(self):
        jobs = {company: self.connect(open_login(ADMIN_DSN, self.jobs[company])) for company in (self.a, self.b)}
        jobs[self.a].execute("DROP OWNED BY job_worker")
        jobs[self.a].execute("SET ROLE job_worker")
        jobs[self.a].execute("DROP OWNED BY job_worker")
        jobs[self.a].execute("RESET ROLE")
        after = [*jobs.items(), *((company, self.connect(open_login(ADMIN_DSN, self.jobs[company]))) for company in jobs)]
        for number, (company, job) in enumerate(after):
            with self.subTest(login=number):
                self.assertEqual(self.seen(job)[0], {company})
                job.execute(EVENT, (company, f"event-after-{number}", "mine"))
                job.execute(APPROVAL, (company, f"approval-after-{number}"))

    def test_opening_and_closing_one_never_breaks_an_engine_transaction_half_way(self):
        login = open_login(ADMIN_DSN, self.jobs[self.a])
        other = self.connect(open_login(ADMIN_DSN, self.jobs[self.b]))
        for work in (lambda: open_login(ADMIN_DSN, self.jobs[self.a]), lambda: self.close(login.name)):
            with ThreadPoolExecutor(1) as pool:
                with other.transaction():
                    other.execute("SELECT 1 FROM ufa.records")  # the last table first, so waiting in table order would deadlock
                    waiting = pool.submit(work)
                    time.sleep(0.5)
                    other.execute("SET LOCAL lock_timeout = '500ms'")
                    other.execute("UPDATE ufa.events SET text = 'half way'")
                    self.assertFalse(waiting.done())
                waiting.result(timeout=10)
        self.assertNotIn(login.name, self.logins())

    def test_a_busy_database_gives_up_in_the_words_the_keeper_waits_on_and_leaves_nothing(self):
        with self.pg.connect(ADMIN_DSN) as busy:
            busy.execute("SELECT 1 FROM ufa.records")  # an engine transaction longer than the 2 seconds
            with self.assertRaises(self.pg.errors.RaiseException) as caught:
                open_login(ADMIN_DSN, self.jobs[self.a])
        words = caught.exception.diag.message_primary
        self.assertIn(f"'{words}'", (REPO_ROOT / "apps/web/src/lib/job-runner.ts").read_text())
        self.assertEqual(self.logins(), [])
        self.assertEqual(self.admin.execute("SELECT count(*) FROM job_private.logins").fetchone()[0], 0)
        self.assertEqual(self.seen(self.connect(open_login(ADMIN_DSN, self.jobs[self.a])))[0], {self.a})  # the next keeper

    def test_only_the_keeper_opens_one_and_only_for_a_running_heavy_job(self):
        ask = "SELECT public.app_open_job_login(%s, %s, %s, %s)"
        good = (self.jobs[self.a], 1, 60, verifier("x"))
        for role in ("worker", "authenticated", "job_worker", "job_files"):
            with self.assertRaises(self.pg.errors.InsufficientPrivilege, msg=role), self.admin.transaction():
                self.admin.execute(f"SET LOCAL ROLE {role}")
                self.admin.execute(ask, good)
        for wrong in ((self.jobs[self.a], 2, 60, good[3]), (uuid.uuid4(), 1, 60, good[3]), (*good[:2], 0, good[3]),
                      (*good[:2], 5401, good[3]), (*good[:2], None, good[3]), (*good[:3], "a-clear-password"), (*good[:3], None)):
            with self.assertRaises(self.pg.errors.RaiseException, msg=wrong):
                self.admin.execute(ask, wrong)
        for state in ("state = 'done'", "stop_requested = true", "kind = 'light'"):
            with self.assertRaises(self.pg.errors.RaiseException, msg=state), self.admin.transaction():
                self.admin.execute(f"UPDATE public.jobs SET {state} WHERE id = %s", (self.jobs[self.a],))
                self.admin.execute(ask, good)
        self.assertEqual(self.logins(), [])

    def test_it_is_dead_after_its_time(self):
        login = open_login(ADMIN_DSN, self.jobs[self.a], seconds=2)
        job = self.connect(login)
        job.execute("BEGIN")  # a transaction left open does not hold the time still
        self.assertEqual(self.seen(job)[0], {self.a})
        time.sleep(2.2)
        self.assertEqual(self.seen(job)[0], set())
        self.refused(job, EVENT, (self.a, "event-late", "x"))
        with self.assertRaisesRegex(self.pg.OperationalError, "password authentication failed"):
            self.pg.connect(login.dsn, connect_timeout=10)
        self.assertEqual(self.close(), 1)  # the next keeper
        self.assertEqual(self.logins(), [])

    def test_it_sees_nothing_the_moment_its_job_ends_stops_or_starts_again(self):
        login = open_login(ADMIN_DSN, self.jobs[self.a])
        job = self.connect(login)
        for over in ("state = 'done'", "state = 'failed'", "stop_requested = true", "attempts = 2"):
            self.assertEqual(self.seen(job)[0], {self.a})
            self.admin.execute(f"UPDATE public.jobs SET {over} WHERE id = %s", (self.jobs[self.a],))
            self.assertEqual(self.seen(job)[0], set(), over)
            self.admin.execute("UPDATE public.jobs SET state = 'running', stop_requested = false, attempts = 1 WHERE id = %s", (self.jobs[self.a],))

    def test_closing_takes_the_login_and_its_open_connection_away_and_leaves_a_running_job_alone(self):
        login, other = open_login(ADMIN_DSN, self.jobs[self.a]), open_login(ADMIN_DSN, self.jobs[self.b])
        job = self.connect(login)
        job.execute("CREATE TEMP TABLE kept (x int)")
        job.execute("SELECT lo_create(0)")  # what a job may own does not keep its login alive
        with self.assertRaisesRegex(self.pg.OperationalError, "password authentication failed"):
            self.pg.connect(login.dsn, password="wrong", connect_timeout=10)
        self.assertEqual(self.close(login.name), 1)
        with self.assertRaises(self.pg.OperationalError):
            job.execute("SELECT 1")
        with self.assertRaises(self.pg.OperationalError):
            self.pg.connect(login.dsn, connect_timeout=10)
        self.assertEqual(self.logins(), [other.name])
        self.assertEqual(self.close(), 0)  # a keeper that starts while the other job runs
        self.assertEqual(self.seen(self.connect(other))[0], {self.b})

    def test_the_engines_store_connection_works_with_it(self):
        login = open_login(ADMIN_DSN, self.jobs[self.a])
        connection = CloudStoreConnector(login.dsn, company_id=self.b).connect()  # even told to name company B
        self.addCleanup(connection.close)
        self.assertEqual([row["client_id"] for row in connection.execute("SELECT client_id FROM events")], [self.a])


if __name__ == "__main__":
    unittest.main()
