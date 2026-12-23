"""Supabase's own sign-in service for the walk: only the calls the app makes, over the walk's database.

It is outside the app, so it is stood in for, but nothing it says is made up: people live in auth.users, a code works
once, and every token goes through the project's real custom_access_token_hook, as in a Supabase project.
Settings: WALK_PG_DSN, WALK_JWT_SECRET, WALK_PORT.
"""
import base64
import hashlib
import hmac
import json
import os
import re
import secrets
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

import psycopg
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb

DSN = os.environ["WALK_PG_DSN"]
KEY = os.environ["WALK_JWT_SECRET"].encode()


def b64(raw):
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


def sign(claims):
    body = b64(b'{"alg":"HS256","typ":"JWT"}') + "." + b64(json.dumps(claims).encode())
    return body + "." + b64(hmac.new(KEY, body.encode(), hashlib.sha256).digest())


def read(token):
    try:
        body, mark = token.rsplit(".", 1)
        if not hmac.compare_digest(mark, b64(hmac.new(KEY, body.encode(), hashlib.sha256).digest())):
            return None
        part = body.split(".")[1]
        claims = json.loads(base64.urlsafe_b64decode(part + "=" * (-len(part) % 4)))
        return claims if claims.get("exp", 0) > time.time() else None
    except (ValueError, IndexError):
        return None


def totp(key):
    """The six numbers an authenticator app shows (RFC 6238), now and 30 seconds ago."""
    for step in (int(time.time()) // 30, int(time.time()) // 30 - 1):
        mark = hmac.new(base64.b32decode(key), step.to_bytes(8, "big"), hashlib.sha1).digest()
        at = mark[-1] & 15
        yield f"{(int.from_bytes(mark[at:at + 4], 'big') & 0x7FFFFFFF) % 10**6:06d}"


def person(row):
    return {"id": str(row["id"]), "aud": "authenticated", "role": "authenticated", "email": row["email"],
            "app_metadata": row["app_metadata"], "user_metadata": {}, "identities": [],
            "factors": [{k: v for k, v in f.items() if k != "key"} for f in row["factors"]],
            "created_at": row["created_at"].isoformat()}


def session(db, row, aal="aal1"):
    now = int(time.time())
    claims = {"sub": str(row["id"]), "aud": "authenticated", "role": "authenticated", "email": row["email"], "phone": "",
              "iat": now, "exp": now + 3600, "aal": aal, "session_id": str(uuid.uuid4()), "is_anonymous": False,
              "app_metadata": row["app_metadata"], "user_metadata": {}}
    with db.transaction():
        db.execute("set local role supabase_auth_admin")
        event = db.execute("select public.custom_access_token_hook(%s) as event", (Jsonb(
            {"user_id": str(row["id"]), "claims": claims, "authentication_method": "otp"}),)).fetchone()["event"]
    return {"access_token": sign(event["claims"]), "token_type": "bearer", "expires_in": 3600, "expires_at": now + 3600,
            "refresh_token": secrets.token_urlsafe(16), "user": person(row)}


def one_time_code(db, user_id, code):
    db.execute("insert into auth.one_time_codes (code_hash, user_id) values (%s, %s)", (code, user_id))
    return code


def second_step(db, method, path, body, claims):
    """An authenticator app as the second step, asked for as the person: a verified one cannot be added to without it."""
    row = db.execute("select * from auth.users where id = %s", (claims["sub"],)).fetchone()
    _, _, wanted, action = (path + "///").split("/")[:4]
    factors, chosen = row["factors"], next((f for f in row["factors"] if f["id"] == wanted), None)
    if claims.get("aal") != "aal2" and any(f["status"] == "verified" for f in factors) and method + action in ("POST", "DELETE"):
        return 403, {"error_code": "insufficient_aal", "msg": "AAL2 session is required"}
    if wanted and not chosen:
        return 404, {"error_code": "mfa_factor_not_found", "msg": "Factor not found"}
    out = {"id": wanted}
    if not wanted:
        key = base64.b32encode(secrets.token_bytes(20)).decode()
        chosen = {"id": str(uuid.uuid4()), "factor_type": "totp", "status": "unverified", "friendly_name": "", "key": key}
        factors.append(chosen)
        out = {"id": chosen["id"], "type": "totp", "totp": {"qr_code": "<svg></svg>", "secret": key, "uri": "otpauth://totp/walk"}}
    elif method == "DELETE":
        factors.remove(chosen)
    elif action == "challenge":
        return 200, {"id": str(uuid.uuid4()), "type": "totp", "expires_at": int(time.time()) + 300}
    elif body.get("code") not in totp(chosen["key"]):
        return 422, {"error_code": "mfa_verification_failed", "msg": "Invalid TOTP code entered"}
    else:
        chosen["status"] = "verified"
    row = db.execute("update auth.users set factors = %s where id = %s returning *", (Jsonb(factors), row["id"])).fetchone()
    return 200, session(db, row, "aal2") if action == "verify" else out


def answer(db, method, path, query, body, claims):
    find = "select * from auth.users where "
    if path.startswith("/admin/"):
        if not claims or claims.get("role") != "service_role":
            return 403, {"code": 403, "error_code": "not_admin", "msg": "User not allowed"}
        if (method, path) == ("GET", "/admin/users"):
            rows = db.execute("select * from auth.users order by created_at").fetchall() if query.get("page") == ["1"] else []
            return 200, {"users": [person(r) for r in rows], "aud": "authenticated"}
        if (method, path) == ("POST", "/admin/users"):
            row = db.execute("insert into auth.users (email) values (%s) on conflict do nothing returning *",
                             (body["email"].lower(),)).fetchone()
            return (200, person(row)) if row else (422, {"error_code": "email_exists", "msg": "Already registered"})
        if (method, path) == ("POST", "/admin/generate_link"):
            row = db.execute(find + "email = %s", (body["email"].lower(),)).fetchone()
            code = one_time_code(db, row["id"], secrets.token_hex(28))
            return 200, {**person(row), "action_link": "", "email_otp": "", "hashed_token": code, "redirect_to": "",
                         "verification_type": body["type"]}
        found = re.fullmatch(r"/admin/users/([0-9a-f-]{36})", path)
        if found and method == "PUT":
            db.execute("update auth.users set app_metadata = app_metadata || %s where id = %s",
                       (Jsonb(body.get("app_metadata") or {}), found[1]))
        row = db.execute(find + "id = %s", (found[1],)).fetchone() if found else None
        return (200, person(row)) if row else (404, {"error_code": "user_not_found", "msg": "User not found"})
    if (method, path) == ("POST", "/otp"):
        row = db.execute(find + "email = %s", (body["email"].lower(),)).fetchone()
        if not row:
            return 422, {"error_code": "otp_disabled", "msg": "Signups not allowed for otp"}
        code = f"{secrets.randbelow(10**6):06d}"
        one_time_code(db, row["id"], row["email"] + code)
        db.execute("insert into auth.sent_mail (email, code) values (%s, %s)", (row["email"], code))
        return 200, {}
    if (method, path) == ("POST", "/verify"):
        row = db.execute("update auth.one_time_codes c set used = true from auth.users u where c.code_hash = %s "
                         "and not c.used and u.id = c.user_id returning u.*", (
                             body.get("token_hash") or body.get("email", "").lower() + body.get("token", ""),)).fetchone()
        return (200, session(db, row)) if row else (403, {"error_code": "otp_expired", "msg": "Token has expired"})
    if (method, path) == ("GET", "/user"):
        row = db.execute(find + "id = %s", (claims["sub"],)).fetchone() if claims and claims.get("sub") else None
        return (200, person(row)) if row else (403, {"error_code": "bad_jwt", "msg": "invalid JWT"})
    if path.startswith("/factors") and claims and claims.get("sub"):
        return second_step(db, method, path, body, claims)
    # Not a Supabase call: the walk's support person after both sign-in steps.
    if (method, path) == ("POST", "/walk/two-step-session") and claims and claims.get("role") == "service_role":
        return 200, session(db, db.execute(find + "email = %s", (body["email"],)).fetchone(), "aal2")
    return 404, {"error_code": "not_in_the_walk", "msg": f"{method} {path} is not stood in for"}


class Handler(BaseHTTPRequestHandler):
    def reply(self):
        url = urlsplit(self.path)
        raw = self.rfile.read(int(self.headers.get("content-length") or 0))
        claims = read((self.headers.get("authorization") or "").removeprefix("Bearer "))
        with psycopg.connect(DSN, autocommit=True, row_factory=dict_row) as db:
            status, out = answer(db, self.command, url.path, parse_qs(url.query), json.loads(raw or b"{}"), claims)
        data = json.dumps(out).encode()
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    do_GET = do_POST = do_PUT = do_DELETE = reply

    def log_message(self, *args):
        pass


ThreadingHTTPServer(("127.0.0.1", int(os.environ["WALK_PORT"])), Handler).serve_forever()
