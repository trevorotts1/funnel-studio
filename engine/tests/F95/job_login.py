"""Opens a page job's own database login in a test, as apps/web/src/lib/job-runner.ts does it."""
from __future__ import annotations

import base64
import hashlib
import hmac
import os
import secrets
from types import SimpleNamespace


def verifier(password: str) -> str:
    salt = os.urandom(16)
    salted = hashlib.pbkdf2_hmac("sha256", password.encode(), salt, 4096)
    stored = hashlib.sha256(hmac.digest(salted, b"Client Key", "sha256")).digest()
    text = [base64.b64encode(part).decode() for part in (salt, stored, hmac.digest(salted, b"Server Key", "sha256"))]
    return f"SCRAM-SHA-256$4096:{text[0]}${text[1]}:{text[2]}"


def open_login(admin_dsn: str, job_id, attempt: int = 1, seconds: int = 600) -> SimpleNamespace:
    """Asked as service_role, the keeper's own database user."""
    import psycopg
    from psycopg.conninfo import make_conninfo

    password = secrets.token_urlsafe(32)
    with psycopg.connect(admin_dsn, autocommit=True) as admin:
        admin.execute("SET ROLE service_role")
        name = admin.execute("SELECT public.app_open_job_login(%s, %s, %s, %s)",
                             (job_id, attempt, seconds, verifier(password))).fetchone()[0]
    return SimpleNamespace(name=name, dsn=make_conninfo(admin_dsn, user=name, password=password))
