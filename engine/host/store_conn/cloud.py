"""F95: the cloud connection for the pinned engine's own store (Supabase PostgreSQL).

The engine's store code and its SQL statements are the pack's; nothing here
defines an engine table or a data query of its own.  This module is the
Postgres branch of the engine's `ufa/core/store/dialect.py` (which says the
Postgres branch belongs in phase two) plus the host connection the engine asks
for:

* `CloudStoreConnector` opens a connection as the plain worker database user
  through Supabase's shared pooler (port 6543), with prepared statements off
  (`prepare_threshold=None`), and sets `app.company_id` at the start of every
  transaction.  A connection is bound to one company; with no company set it
  reads and writes nothing.
* `install_cloud_dialect()` gives the engine's dialect module the Postgres
  branch of its functions.  The engine's own DDL creates its tables; after the
  six tables that carry `client_id` are created, row rules are switched on and
  forced for the worker user, comparing `client_id` with the company named for
  the transaction.  An engine bug that names another company therefore reads
  nothing and writes nothing.
* `CloudStoreHost` is the host adapter whose `store_connection()` the engine's
  `Store` calls; other host methods are passed to a base host when one is given.

No secret value is stored, printed or put in an error message.
"""
from __future__ import annotations

import importlib
import os
import re
from typing import Any, Iterable, List, Optional, Sequence, Tuple

DEFAULT_SCHEMA = "ufa"
DEFAULT_DSN_ENV = "UFA_WORKER_DB_URL"
COMPANY_SETTING = "app.company_id"
POOLER_PORT = 6543
WORKER_ROLE = "worker"

SCHEMA_RE = re.compile(r"^[a-z_][a-z0-9_]{0,62}$")
CREATE_TABLE_RE = re.compile(r"^\s*CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([a-z_][a-z0-9_]*)", re.IGNORECASE)
# PostgreSQL cannot infer a type for a parameter it only compares with NULL (`? IS NULL`).
IS_NULL_TEST_RE = re.compile(r"\s*IS\s+(?:NOT\s+)?NULL\b", re.IGNORECASE)


class CloudStoreError(Exception):
    """The cloud connection or its wall set-up could not be made.  Never carries a value."""


def _validate_ident(value: Any, what: str) -> str:
    if not isinstance(value, str) or not re.match(r"^[a-z_][a-z0-9_]{0,62}$", value):
        raise CloudStoreError(f"the {what} is not a plain lower-case name")
    return value


def _validated_schema(schema: Any) -> str:
    if not isinstance(schema, str) or not SCHEMA_RE.match(schema):
        raise CloudStoreError("the schema name is not a plain lower-case name")
    return schema


def adapt_sql(sql: str, values: Sequence[Any] = ()) -> Tuple[str, Tuple[Any, ...]]:
    """The dialect's `adapt`: turn the engine's `?` parameters into psycopg's `%s`."""
    if not isinstance(sql, str):
        raise CloudStoreError("a SQL statement must be text")
    out: List[str] = []
    quote: Optional[str] = None
    index = 0
    while index < len(sql):
        char = sql[index]
        if quote is not None:
            out.append(char)
            if char == quote:
                if index + 1 < len(sql) and sql[index + 1] == quote:
                    out.append(sql[index + 1])
                    index += 1
                else:
                    quote = None
        elif char in ("'", '"'):
            quote = char
            out.append(char)
        elif char == "?":
            out.append("CAST(%s AS TEXT)" if IS_NULL_TEST_RE.match(sql, index + 1) else "%s")
        else:
            out.append(char)
        index += 1
    return "".join(out), tuple(values)


class Row:
    """A returned row that can be read by column name (as sqlite3.Row) or by position."""

    __slots__ = ("_names", "_index", "_values")

    def __init__(self, names: Sequence[str], values: Sequence[Any]) -> None:
        self._names = tuple(names)
        self._index = {name: position for position, name in enumerate(self._names)}
        self._values = tuple(values)

    def __getitem__(self, key: Any) -> Any:
        if isinstance(key, int):
            return self._values[key]
        try:
            return self._values[self._index[key]]
        except KeyError:
            raise IndexError(f"no column {key!r}") from None

    def __len__(self) -> int:
        return len(self._values)

    def __iter__(self):
        return iter(self._values)

    def keys(self) -> Tuple[str, ...]:
        return self._names

    def values(self) -> Tuple[Any, ...]:
        return self._values

    def items(self) -> List[Tuple[str, Any]]:
        return list(zip(self._names, self._values))

    def get(self, key: str, default: Any = None) -> Any:
        position = self._index.get(key)
        return default if position is None else self._values[position]

    def __repr__(self) -> str:  # never print row values, which may hold a company's records
        return f"Row({len(self._values)} columns)"


class Cursor:
    """The cursor a store statement sees: fetchone, fetchall and rowcount."""

    def __init__(self, rows: Optional[List[Row]] = None, rowcount: int = 0, names: Sequence[str] = ()) -> None:
        self._rows = list(rows or [])
        self._position = 0
        self.rowcount = rowcount
        self.description = tuple(names) if names else None

    def fetchone(self) -> Optional[Row]:
        if self._position >= len(self._rows):
            return None
        row = self._rows[self._position]
        self._position += 1
        return row

    def fetchall(self) -> List[Row]:
        rows = self._rows[self._position:]
        self._position = len(self._rows)
        return rows

    def fetchmany(self, size: int = 1) -> List[Row]:
        rows = self._rows[self._position:self._position + size]
        self._position += len(rows)
        return rows

    def close(self) -> None:
        self._rows = []
        self._position = 0

    def __iter__(self):
        return iter(self.fetchall())


def _column_names(description: Any) -> List[str]:
    names: List[str] = []
    for column in description or ():
        name = getattr(column, "name", None)
        names.append(name if isinstance(name, str) else str(column[0]))
    return names


class CloudConnection:
    """One DB-API connection to the engine store, with the worker's company set."""

    def __init__(self, raw: Any, *, schema: str, company_id: Optional[str] = None, dynamic_company: bool = False) -> None:
        self.raw = raw
        self.schema = _validated_schema(schema)
        self.company_id = company_id if isinstance(company_id, str) and company_id.strip() else None
        self.dynamic_company = bool(dynamic_company)
        self.autocommit = True
        self._in_txn = False
        self._company_set = False
        self._closed = False

    # ---- raw driver helpers -------------------------------------------------------------------------
    def _raw_execute(self, sql: str, params: Sequence[Any] = ()) -> Any:
        cursor = self.raw.cursor()
        cursor.execute(sql, tuple(params))
        return cursor

    def _set_company(self, value: Optional[str]) -> None:
        self._raw_execute("SELECT set_config(%s, %s, true)", (COMPANY_SETTING, value or "")).fetchall()
        self._company_set = True

    def _short_tx_company(self, sql: str, params: Sequence[Any]) -> str:
        if self.company_id is not None:
            return self.company_id
        if self.dynamic_company and "client_id" in sql and params and isinstance(params[0], str):
            return params[0]
        return ""

    # ---- engine-facing connection API ---------------------------------------------------------------
    def execute(self, sql: str, params: Sequence[Any] = ()) -> Cursor:
        if self._closed:
            raise CloudStoreError("the cloud connection is closed")
        adapted, values = adapt_sql(sql, params)
        if not self._in_txn:
            self._raw_execute("BEGIN")
            try:
                self._set_company(self._short_tx_company(adapted, values))
                cursor = self._raw_execute(adapted, values)
                result = self._collect(cursor)
            except BaseException:
                self._raw_execute("ROLLBACK")
                self._company_set = False
                raise
            self._raw_execute("COMMIT")
            self._company_set = False
            return result
        cursor = self._raw_execute(adapted, values)
        return self._collect(cursor)

    def _collect(self, cursor: Any) -> Cursor:
        names = _column_names(getattr(cursor, "description", None))
        if names:
            rows = [Row(names, tuple(values)) for values in cursor.fetchall()]
            return Cursor(rows, rowcount=len(rows), names=names)
        rowcount = getattr(cursor, "rowcount", -1)
        return Cursor([], rowcount=0 if rowcount in (None, -1) else int(rowcount))

    def begin_write(self) -> None:
        if self._in_txn:
            raise CloudStoreError("a transaction is already open on this connection")
        self._raw_execute("BEGIN")
        self._in_txn = True
        self._company_set = False
        if self.company_id is not None:
            self._set_company(self.company_id)

    def lock_client(self, client_id: str) -> None:
        """Set the transaction's company and take the one-writer lock for it."""
        if not self._in_txn:
            raise CloudStoreError("the writer lock needs an open transaction")
        if self.dynamic_company:
            company = client_id if isinstance(client_id, str) and client_id.strip() else ""
            self._set_company(company)
        elif self.company_id is not None:
            company = self.company_id
            if not self._company_set:
                self._set_company(company)
        else:
            company = ""
            if not self._company_set:
                self._set_company("")
        key = f"ufa:{company}"
        self._raw_execute("SELECT pg_advisory_xact_lock(hashtextextended(%s, 0))", (key,)).fetchall()

    def commit(self) -> None:
        if not self._in_txn:
            return
        try:
            self._raw_execute("COMMIT")
        finally:
            self._in_txn = False
            self._company_set = False

    def rollback(self) -> None:
        if not self._in_txn:
            return
        try:
            self._raw_execute("ROLLBACK")
        finally:
            self._in_txn = False
            self._company_set = False

    def cursor(self) -> "_ConnectionCursor":
        return _ConnectionCursor(self)

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        try:
            self.raw.close()
        except Exception:
            pass

    @property
    def in_transaction(self) -> bool:
        return self._in_txn


class _ConnectionCursor:
    """Small DB-API cursor facade for callers that ask the connection for a cursor."""

    def __init__(self, connection: CloudConnection) -> None:
        self._connection = connection
        self._cursor = Cursor()

    def execute(self, sql: str, params: Sequence[Any] = ()) -> "_ConnectionCursor":
        self._cursor = self._connection.execute(sql, params)
        return self

    def fetchone(self) -> Optional[Row]:
        return self._cursor.fetchone()

    def fetchall(self) -> List[Row]:
        return self._cursor.fetchall()

    @property
    def rowcount(self) -> int:
        return self._cursor.rowcount

    @property
    def description(self):
        return self._cursor.description

    def close(self) -> None:
        self._cursor.close()


def _load_psycopg() -> Any:
    try:
        return importlib.import_module("psycopg")
    except ImportError as exc:
        raise CloudStoreError("psycopg is needed for the cloud connection; install engine/requirements.txt") from exc


class CloudStoreConnector:
    """The StoreConnector for the cloud: opens a worker connection bound to one company."""

    def __init__(self, dsn: Optional[str] = None, *, schema: str = DEFAULT_SCHEMA, company_id: Optional[str] = None,
                 dynamic_company: bool = False, dsn_env: str = DEFAULT_DSN_ENV, driver: Any = None,
                 connect_timeout: float = 15.0) -> None:
        self.dsn = dsn
        self.schema = _validated_schema(schema)
        self.company_id = company_id if isinstance(company_id, str) and company_id.strip() else None
        self.dynamic_company = bool(dynamic_company)
        self.dsn_env = dsn_env
        self.driver = driver
        self.connect_timeout = connect_timeout

    def _dsn(self) -> str:
        value = self.dsn if self.dsn is not None else os.environ.get(self.dsn_env)
        if not isinstance(value, str) or not value.strip():
            raise CloudStoreError(f"no worker database connection is configured ({self.dsn_env} is empty)")
        return value

    def connect(self, path: Optional[str] = None) -> CloudConnection:
        """Open a connection; `path`, when given, names this connection's schema (as on a box it named the file)."""
        schema = _validated_schema(path if path is not None else self.schema)
        driver = self.driver if self.driver is not None else _load_psycopg()
        raw = driver.connect(
            self._dsn(),
            autocommit=True,
            prepare_threshold=None,
            connect_timeout=self.connect_timeout,
        )
        try:
            self._prepare(raw, schema)
        except BaseException:
            try:
                raw.close()
            except Exception:
                pass
            raise
        return CloudConnection(raw, schema=schema, company_id=self.company_id, dynamic_company=self.dynamic_company)

    @staticmethod
    def _prepare(raw: Any, schema: str) -> None:
        cursor = raw.cursor()
        cursor.execute("SELECT 1 FROM information_schema.schemata WHERE schema_name = %s", (schema,))
        exists = cursor.fetchone() is not None
        if not exists:
            try:
                cursor.execute(f'CREATE SCHEMA "{schema}"')
            except Exception as exc:
                raise CloudStoreError(
                    f"the cloud schema {schema!r} is absent and could not be created; create it and grant it to the worker user"
                ) from None
        cursor.execute(f'SET search_path TO "{schema}", public')


class CloudStoreHost:
    """A host whose store_connection() is the cloud worker connection for one company."""

    name = "funnel-studio-cloud"

    def __init__(self, *, dsn: Optional[str] = None, company_id: Optional[str] = None, schema: str = DEFAULT_SCHEMA,
                 connector: Optional[CloudStoreConnector] = None, base_host: Any = None,
                 dynamic_company: bool = False) -> None:
        self.connector = connector if connector is not None else CloudStoreConnector(
            dsn, schema=schema, company_id=company_id, dynamic_company=dynamic_company,
        )
        self.base_host = base_host

    def store_connection(self) -> CloudConnection:
        return self.connector.connect()

    def __getattr__(self, name: str) -> Any:
        base = self.__dict__.get("base_host")
        if base is not None:
            return getattr(base, name)
        raise AttributeError(name)


# ---- the Postgres branch of the pinned engine's dialect.py ---------------------------------------------
def client_tables(ddl: Iterable[str]) -> List[str]:
    """The engine tables that carry `client_id` (everything except the store-wide stamp table)."""
    names: List[str] = []
    for statement in ddl:
        match = CREATE_TABLE_RE.match(statement)
        if match and "client_id" in statement:
            name = _validate_ident(match.group(1), "table name")
            if name not in names:
                names.append(name)
    return names


def wall_statements(table: str) -> Tuple[str, ...]:
    """Row rules for one engine table, owned by the cloud connection and compared with the company set."""
    table = _validate_ident(table, "table name")
    quoted = f'"{table}"'
    predicate = f"client_id = nullif(current_setting('{COMPANY_SETTING}', true), '')"
    return (
        f"ALTER TABLE {quoted} ENABLE ROW LEVEL SECURITY",
        f"ALTER TABLE {quoted} FORCE ROW LEVEL SECURITY",
        f"DROP POLICY IF EXISTS engine_worker_company ON {quoted}",
        f"CREATE POLICY engine_worker_company ON {quoted} FOR ALL TO {WORKER_ROLE} "
        f"USING ({predicate}) WITH CHECK ({predicate})",
        f"GRANT SELECT, INSERT, UPDATE, DELETE ON {quoted} TO {WORKER_ROLE}",
    )


def apply_wall_policy(connection: Any, table: str) -> None:
    for statement in wall_statements(table):
        connection.execute(statement)


def _attach_live_events(connection: Any) -> None:
    """F105's function attaches live broadcasts to the engine's events table once it exists."""
    row = connection.execute("SELECT to_regprocedure('public.app_live_attach_events()')").fetchone()
    if row and row[0]:
        try:
            connection.execute("SELECT public.app_live_attach_events()").fetchall()
        except Exception:
            pass


def _apply_session_walls(connection: Any) -> None:
    """0011's function lets each company's signed-in session read its own engine rows once the tables exist."""
    row = connection.execute("SELECT to_regprocedure('public.app_engine_walls()')").fetchone()
    if row and row[0]:
        connection.execute("SELECT public.app_engine_walls()").fetchall()


def install_cloud_dialect(store_module: Any = None, *, attach_live: bool = True) -> Any:
    """Give the pinned engine's `ufa/core/store/dialect.py` its Postgres branch, leaving its constants intact."""
    if store_module is None:
        try:
            store_module = importlib.import_module("ufa.core.store")
        except ImportError as exc:
            raise CloudStoreError("the pinned engine is not on sys.path; unpack the pack and add its 86-ultimate-funnel-ai folder") from exc
    dialect = getattr(store_module, "dialect", None)
    if dialect is None:
        dialect = importlib.import_module(f"{store_module.__name__}.dialect")
    if getattr(dialect, "_ufa_cloud_installed", False):
        return dialect
    engine_ddl = tuple(getattr(dialect, "DDL", ()))
    if not engine_ddl:
        raise CloudStoreError("the engine dialect has no DDL to create its tables")
    tables = client_tables(engine_ddl)
    if not tables:
        raise CloudStoreError("the engine dialect names no table with client_id")

    def adapt(sql, values=()):
        return adapt_sql(sql, values)

    def connect(path=None, **kwargs):
        connector = CloudStoreConnector(schema=path if isinstance(path, str) and SCHEMA_RE.match(path) else DEFAULT_SCHEMA, **kwargs)
        return connector.connect()

    def has_table(connection, name):
        row = connection.execute(
            "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = %s",
            (name,),
        ).fetchone()
        return bool(row and row[0])

    def create_tables(connection):
        for statement in engine_ddl:
            connection.execute(statement)
        for table in tables:
            apply_wall_policy(connection, table)
        _apply_session_walls(connection)
        if attach_live:
            _attach_live_events(connection)

    def begin_write(connection):
        connection.begin_write()

    def lock_client(connection, client_id):
        connection.lock_client(client_id)

    def commit(connection):
        connection.commit()

    def rollback(connection):
        connection.rollback()

    dialect.adapt = adapt
    dialect.connect = connect
    dialect.has_table = has_table
    dialect.create_tables = create_tables
    dialect.begin_write = begin_write
    dialect.lock_client = lock_client
    dialect.commit = commit
    dialect.rollback = rollback
    dialect._ufa_cloud_installed = True
    return dialect
