"""F95: the cloud connection for the pinned engine's store (Supabase PostgreSQL, shared pooler).

    from engine.host.store_conn import CloudStoreConnector, CloudStoreHost, install_cloud_dialect

    install_cloud_dialect()             # gives ufa/core/store/dialect.py its Postgres branch
    host = CloudStoreHost(dsn=..., company_id="...")
    store = Store(host=host, now=...)   # the pack's own Store, unchanged

The connection is bound to one company and sets `app.company_id` at the start
of every transaction; the engine's own tables carry row rules comparing
`client_id` with it.  No table or data query of the engine's is written here.
"""
from .cloud import (
    COMPANY_SETTING,
    DEFAULT_DSN_ENV,
    DEFAULT_SCHEMA,
    POOLER_PORT,
    WORKER_ROLE,
    CloudConnection,
    CloudStoreConnector,
    CloudStoreError,
    CloudStoreHost,
    Cursor,
    Row,
    adapt_sql,
    apply_wall_policy,
    client_tables,
    install_cloud_dialect,
    wall_statements,
)

__all__ = [
    "COMPANY_SETTING",
    "DEFAULT_DSN_ENV",
    "DEFAULT_SCHEMA",
    "POOLER_PORT",
    "WORKER_ROLE",
    "CloudConnection",
    "CloudStoreConnector",
    "CloudStoreError",
    "CloudStoreHost",
    "Cursor",
    "Row",
    "adapt_sql",
    "apply_wall_policy",
    "client_tables",
    "install_cloud_dialect",
    "wall_statements",
]
