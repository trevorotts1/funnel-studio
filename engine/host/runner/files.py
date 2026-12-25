"""Company files for the sandbox runner.

A job fetches its run folder from the company's own folder and sends new and
changed files back to that same folder only. Nothing here ever crosses the
company prefix, follows a symlink out of the run folder, or logs a token.

The production adapter is Supabase Storage's REST API under the short allowed
address list (Design 4). Tests use MemoryCompanyFiles.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Dict, List, Protocol, Sequence, Tuple

ID_RE = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$")
BUCKET_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,62}$")
URL_RE = re.compile(r"^https://[A-Za-z0-9.-]+(?::\d+)?/?$")
MAX_OBJECTS = 5000
MAX_FOLDER_DEPTH = 32
MAX_FILE_BYTES = 64 * 1024 * 1024


class RunnerFilesError(Exception):
    """A file could not be read, or would leave the company's own folder."""


class FileNotThere(RunnerFilesError):
    """The company's files answered, and this file is not among them."""


@dataclass(frozen=True)
class FileFingerprint:
    sha256: str
    size: int


def check_id(value: object, field: str) -> str:
    if not isinstance(value, str) or not ID_RE.match(value):
        raise RunnerFilesError(f"{field} is not a plain id")
    return value


def run_folder_prefix(company_id: str, run_id: str) -> str:
    """The company's own run folder: companies/<company_id>/runs/<run_id>."""
    company = check_id(company_id, "company_id")
    run = check_id(run_id, "run_id")
    return f"companies/{company}/runs/{run}"


def safe_relative_path(relative: str) -> str:
    """A relative POSIX path that cannot climb out of its folder."""
    if not isinstance(relative, str) or not relative or "\x00" in relative or "\\" in relative:
        raise RunnerFilesError("a file path must be a plain relative path")
    if relative.startswith("/"):
        raise RunnerFilesError("a file path must be relative")
    parts = relative.split("/")
    for part in parts:
        if part in ("", ".", ".."):
            raise RunnerFilesError("a file path may not climb out of its folder")
    return "/".join(parts)


def safe_join(base: Path, relative: str) -> Path:
    """Join a relative path under base and prove the result stays inside it."""
    clean = safe_relative_path(relative)
    root = Path(base).resolve()
    target = (root / clean).resolve()
    try:
        target.relative_to(root)
    except ValueError:
        raise RunnerFilesError("a file path climbs out of its folder") from None
    return target


def scan_folder(root: Path) -> Dict[str, FileFingerprint]:
    """Every regular file under root, keyed by relative POSIX path; symlinks are skipped."""
    base = Path(root)
    found: Dict[str, FileFingerprint] = {}
    if not base.exists():
        return found
    for current, dirs, files in os.walk(base, followlinks=False):
        current_path = Path(current)
        dirs[:] = sorted(name for name in dirs if not (current_path / name).is_symlink())
        for name in sorted(files):
            path = current_path / name
            if path.is_symlink() or not path.is_file():
                continue
            relative = path.relative_to(base).as_posix()
            data = path.read_bytes()
            found[relative] = FileFingerprint(sha256=hashlib.sha256(data).hexdigest(), size=len(data))
    return found


def changed_files(before: Dict[str, FileFingerprint], after: Dict[str, FileFingerprint]) -> List[str]:
    """New and changed files, sorted; a deleted file is not sent back."""
    return sorted(
        relative
        for relative, fingerprint in after.items()
        if relative not in before or before[relative] != fingerprint
    )


class CompanyFiles(Protocol):
    def fetch_run_folder(self, company_id: str, run_id: str, dest_dir: Path) -> List[str]:
        ...

    def send_run_changes(self, company_id: str, run_id: str, changes: Sequence[Tuple[str, bytes]]) -> List[str]:
        ...


class MemoryCompanyFiles:
    """Stand-in company files for tests: objects keyed by full storage path."""

    def __init__(self) -> None:
        self.objects: Dict[str, bytes] = {}
        self.fetched: List[Tuple[str, str]] = []
        self.sent: List[str] = []

    def put(self, company_id: str, run_id: str, relative: str, data: bytes) -> str:
        key = f"{run_folder_prefix(company_id, run_id)}/{safe_relative_path(relative)}"
        self.objects[key] = data
        return key

    def put_raw(self, key: str, data: bytes) -> None:
        self.objects[key] = data

    def fetch_run_folder(self, company_id: str, run_id: str, dest_dir: Path) -> List[str]:
        prefix = run_folder_prefix(company_id, run_id) + "/"
        written: List[str] = []
        for key in sorted(self.objects):
            if not key.startswith(prefix):
                continue
            relative = safe_relative_path(key[len(prefix):])
            target = safe_join(dest_dir, relative)
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(self.objects[key])
            written.append(relative)
        self.fetched.append((company_id, run_id))
        return written

    def send_run_changes(self, company_id: str, run_id: str, changes: Sequence[Tuple[str, bytes]]) -> List[str]:
        prefix = run_folder_prefix(company_id, run_id) + "/"
        keys: List[str] = []
        for relative, data in changes:
            clean = safe_relative_path(relative)
            if not isinstance(data, (bytes, bytearray)):
                raise RunnerFilesError("a job file must be bytes")
            key = prefix + clean
            if not key.startswith(prefix):
                raise RunnerFilesError("a job file may go only to the company's own folder")
            self.objects[key] = bytes(data)
            self.sent.append(key)
            keys.append(key)
        return keys


class _SameAddress(urllib.request.HTTPRedirectHandler):
    """The job's token goes to the company files address only: a redirect is an answer here, and is never followed."""

    def redirect_request(self, *_):
        return None


class SupabaseStorageFiles:
    """Supabase Storage's REST API, kept inside one company's run folder."""

    def __init__(self, url: str, bucket: str, token: str, *, timeout: float = 30.0) -> None:
        if not isinstance(url, str) or not URL_RE.match(url):
            raise RunnerFilesError("the company files address must be an https address")
        if not isinstance(bucket, str) or not BUCKET_RE.match(bucket):
            raise RunnerFilesError("the company files bucket name is not a plain name")
        if not isinstance(token, str) or not token or len(token) > 8192:
            raise RunnerFilesError("the job files token is missing")
        self.base_url = url.rstrip("/")
        self.bucket = bucket
        self._token = token
        self.timeout = timeout

    def _request(self, method: str, path: str, *, body: bytes | None = None, json_body: object | None = None,
                 headers: Dict[str, str] | None = None) -> bytes:
        request_headers = {"Authorization": f"Bearer {self._token}"}
        if json_body is not None:
            body = json.dumps(json_body).encode("utf-8")
            request_headers["Content-Type"] = "application/json"
        if headers:
            request_headers.update(headers)
        request = urllib.request.Request(
            f"{self.base_url}{path}", data=body, method=method, headers=request_headers
        )
        try:
            with urllib.request.build_opener(_SameAddress).open(request, timeout=self.timeout) as answer:
                return answer.read()
        except urllib.error.HTTPError as error:
            # Supabase says 400 for a file that is not there, and names it in the body.
            if method == "GET" and (error.code == 404 or b"not_found" in error.read(2000)):
                raise FileNotThere("that file is not in the company's files") from None
            raise RunnerFilesError(f"company files request failed: {type(error).__name__}") from None
        except Exception as error:  # never put the token or URL query in the message
            raise RunnerFilesError(f"company files request failed: {type(error).__name__}") from None

    def object_key(self, company_id: str, run_id: str, relative: str) -> str:
        """The only key form this runner writes: inside the company's run folder."""
        prefix = run_folder_prefix(company_id, run_id)
        clean = safe_relative_path(relative)
        key = f"{prefix}/{clean}"
        if not key.startswith(prefix + "/"):
            raise RunnerFilesError("a job file may go only to the company's own folder")
        return key

    def _quoted(self, key: str) -> str:
        return urllib.parse.quote(key, safe="/")

    def _list_folder(self, prefix: str, depth: int = 0) -> List[str]:
        if depth > MAX_FOLDER_DEPTH:
            raise RunnerFilesError("the run folder is nested too deeply")
        keys: List[str] = []
        offset = 0
        while True:
            raw = self._request(
                "POST",
                f"/storage/v1/object/list/{self.bucket}",
                json_body={"prefix": prefix, "limit": 1000, "offset": offset, "sortBy": {"column": "name", "order": "asc"}},
            )
            entries = json.loads(raw.decode("utf-8")) if raw else []
            if not isinstance(entries, list):
                raise RunnerFilesError("company files returned an unexpected list")
            for entry in entries:
                if not isinstance(entry, dict) or not isinstance(entry.get("name"), str):
                    continue
                name = entry["name"]
                if "/" in name or name in ("", ".", ".."):
                    raise RunnerFilesError("company files returned an unsafe name")
                key = f"{prefix}{name}"
                if entry.get("id") is None:
                    keys.extend(self._list_folder(f"{key}/", depth + 1))
                else:
                    keys.append(key)
                    if len(keys) > MAX_OBJECTS:
                        raise RunnerFilesError("the run folder holds too many files")
            if len(entries) < 1000:
                break
            offset += len(entries)
        return keys

    def fetch_run_folder(self, company_id: str, run_id: str, dest_dir: Path) -> List[str]:
        prefix = run_folder_prefix(company_id, run_id)
        written: List[str] = []
        for key in self._list_folder(prefix + "/"):
            if not key.startswith(prefix + "/"):
                raise RunnerFilesError("a file came from outside the company's own run folder")
            relative = safe_relative_path(key[len(prefix) + 1:])
            data = self._request("GET", f"/storage/v1/object/{self.bucket}/{self._quoted(key)}")
            if len(data) > MAX_FILE_BYTES:
                raise RunnerFilesError("a job file is too big to bring into the sandbox")
            target = safe_join(dest_dir, relative)
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
            written.append(relative)
        return written

    def fetch_file(self, company_id: str, run_id: str, relative: str) -> bytes:
        """One file of the company's run folder."""
        return self._request("GET", f"/storage/v1/object/{self.bucket}/{self._quoted(self.object_key(company_id, run_id, relative))}")

    def send_run_changes(self, company_id: str, run_id: str, changes: Sequence[Tuple[str, bytes]]) -> List[str]:
        keys: List[str] = []
        for relative, data in changes:
            key = self.object_key(company_id, run_id, relative)
            if len(data) > MAX_FILE_BYTES:
                raise RunnerFilesError("a job file is too big to send back")
            self._request(
                "POST",
                f"/storage/v1/object/{self.bucket}/{self._quoted(key)}",
                body=bytes(data),
                headers={"Content-Type": "application/octet-stream", "x-upsert": "true"},
            )
            keys.append(key)
        return keys


def files_from_spec(files_config: Dict[str, object], environ: Dict[str, str]) -> CompanyFiles:
    """The production company files adapter: config from the job spec, token from env only."""
    token = environ.get("UFA_JOB_FILES_TOKEN")
    if not token:
        raise RunnerFilesError("the job's files token is missing")
    return SupabaseStorageFiles(
        str(files_config.get("url", "")),
        str(files_config.get("bucket", "")),
        token,
    )
