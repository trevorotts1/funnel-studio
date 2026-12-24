"""F95 test stand-in: a psycopg-shaped driver backed by a throwaway in-memory SQLite database.

It runs the cloud connection code offline on the build Mac (where no
PostgreSQL driver or server is installed) with the same calls psycopg makes:
`connect(dsn, autocommit=True, prepare_threshold=None)`, explicit BEGIN/COMMIT,
`set_config`, the advisory lock, schema switching and the engine's DDL.  It also
simulates the row rules for a table whose policy was applied: a row is visible
only when `client_id` equals the transaction's `app.company_id`, and an insert
for another company is refused.  Real PostgreSQL and psycopg run the same code
in engine-pin.yml.
"""
from __future__ import annotations

import os
import re
import sqlite3
import tempfile
import threading
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

COMPANY_SETTING = "app.company_id"
calls: List[Dict[str, Any]] = []
statements: List[str] = []
_DATABASES: Dict[str, "_Database"] = {}
_WRITER_LOCK = threading.Lock()
_IDENT = r"[a-z_][a-z0-9_]*"


class FakeError(Exception):
    pass


class FakeRlsError(FakeError):
    """A row rule refused the write."""


class _Database:
    def __init__(self, name: str) -> None:
        self.name = name
        folder = Path(tempfile.mkdtemp(prefix="fakepg-"))
        self.folder = folder
        self.path = folder / "store.sqlite"
        self.anchor = sqlite3.connect(str(self.path), isolation_level=None, timeout=10)
        self.anchor.execute("PRAGMA journal_mode = WAL")
        self.rls: set = set()

    def connection(self) -> sqlite3.Connection:
        conn = sqlite3.connect(str(self.path), isolation_level=None, timeout=10)
        conn.execute("PRAGMA busy_timeout = 10000")
        return conn

    def close(self) -> None:
        try:
            self.anchor.close()
        except Exception:
            pass
        for suffix in ("", "-wal", "-shm"):
            try:
                os.unlink(str(self.path) + suffix)
            except OSError:
                pass
        try:
            self.folder.rmdir()
        except OSError:
            pass


def _db(name: str) -> _Database:
    if name not in _DATABASES:
        _DATABASES[name] = _Database(name)
    return _DATABASES[name]


def reset() -> None:
    for database in _DATABASES.values():
        database.close()
    _DATABASES.clear()
    calls.clear()
    statements.clear()


def connect(dsn: str, **kwargs: Any) -> "FakeConnection":
    calls.append({"dsn": dsn, "kwargs": dict(kwargs)})
    return FakeConnection(dsn)


def _translate(sql: str) -> str:
    return sql.replace("%s", "?")


def _table_of(sql: str) -> Optional[str]:
    match = re.search(rf"\b(?:from|into|update|join)\s+\"?({_IDENT})\"?", sql, re.IGNORECASE)
    if not match:
        return None
    name = match.group(1).lower()
    if name in ("information_schema", "sqlite_master", "pg_catalog"):
        return None
    return name


class FakeConnection:
    """One connection: acts as its own cursor, like the small surface the cloud code uses."""

    def __init__(self, dsn: str) -> None:
        self.dsn = dsn
        self.schema = "public"
        self._sqlite: Optional[sqlite3.Connection] = None
        self._sqlite_tx = False
        self._socket: Optional[_Database] = None
        self.settings: Dict[str, str] = {}
        self.in_transaction = False
        self.autocommit = True
        self._rows: List[Tuple[Any, ...]] = []
        self._description: Optional[List[Tuple[str]]] = None
        self._rowcount = 0
        self._closed = False
        self._held_lock: Optional[Tuple[str, threading.Lock]] = None

    # ---- DB-API surface -----------------------------------------------------------------------------
    def cursor(self) -> "FakeConnection":
        return self

    def commit(self) -> None:
        pass

    def rollback(self) -> None:
        pass

    def close(self) -> None:
        self._closed = True
        self._release_lock()
        if self._sqlite is not None:
            try:
                self._sqlite.close()
            except Exception:
                pass

    def _release_lock(self) -> None:
        held = self._held_lock
        if held is not None:
            self._held_lock = None
            held[1].release()

    def fetchone(self):
        if not self._rows:
            return None
        row = self._rows[0]
        self._rows = self._rows[1:]
        return row

    def fetchall(self):
        rows = self._rows
        self._rows = []
        return rows

    @property
    def description(self):
        return self._description

    @property
    def rowcount(self):
        return self._rowcount

    def _result(self, rows: Sequence[Tuple[Any, ...]] = (), description: Optional[List[Tuple[str]]] = None,
                rowcount: Optional[int] = None) -> "FakeConnection":
        self._rows = list(rows)
        self._description = description
        self._rowcount = len(self._rows) if rowcount is None else rowcount
        return self

    def _switch(self, schema: str) -> None:
        self.schema = schema
        self._sqlite_tx = False
        if self._sqlite is not None:
            try:
                self._sqlite.close()
            except Exception:
                pass
        self._socket = _db(schema)
        self._sqlite = self._socket.connection()

    def _sqlite_tx_end(self, statement: str) -> None:
        if self._sqlite is not None and self._sqlite_tx:
            try:
                self._sqlite.execute(statement)
            except sqlite3.Error:
                pass
        self._sqlite_tx = False

    # ---- the statements -----------------------------------------------------------------------------
    def execute(self, sql: str, params: Sequence[Any] = ()) -> "FakeConnection":
        if self._closed:
            raise FakeError("connection is closed")
        params = tuple(params or ())
        normalized = " ".join(str(sql).split())
        statements.append(normalized)
        lower = normalized.lower()
        if lower in ("begin", "begin immediate", "begin transaction"):
            self.in_transaction = True
            self._ensure_db()
            if not self._sqlite_tx:
                try:
                    self._sqlite.execute("BEGIN")
                    self._sqlite_tx = True
                except sqlite3.Error:
                    pass
            return self._result()
        if lower == "commit":
            self.in_transaction = False
            self.settings.pop(COMPANY_SETTING, None)
            self._sqlite_tx_end("COMMIT")
            self._release_lock()
            return self._result()
        if lower == "rollback":
            self.in_transaction = False
            self.settings.pop(COMPANY_SETTING, None)
            self._sqlite_tx_end("ROLLBACK")
            self._release_lock()
            return self._result()
        if lower.startswith("select set_config("):
            name, value = params[0], params[1]
            self.settings[str(name)] = str(value)
            return self._result([(value,)], [("set_config",)])
        if lower.startswith("select pg_advisory_xact_lock"):
            # SQLite has one writer, so the fake serialises transactions on one lock; real PostgreSQL
            # takes the per-company advisory lock in the same place.
            if self._held_lock is None:
                _WRITER_LOCK.acquire()
                self._held_lock = ("writer", _WRITER_LOCK)
            return self._result([], [("pg_advisory_xact_lock",)])
        if lower.startswith("select to_regprocedure("):
            return self._result([(None,)], [("to_regprocedure",)])
        if lower.startswith("select public.app_live_attach_events"):
            return self._result([(0,)], [("app_live_attach_events",)])
        if lower.startswith("create schema"):
            match = re.search(rf"schema(?:\s+if\s+not\s+exists)?\s+\"?({_IDENT})\"?", normalized, re.IGNORECASE)
            if match:
                _db(match.group(1).lower())
            return self._result(rowcount=0)
        if lower.startswith("set search_path"):
            match = re.search(rf"search_path\s+to\s+\"?({_IDENT})\"?", normalized, re.IGNORECASE)
            if match:
                self._switch(match.group(1).lower())
            return self._result(rowcount=0)
        if lower.startswith("select 1 from information_schema.schemata"):
            name = params[0] if params else None
            exists = name in _DATABASES or name == "public"
            return self._result([(1,)] if exists else [], [("?column?",)])
        if "from information_schema.tables" in lower:
            name = params[0] if params else ""
            self._ensure_db()
            cur = self._sqlite.execute("SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name=?", (name,))
            return self._result(cur.fetchall(), [("count",)])
        if lower.startswith("alter table"):
            match = re.search(rf"alter\s+table\s+\"?({_IDENT})\"?", normalized, re.IGNORECASE)
            self._ensure_db()
            if match and "row level security" in lower:
                self._socket.rls.add(match.group(1).lower())
            return self._result(rowcount=0)
        if lower.startswith("drop policy") or lower.startswith("create policy"):
            match = re.search(rf"\bon\s+\"?({_IDENT})\"?", normalized, re.IGNORECASE)
            self._ensure_db()
            if match:
                self._socket.rls.add(match.group(1).lower())
            return self._result(rowcount=0)
        if lower.startswith("grant "):
            return self._result(rowcount=0)
        if lower.startswith("create table") or lower.startswith("create index") or lower.startswith("drop table"):
            self._ensure_db()
            try:
                self._sqlite.execute(normalized)
            except sqlite3.Error as exc:
                raise FakeError(str(exc)) from None
            return self._result(rowcount=0)
        self._ensure_db()
        return self._run_company_statement(normalized, params)

    def _ensure_db(self) -> None:
        if self._sqlite is None:
            self._switch(self.schema)

    def _run_company_statement(self, normalized: str, params: Tuple[Any, ...]) -> "FakeConnection":
        lower = normalized.lower()
        table = _table_of(normalized)
        company = self.settings.get(COMPANY_SETTING, "")
        guarded = table is not None and table in (self._socket.rls if self._socket else set())
        if guarded and lower.startswith("insert"):
            self._check_insert(normalized, params, company, table)
        elif guarded and (lower.startswith("select") or lower.startswith("update") or lower.startswith("delete")):
            normalized, params = self._add_company_filter(normalized, params, company, table)
        sql = _translate(normalized)
        try:
            cursor = self._sqlite.execute(sql, params)
        except sqlite3.Error as exc:
            raise FakeError(str(exc)) from None
        if cursor.description:
            rows = cursor.fetchall()
            return self._result(rows, [(column[0],) for column in cursor.description], rowcount=len(rows))
        return self._result(rowcount=0 if cursor.rowcount is None or cursor.rowcount < 0 else cursor.rowcount)

    @staticmethod
    def _check_insert(normalized: str, params: Tuple[Any, ...], company: str, table: str) -> None:
        match = re.search(rf"insert\s+into\s+\"?{_IDENT}\"?\s*\(([^)]*)\)\s*values", normalized, re.IGNORECASE)
        if not match:
            raise FakeRlsError(f"new row violates row-level security policy for table {table}")
        columns = [part.strip().strip('"').lower() for part in match.group(1).split(",")]
        if "client_id" not in columns:
            raise FakeRlsError(f"new row violates row-level security policy for table {table}")
        position = columns.index("client_id")
        value = params[position] if position < len(params) else None
        if not company or value != company:
            raise FakeRlsError(f"new row violates row-level security policy for table {table}")

    @staticmethod
    def _add_company_filter(normalized: str, params: Tuple[Any, ...], company: str, table: str) -> Tuple[str, Tuple[Any, ...]]:
        alias_match = re.search(rf"\b(?:from|update)\s+\"?{table}\"?(?:\s+(?:as\s+)?({_IDENT}))?", normalized, re.IGNORECASE)
        alias = alias_match.group(1) if alias_match and alias_match.group(1) else table
        if alias.lower() in ("where", "order", "group", "limit", "set", "values"):
            alias = table
        column = f"{alias}.client_id"
        value = company if company else None
        lower = normalized.lower()
        if lower.startswith("select"):
            cut = len(normalized)
            for keyword in (" order by ", " limit ", " offset ", " group by ", " having "):
                position = lower.find(keyword)
                if position != -1:
                    cut = min(cut, position)
            head, tail = normalized[:cut], normalized[cut:]
            if " where " in head.lower():
                head = f"{head} AND {column} = ?"
            else:
                head = f"{head} WHERE {column} = ?"
            return head + tail, tuple(params) + (value,)
        if " where " in lower:
            return f"{normalized} AND {column} = ?", tuple(params) + (value,)
        return f"{normalized} WHERE {column} = ?", tuple(params) + (value,)
