"""F95 test fixture: the one `store_fixture` replacement for running the pack's own store tests
through the cloud connection.

When the pack's F04 tests run, this module is injected as `store_fixture`.  It
keeps the same small API as the pack's fixture, but every connection comes from
the cloud connector:

* `new_path()` makes a fresh schema in the throwaway database (the SQLite file
  on a box becomes a schema in PostgreSQL);
* `connector()` and `connection(path)` give the cloud connector, which in this
  fixture names the company at the start of each transaction from the engine's
  own client_id (the engine's F04 tests use one store for several clients);
* `company_connection(company_id, path)` and `no_company_connection(path)` are
  the fixed-company connections the wall test uses.

Offline (no PostgreSQL driver) it runs on `fakepg` when UFA_CLOUD_TEST_FAKE=1.
"""
from __future__ import annotations

import importlib
import os
import sys
from pathlib import Path

_HERE = Path(__file__).resolve().parent
_REPO = _HERE.parents[2]
for _path in (str(_REPO), str(_HERE)):
    if _path not in sys.path:
        sys.path.insert(0, _path)

from engine.host.store_conn import CloudStoreConnector, CloudStoreError, apply_wall_policy  # noqa: E402
import fakepg  # noqa: E402

DATABASE = os.environ.get("UFA_STORE_TEST_DB", "cloud")
_COUNTER = 0


def _fake_mode() -> bool:
    return os.environ.get("UFA_CLOUD_TEST_FAKE") == "1"


def _driver():
    return fakepg if _fake_mode() else None


def _worker_dsn() -> str:
    value = os.environ.get("UFA_CLOUD_TEST_DSN")
    if value:
        return value
    if _fake_mode():
        return "fake://worker"
    raise CloudStoreError("UFA_CLOUD_TEST_DSN is not set; the cloud store tests need a throwaway PostgreSQL")


def _admin_dsn() -> str:
    return os.environ.get("UFA_CLOUD_TEST_ADMIN_DSN") or _worker_dsn()


def _raw_admin_connection():
    driver = _driver()
    if driver is None:
        driver = importlib.import_module("psycopg")
    return driver.connect(_admin_dsn(), autocommit=True, prepare_threshold=None, connect_timeout=10)


def _create_schema(name: str) -> None:
    raw = _raw_admin_connection()
    try:
        cursor = raw.cursor()
        cursor.execute(f'CREATE SCHEMA IF NOT EXISTS "{name}"')
        try:
            cursor.execute(f'GRANT USAGE, CREATE ON SCHEMA "{name}" TO worker')
        except Exception:
            pass
    finally:
        raw.close()


def new_path() -> str:
    """A fresh schema for one test store."""
    global _COUNTER
    _COUNTER += 1
    name = f"ufa_f04_{os.getpid()}_{_COUNTER}"
    _create_schema(name)
    return name


def connector() -> CloudStoreConnector:
    return CloudStoreConnector(_worker_dsn(), schema="ufa", dynamic_company=True, driver=_driver(), connect_timeout=10)


def connect(path=None):
    schema = path or new_path()
    return CloudStoreConnector(_worker_dsn(), schema=schema, dynamic_company=True, driver=_driver(), connect_timeout=10).connect(schema)


def connection(path=None):
    return lambda: connect(path)


def host(view="up", path=None):
    from ufa.core.contracts import stand_ins  # the unpacked pack's stand-in host

    found = stand_ins.OpenClawHostStandIn(".", view=view)
    found.connect = connection(path)
    return found


def company_connection(company_id, path=None):
    """A fixed-company cloud connection: every transaction names this company, whatever a statement asks for."""
    schema = path or new_path()
    return CloudStoreConnector(
        _worker_dsn(), schema=schema, company_id=company_id, dynamic_company=False, driver=_driver(), connect_timeout=10,
    ).connect(schema)


def no_company_connection(path=None):
    schema = path or new_path()
    return CloudStoreConnector(
        _worker_dsn(), schema=schema, company_id=None, dynamic_company=False, driver=_driver(), connect_timeout=10,
    ).connect(schema)


def ensure_standin_table(path: str, table: str = "standin_records") -> None:
    """The stand-in pack's small table, created by the test fixture with the same row rules the engine gets."""
    raw = _raw_admin_connection()
    try:
        cursor = raw.cursor()
        cursor.execute(f'SET search_path TO "{path}", public')
        cursor.execute(f'CREATE TABLE IF NOT EXISTS "{table}" (client_id TEXT NOT NULL, value TEXT NOT NULL)')
        apply_wall_policy(raw, table)
    finally:
        raw.close()
