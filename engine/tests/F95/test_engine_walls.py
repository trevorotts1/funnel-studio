"""ENGINESTORE: after the engine makes its tables in schema `ufa`, a signed-in session reads its own
company's rows there and nothing of another company, and 0011_engine_store.sql applies again with no change.

It needs a real PostgreSQL with every migration applied: engine-pin.yml gives its throwaway database in
UFA_CLOUD_TEST_DSN and UFA_CLOUD_TEST_ADMIN_DSN. Without one (the offline Mac, checks.yml) only the workflow
check runs."""
from __future__ import annotations

import json
import os
import sys
import unittest
from pathlib import Path

TESTS_DIR = Path(__file__).resolve().parent
REPO_ROOT = TESTS_DIR.parents[2]
for path in (str(REPO_ROOT), str(TESTS_DIR)):
    if path not in sys.path:
        sys.path.insert(0, path)

import test_f95_store_conn as f95  # noqa: E402
from engine.host.store_conn import CloudStoreConnector, install_cloud_dialect  # noqa: E402

WORKER_DSN = os.environ.get("UFA_CLOUD_TEST_DSN", "")
ADMIN_DSN = os.environ.get("UFA_CLOUD_TEST_ADMIN_DSN", "")
MIGRATION = REPO_ROOT / "supabase" / "migrations" / "0011_engine_store.sql"
A = "11111111-1111-4111-8111-111111111111"
B = "22222222-2222-4222-8222-222222222222"
TABLES = {"records", "commands", "events", "outbox", "jobs", "leases"}
# Every rule, grant and trigger of the engine's tables, by name and wording.
FINGERPRINT = """
SELECT 'policy', tablename::text, policyname::text, roles::text || cmd || coalesce(qual, '') || coalesce(with_check, '')
  FROM pg_policies WHERE schemaname = 'ufa'
UNION ALL SELECT 'grant', table_name::text, grantee::text, string_agg(privilege_type::text, ',' ORDER BY privilege_type::text)
  FROM information_schema.role_table_grants WHERE table_schema = 'ufa' GROUP BY table_name, grantee
UNION ALL SELECT 'trigger', event_object_table::text, trigger_name::text, action_statement::text
  FROM information_schema.triggers WHERE event_object_schema = 'ufa'
ORDER BY 1, 2, 3, 4"""


class TestEnginePinWorkflowGivesTheDatabase(unittest.TestCase):
    def test_the_f95_step_runs_this_file_on_the_throwaway_database(self):
        import yaml

        doc = yaml.safe_load((REPO_ROOT / ".github" / "workflows" / "engine-pin.yml").read_text(encoding="utf-8"))
        step = next(s for s in doc["jobs"]["engine-pin"]["steps"] if "pytest -q engine/tests/F95" in s.get("run", ""))
        self.assertIn("worker@", step["env"]["UFA_CLOUD_TEST_DSN"])
        self.assertIn("postgres@", step["env"]["UFA_CLOUD_TEST_ADMIN_DSN"])


@unittest.skipUnless(WORKER_DSN and ADMIN_DSN, "needs the throwaway PostgreSQL of engine-pin.yml")
class TestEngineWalls(unittest.TestCase):
    def setUp(self) -> None:
        import psycopg

        self.refused = psycopg.errors.InsufficientPrivilege
        self.admin = psycopg.connect(ADMIN_DSN, autocommit=True)
        self.addCleanup(self.admin.close)
        self.admin.execute("CREATE SCHEMA IF NOT EXISTS auth")
        self.admin.execute(
            "CREATE OR REPLACE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS "
            "$$ SELECT coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$")
        self.admin.execute("GRANT USAGE ON SCHEMA auth TO authenticated")

        class Dialect:
            DDL = f95.ENGINE_DDL

        class StoreModule:
            dialect = Dialect

        install_cloud_dialect(StoreModule)
        for company in (A, B):
            conn = CloudStoreConnector(WORKER_DSN, company_id=company).connect()
            self.addCleanup(conn.close)
            conn.begin_write()
            Dialect.create_tables(conn)
            conn.lock_client(company)
            conn.execute(
                "INSERT INTO events (client_id, event_id, run_id, kind, seq, given_text, text) "
                "VALUES (?, ?, 'run-walls', 'step_event', 1, '{}', '{}') ON CONFLICT DO NOTHING", (company, f"evt-{company[:4]}"))
            conn.commit()

    def as_session(self, company, sql):
        """Run one statement as the signed-in session of a company and give its rows."""
        claims = json.dumps({"app_metadata": {"company_id": company, "company_role": "owner"}} if company else {})
        with self.admin.transaction(force_rollback=True):
            self.admin.execute("SELECT set_config('request.jwt.claims', %s, true)", (claims,))
            self.admin.execute("SET LOCAL ROLE authenticated")
            cursor = self.admin.execute(sql)
            return cursor.fetchall() if cursor.description else []

    def test_a_session_reads_its_own_company_only_and_writes_nothing(self):
        for company in (A, B):
            rows = self.as_session(company, "SELECT client_id, event_id FROM ufa.events WHERE run_id = 'run-walls'")
            self.assertEqual(rows, [(company, f"evt-{company[:4]}")])
        self.assertEqual(self.as_session(None, "SELECT client_id FROM ufa.events"), [])
        for sql in (
            f"INSERT INTO ufa.leases (client_id, name, holder, epoch, until) VALUES ('{A}', 'x', 'x', 1, 'x')",
            "UPDATE ufa.events SET text = 'x'", "DELETE FROM ufa.events", "SELECT public.app_engine_walls()",
            "SELECT * FROM ufa.store_meta", "SELECT state FROM public.turn_states",
        ):
            with self.assertRaises(self.refused, msg=sql):
                self.as_session(A, sql)

    def test_every_new_connection_of_the_engines_login_finds_the_engines_tables(self):
        """The transaction pooler may give each transaction another connection, one no SET was ever sent on."""
        import psycopg

        with psycopg.connect(WORKER_DSN) as fresh:
            self.assertEqual(fresh.execute("SELECT to_regclass('store_meta') = 'ufa.store_meta'::regclass").fetchone(), (True,))

    def test_every_engine_table_has_the_session_rule_and_the_live_trigger_is_on_events(self):
        rows = self.admin.execute(FINGERPRINT).fetchall()
        self.assertEqual({r[1] for r in rows if r[2] == "engine_session_read"}, TABLES)
        self.assertEqual({r[1] for r in rows if r[0] == "grant" and r[2] == "service_role"}, TABLES)
        self.assertEqual([r[1] for r in rows if r[2] == "app_live_events_broadcast"], ["events"])

    def test_the_migration_applies_again_with_no_change(self):
        before = self.admin.execute(FINGERPRINT).fetchall()
        for _ in range(2):
            self.admin.execute(MIGRATION.read_text(encoding="utf-8"))
        self.assertEqual(self.admin.execute(FINGERPRINT).fetchall(), before)

    def test_supabase_default_grants_leave_no_definer_function_open(self):
        """Supabase grants every new public function to anon and authenticated; a plain database does not."""
        import psycopg

        name = "ufa_supabase_grants_test"
        if not self.admin.execute("SELECT to_regrole('anon')").fetchone()[0]:
            self.admin.execute("CREATE ROLE anon NOLOGIN")
            self.addCleanup(self.admin.execute, "DROP ROLE anon")
        self.admin.execute(f"DROP DATABASE IF EXISTS {name}")
        self.admin.execute(f"CREATE DATABASE {name}")
        self.addCleanup(self.admin.execute, f"DROP DATABASE {name}")
        with psycopg.connect(ADMIN_DSN, dbname=name, autocommit=True) as db:
            db.execute("ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon, authenticated")
            for migration in sorted(MIGRATION.parent.glob("*.sql")):
                db.execute(migration.read_text(encoding="utf-8"))
            for role, allowed in {
                "anon": [],
                "authenticated": ["app_company_is_frozen", "app_support_window_is_open"],
                "worker": ["app_company_is_frozen", "app_engine_walls", "app_live_attach_events"],
            }.items():
                rows = db.execute(
                    "SELECT proname::text FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND prosecdef "
                    "AND has_function_privilege(%s, oid, 'EXECUTE') ORDER BY 1", (role,)).fetchall()
                self.assertEqual([r[0] for r in rows], allowed, role)

    def test_a_page_jobs_token_opens_only_its_own_companys_run_files(self):
        """0014_job_files.sql, on a stand-in for the two Supabase Storage tables it writes rules for."""
        import psycopg

        name = "ufa_job_files_test"
        for role in ("anon", "authenticator"):
            if not self.admin.execute("SELECT to_regrole(%s)", (role,)).fetchone()[0]:
                self.admin.execute(f"CREATE ROLE {role} NOLOGIN")
                self.addCleanup(self.admin.execute, f"DROP ROLE {role}")
        self.admin.execute(f"DROP DATABASE IF EXISTS {name}")
        self.admin.execute(f"CREATE DATABASE {name}")
        self.addCleanup(self.admin.execute, f"DROP DATABASE {name}")
        with psycopg.connect(ADMIN_DSN, dbname=name, autocommit=True) as db:
            db.execute(
                "CREATE SCHEMA auth; CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS "
                "$$ SELECT coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$; "
                "CREATE SCHEMA storage; CREATE TABLE storage.buckets (id text PRIMARY KEY, name text, public boolean); "
                "CREATE TABLE storage.objects (bucket_id text, name text, PRIMARY KEY (bucket_id, name)); "
                "ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY; GRANT USAGE ON SCHEMA auth, storage TO anon; "
                "GRANT ALL ON storage.objects TO anon")
            for _ in range(2):
                for migration in sorted(MIGRATION.parent.glob("*.sql")):
                    db.execute(migration.read_text(encoding="utf-8"))
            self.assertEqual(db.execute("SELECT public FROM storage.buckets WHERE id = 'company-files'").fetchall(), [(False,)])
            for company in (A, B):
                db.execute("INSERT INTO public.companies (company_id, company_name) VALUES (%s, 'Example')", (company,))
                db.execute("INSERT INTO storage.objects VALUES ('company-files', %s), ('funnel-studio-files', %s)",
                           (f"companies/{company}/runs/run-1/page.html", f"companies/{company}/runs/run-1/page.html"))

            def as_job(company, sql, *params):
                with db.transaction(force_rollback=True):
                    db.execute("SELECT set_config('request.jwt.claims', %s, true)", (json.dumps({"role": "job_files", "company_id": company}),))
                    db.execute("SET LOCAL ROLE job_files")
                    done = db.execute(sql, params)
                    return done.fetchall() if done.description else done.rowcount

            for company in (A, B):
                self.assertEqual(as_job(company, "SELECT bucket_id, name FROM storage.objects"),
                                 [("company-files", f"companies/{company}/runs/run-1/page.html")])
            add = "INSERT INTO storage.objects VALUES ('company-files', %s)"
            self.assertEqual(as_job(A, add, f"companies/{A}/runs/run-1/new.html"), 1)
            for wrong in (f"companies/{B}/runs/run-1/new.html", "new.html"):
                with self.assertRaises(self.refused):
                    as_job(A, add, wrong)
            with self.assertRaises(self.refused):
                as_job(A, "UPDATE storage.objects SET name = %s", f"companies/{B}/runs/run-1/moved.html")
            self.assertEqual(as_job(A, "DELETE FROM storage.objects"), 0)
            with self.assertRaises(self.refused):
                as_job(A, "SELECT * FROM public.companies")
            db.execute("UPDATE public.companies SET frozen_at = now() WHERE company_id = %s", (A,))
            self.assertEqual(as_job(A, "SELECT * FROM storage.objects"), [])


if __name__ == "__main__":
    unittest.main()
