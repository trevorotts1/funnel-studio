"""supabase/config/test-clock.sql on the throwaway PostgreSQL of engine-pin.yml, with Supabase's cron, net and vault played."""
from __future__ import annotations

import os
import re
import unittest
from pathlib import Path

ADMIN_DSN = os.environ.get("UFA_CLOUD_TEST_ADMIN_DSN", "")
CLOCK = Path(__file__).resolve().parents[3] / "supabase" / "config" / "test-clock.sql"
# The signatures are Supabase's own; net.http_request_queue.url is NOT NULL in pg_net too.
PLAYED = """
CREATE SCHEMA cron; CREATE SCHEMA net;
CREATE TABLE cron.job (jobname text PRIMARY KEY, schedule text, command text);
CREATE FUNCTION cron.schedule(job_name text, schedule text, command text) RETURNS void LANGUAGE sql AS
  $$ INSERT INTO cron.job VALUES ($1, $2, $3) ON CONFLICT (jobname) DO UPDATE SET schedule = $2, command = $3 $$;
CREATE TABLE net.http_request_queue (url text NOT NULL, headers jsonb);
CREATE FUNCTION net.http_get(url text, params jsonb DEFAULT '{}', headers jsonb DEFAULT '{}',
  timeout_milliseconds int DEFAULT 2000) RETURNS void LANGUAGE sql AS
  $$ INSERT INTO net.http_request_queue VALUES ($1, $3) $$;
DROP SCHEMA IF EXISTS vault CASCADE; CREATE SCHEMA vault;
CREATE TABLE vault.decrypted_secrets (name text, decrypted_secret text);
"""


@unittest.skipUnless(ADMIN_DSN, "needs the throwaway PostgreSQL of engine-pin.yml")
class TestTheTestClock(unittest.TestCase):
    def test_every_minute_the_test_keeper_is_called_with_the_key_from_vault(self):
        import psycopg

        sql, extensions = re.subn(r"(?m)^create extension .*$", "", CLOCK.read_text(encoding="utf-8"))
        self.assertEqual(extensions, 2)
        with psycopg.connect(ADMIN_DSN) as admin, admin.transaction(force_rollback=True):
            admin.execute(PLAYED)
            admin.execute(sql)
            admin.execute(sql)
            [(schedule, command)] = admin.execute("SELECT schedule, command FROM cron.job").fetchall()
            self.assertEqual(schedule, "* * * * *")
            with self.assertRaises(psycopg.errors.NotNullViolation), admin.transaction():
                admin.execute(command)
            admin.execute("INSERT INTO vault.decrypted_secrets VALUES "
                          "('test_app_address', 'https://test.example.test/'), ('test_cron_secret', 'planted')")
            admin.execute(command)
            self.assertEqual(admin.execute("SELECT url, headers FROM net.http_request_queue").fetchall(),
                             [("https://test.example.test/api/keeper", {"Authorization": "Bearer planted"})])


if __name__ == "__main__":
    unittest.main()
