#!/usr/bin/env python3
"""F95: fetch the pinned engine pack, check it, and unpack it outside the repository.

`engine/pin.json` holds exactly three facts: the pack's version, the onboarding
commit it was built from, and the archive's sha256 digest.  This module:

* downloads (or reads) the archive named by the pin;
* refuses it, naming the differing file and unpacking nothing, when the archive
  digest, the pack manifest, or any file's digest differs from the pin;
* checks every path in the archive is relative and safe, and that its members
  are exactly the files the archive's own `pack-manifest.json` lists;
* unpacks only after every check passed, into a folder outside the repository.

Standard library only.  The pin, the archive and the unpacked folder are never
written into the repository.  No secret value is logged or printed.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import sys
import tarfile
import tempfile
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path, PurePosixPath
from typing import Any, Dict, List, NamedTuple, Optional

REPO_ROOT = Path(__file__).resolve().parents[1]
DEFAULT_PIN = REPO_ROOT / "engine" / "pin.json"
DEFAULT_ONBOARDING_REPO = "trevorotts1/openclaw-onboarding"
ARCHIVE_TEMPLATE = "ultimate-funnel-pack-{version}.tar.gz"
MANIFEST_MEMBER = "pack-manifest.json"
PACK_NAME = "ultimate-funnel-ai"
PACK_FORMAT = 1
CHUNK = 1024 * 1024
TOKEN_ENV = "UFA_PACK_TOKEN"
GITHUB_API = "https://api.github.com"
RELEASE_FILE_RE = re.compile(r"^https://github\.com/([^/]+/[^/]+)/releases/download/([^/]+)/([^/]+)$")

VERSION_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
COMMIT_RE = re.compile(r"^[0-9a-f]{40}$")
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
PIN_ALIASES = {
    "version": ("version",),
    "commit": ("commit", "source_commit", "onboarding_commit"),
    "sha256": ("sha256", "archive_sha256", "digest"),
}
PIN_FIELDS = {alias for names in PIN_ALIASES.values() for alias in names}
SKILL_FOLDERS = {
    6: "06-ghl-install-pages",
    44: "44-convert-and-flow-operator",
    71: "71-blackceo-signature-page",
    86: "86-ultimate-funnel-ai",
}


class PackError(Exception):
    """The pack could not be fetch-checked, verified or unpacked.  Nothing was unpacked."""


class Pin(NamedTuple):
    version: str
    commit: str
    sha256: str


def archive_name(pin: Pin) -> str:
    return ARCHIVE_TEMPLATE.format(version=pin.version)


def load_pin(path: Optional[os.PathLike | str] = None) -> Pin:
    """Read and check engine/pin.json: exactly the version, the commit and the digest."""
    pin_path = Path(path) if path is not None else DEFAULT_PIN
    try:
        raw = json.loads(pin_path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise PackError(f"the pin {pin_path.name} could not be read: {exc}") from None
    if not isinstance(raw, dict):
        raise PackError("the pin must be a JSON object with version, commit and sha256")
    unknown = sorted(set(raw) - PIN_FIELDS)
    if unknown:
        raise PackError(f"the pin has an unknown field {unknown[0]!r}")
    values: Dict[str, Any] = {}
    for field, aliases in PIN_ALIASES.items():
        present = [alias for alias in aliases if alias in raw]
        if len(present) != 1:
            raise PackError(f"the pin must name {field} once (found {len(present)} matching fields)")
        values[field] = raw[present[0]]
    version, commit, digest = values["version"], values["commit"], values["sha256"]
    if not isinstance(version, str) or not VERSION_RE.match(version):
        raise PackError("the pin version is not a plain version name")
    if not isinstance(commit, str) or not COMMIT_RE.match(commit):
        raise PackError("the pin commit is not a 40-character lowercase git commit")
    if not isinstance(digest, str) or not SHA256_RE.match(digest):
        raise PackError("the pin sha256 is not a 64-character lowercase sha256 digest")
    return Pin(version=version, commit=commit, sha256=digest)


def default_release_urls(pin: Pin, repo: str = DEFAULT_ONBOARDING_REPO) -> List[str]:
    """The release asset addresses F114 publishes, the exact commit first: a version's tag can hold an older pack."""
    name = archive_name(pin)
    base = f"https://github.com/{repo}/releases/download"
    return [f"{base}/ufa-pack-{pin.commit[:12]}/{name}", f"{base}/ufa-pack-v{pin.version}/{name}"]


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(CHUNK), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _github_request(url: str, token: str, accept: str) -> urllib.request.Request:
    request = urllib.request.Request(url, headers={"User-Agent": "ufa-fetch-pack/1", "Accept": accept})
    # Unredirected: GitHub sends the file from another host, which must not get the key and refuses a second sign-in.
    request.add_unredirected_header("Authorization", f"Bearer {token}")
    return request


def _request_for(source: str, token: Optional[str], timeout: float) -> urllib.request.Request:
    """The request for one address.  The key goes to GitHub's API only, the one door of a private repository's release."""
    release = RELEASE_FILE_RE.match(source)
    if token and release:
        repo, tag, name = release.groups()
        listing = _github_request(f"{GITHUB_API}/repos/{repo}/releases/tags/{tag}", token, "application/vnd.github+json")
        with urllib.request.urlopen(listing, timeout=timeout) as response:
            source = next(asset["url"] for asset in json.load(response)["assets"] if asset["name"] == name)
    if token and source.startswith(f"{GITHUB_API}/"):
        return _github_request(source, token, "application/octet-stream")
    return urllib.request.Request(source, headers={"User-Agent": "ufa-fetch-pack/1"})


def _download_to(source: str, dest_dir: Optional[str], token: Optional[str], timeout: float) -> Path:
    """Copy one local archive or stream one URL into a temporary file.  Returns its path."""
    parsed = urllib.parse.urlparse(source)
    fd, temp_name = tempfile.mkstemp(prefix="ufa-pack-src-", suffix=".tar.gz", dir=dest_dir)
    os.close(fd)
    temp_path = Path(temp_name)
    try:
        if parsed.scheme in ("http", "https"):
            with urllib.request.urlopen(_request_for(source, token, timeout), timeout=timeout) as response, temp_path.open("wb") as out:
                shutil.copyfileobj(response, out, CHUNK)
        elif parsed.scheme == "file":
            local = Path(urllib.request.url2pathname(parsed.path))
            with local.open("rb") as fh, temp_path.open("wb") as out:
                shutil.copyfileobj(fh, out, CHUNK)
        else:
            local = Path(source)
            with local.open("rb") as fh, temp_path.open("wb") as out:
                shutil.copyfileobj(fh, out, CHUNK)
    except Exception as exc:
        temp_path.unlink(missing_ok=True)
        raise PackError(f"the pack archive {Path(parsed.path).name or 'archive'} could not be fetched: {type(exc).__name__} {getattr(exc, 'code', '')}".rstrip()) from None
    return temp_path


def download_archive(pin: Pin, source: Optional[str] = None, *, repo: str = DEFAULT_ONBOARDING_REPO,
                     token: Optional[str] = None, timeout: float = 120) -> Path:
    """Fetch the archive to a temporary file and check the archive digest against the pin."""
    token = token if token is not None else os.environ.get(TOKEN_ENV)
    candidates = [source] if source else default_release_urls(pin, repo)
    last: Optional[Exception] = None
    for candidate in candidates:
        try:
            temp_path = _download_to(candidate, None, token, timeout)
        except PackError as exc:
            last = exc
            continue
        actual = _sha256_file(temp_path)
        if actual != pin.sha256:
            temp_path.unlink(missing_ok=True)
            raise PackError(
                f"the pack archive {archive_name(pin)} does not match engine/pin.json: "
                f"expected sha256 {pin.sha256}, got {actual}; nothing was unpacked"
            )
        return temp_path
    raise PackError(f"{last}; see 'The engine pack' in docs/RELEASING.md")


def safe_member_name(name: Any) -> str:
    """A relative POSIX path with no parent steps, backslashes, NUL or empty parts."""
    if not isinstance(name, str) or not name or name.startswith("/") or "\\" in name or "\x00" in name:
        raise PackError(f"the archive member {name!r} is not a safe relative path; nothing was unpacked")
    pure = PurePosixPath(name)
    if pure.is_absolute() or any(part in ("", ".", "..") for part in pure.parts) or pure.as_posix() != name:
        raise PackError(f"the archive member {name!r} is not a safe relative path; nothing was unpacked")
    return name


def _manifest_from_tar(tar: tarfile.TarFile, pin: Pin) -> tuple[Dict[str, Any], Dict[str, tarfile.TarInfo]]:
    members: Dict[str, tarfile.TarInfo] = {}
    for member in tar.getmembers():
        name = safe_member_name(member.name)
        if name in members:
            raise PackError(f"the archive holds {name!r} twice; nothing was unpacked")
        if not member.isfile():
            raise PackError(f"the archive member {name!r} is not a regular file; nothing was unpacked")
        members[name] = member
    if MANIFEST_MEMBER not in members:
        raise PackError(f"the archive has no {MANIFEST_MEMBER}; nothing was unpacked")
    handle = tar.extractfile(members[MANIFEST_MEMBER])
    if handle is None:
        raise PackError(f"the archive's {MANIFEST_MEMBER} could not be read; nothing was unpacked")
    try:
        manifest = json.loads(handle.read().decode("utf-8"))
    except (UnicodeDecodeError, ValueError) as exc:
        raise PackError(f"the archive's {MANIFEST_MEMBER} is not readable JSON: {exc}; nothing was unpacked") from None
    if not isinstance(manifest, dict):
        raise PackError(f"{MANIFEST_MEMBER} is not a JSON object; nothing was unpacked")
    if manifest.get("pack") != PACK_NAME or manifest.get("format") != PACK_FORMAT:
        raise PackError(f"{MANIFEST_MEMBER} is not {PACK_NAME} format {PACK_FORMAT}; nothing was unpacked")
    if manifest.get("version") != pin.version:
        raise PackError(
            f"{MANIFEST_MEMBER} does not match engine/pin.json: version {manifest.get('version')!r} != {pin.version!r}; nothing was unpacked"
        )
    if manifest.get("source_commit") != pin.commit:
        raise PackError(
            f"{MANIFEST_MEMBER} does not match engine/pin.json: commit {manifest.get('source_commit')!r} != {pin.commit!r}; nothing was unpacked"
        )
    rows = manifest.get("files")
    if not isinstance(rows, list) or not rows:
        raise PackError(f"{MANIFEST_MEMBER} lists no files; nothing was unpacked")
    return manifest, members


def _expected_files(manifest: Dict[str, Any]) -> Dict[str, Dict[str, Any]]:
    expected: Dict[str, Dict[str, Any]] = {}
    for index, row in enumerate(manifest["files"]):
        if not isinstance(row, dict):
            raise PackError(f"{MANIFEST_MEMBER} files[{index}] is not an object; nothing was unpacked")
        path = safe_member_name(row.get("path"))
        if path == MANIFEST_MEMBER or path in expected:
            raise PackError(f"{MANIFEST_MEMBER} lists {path!r} wrongly; nothing was unpacked")
        digest, size, mode = row.get("sha256"), row.get("size"), row.get("mode")
        if not isinstance(digest, str) or not SHA256_RE.match(digest):
            raise PackError(f"{MANIFEST_MEMBER} has no valid sha256 for {path!r}; nothing was unpacked")
        if not isinstance(size, int) or isinstance(size, bool) or size < 0:
            raise PackError(f"{MANIFEST_MEMBER} has no valid size for {path!r}; nothing was unpacked")
        if mode not in ("100644", "100755"):
            raise PackError(f"{MANIFEST_MEMBER} has no valid mode for {path!r}; nothing was unpacked")
        expected[path] = {"path": path, "sha256": digest, "size": size, "mode": mode}
    return expected


def verify_archive(archive: Path, pin: Pin) -> tuple[Dict[str, Any], Dict[str, Dict[str, Any]], List[tarfile.TarInfo]]:
    """Check every file and the manifest without writing anything.  Raises PackError naming the file."""
    try:
        tar = tarfile.open(archive, "r:gz")
    except (OSError, tarfile.TarError) as exc:
        raise PackError(f"the pack archive {archive.name!r} is not a readable .tar.gz: {exc}; nothing was unpacked") from None
    with tar:
        manifest, members = _manifest_from_tar(tar, pin)
        expected = _expected_files(manifest)
        actual_names = set(members) - {MANIFEST_MEMBER}
        missing = sorted(set(expected) - actual_names)
        if missing:
            raise PackError(f"pack file {missing[0]!r} is listed in {MANIFEST_MEMBER} but missing from the archive; nothing was unpacked")
        extra = sorted(actual_names - set(expected))
        if extra:
            raise PackError(f"archive member {extra[0]!r} is not listed in {MANIFEST_MEMBER}; nothing was unpacked")
        order: List[tarfile.TarInfo] = []
        for path in sorted(expected):
            member = members[path]
            handle = tar.extractfile(member)
            if handle is None:
                raise PackError(f"pack file {path!r} could not be read; nothing was unpacked")
            data = handle.read()
            actual_digest = hashlib.sha256(data).hexdigest()
            row = expected[path]
            if actual_digest != row["sha256"] or len(data) != row["size"]:
                raise PackError(f"pack file {path!r} does not match the pin: expected sha256 {row['sha256']}, got {actual_digest}; nothing was unpacked")
            if (member.mode & 0o777) != (int(row["mode"], 8) & 0o777):
                raise PackError(f"pack file {path!r} has mode {oct(member.mode & 0o777)} but the pack lists {row['mode']}; nothing was unpacked")
            order.append(member)
        return manifest, expected, order


def verify_and_unpack(archive: Path | str, pin: Pin, dest: Path | str) -> Dict[str, Any]:
    """Verify every digest, then unpack into `dest` (which must not exist and must be outside the repository)."""
    archive = Path(archive)
    dest = Path(dest)
    if dest.exists():
        raise PackError(f"the unpack folder {dest.name!r} already exists")
    resolved_dest = dest.resolve()
    repo = REPO_ROOT.resolve()
    if resolved_dest == repo or repo in resolved_dest.parents:
        raise PackError("the unpacked pack must live outside the repository")
    manifest, expected, _ = verify_archive(archive, pin)

    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = Path(tempfile.mkdtemp(prefix=".ufa-pack-", dir=str(dest.parent)))
    try:
        with tarfile.open(archive, "r:gz") as tar:
            manifest_member = next((m for m in tar.getmembers() if m.name == MANIFEST_MEMBER), None)
            if manifest_member is None:
                raise PackError(f"{MANIFEST_MEMBER} vanished from the archive; nothing was unpacked")
            (tmp / MANIFEST_MEMBER).write_bytes(tar.extractfile(manifest_member).read())
            os.chmod(tmp / MANIFEST_MEMBER, 0o644)
            for name, row in sorted(expected.items()):
                handle = tar.extractfile(name)
                if handle is None:
                    raise PackError(f"pack file {name!r} could not be extracted")
                target = tmp.joinpath(*PurePosixPath(name).parts)
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(handle.read())
                os.chmod(target, 0o755 if row["mode"] == "100755" else 0o644)
        if dest.exists():
            raise PackError(f"the unpack folder {dest.name!r} appeared while unpacking")
        os.rename(tmp, dest)
    except Exception:
        shutil.rmtree(tmp, ignore_errors=True)
        raise
    return {
        "root": str(dest.resolve()),
        "version": pin.version,
        "commit": pin.commit,
        "sha256": pin.sha256,
        "files": len(expected) + 1,
        "manifest": manifest,
    }


def fetch_pack(pin_path: Optional[os.PathLike | str] = None, *, dest: Optional[os.PathLike | str] = None,
               source: Optional[str] = None, repo: str = DEFAULT_ONBOARDING_REPO,
               token: Optional[str] = None, timeout: float = 120) -> Dict[str, Any]:
    """Fetch, verify and unpack the pinned pack.  With no `dest`, an empty temp folder outside the repo is used."""
    pin = load_pin(pin_path)
    if dest is None:
        dest = Path(tempfile.mkdtemp(prefix="ufa-pack-")) / "pack"
    temp_archive = download_archive(pin, source, repo=repo, token=token, timeout=timeout)
    try:
        result = verify_and_unpack(temp_archive, pin, dest)
        result["archive"] = archive_name(pin)
        return result
    finally:
        temp_archive.unlink(missing_ok=True)


def ensure_pack(pin_path: Optional[os.PathLike | str] = None, *, dest: Optional[os.PathLike | str] = None,
                source: Optional[str] = None) -> Dict[str, Any]:
    """fetch_pack with UFA_PACK_SOURCE accepted as the source when no source is given."""
    return fetch_pack(pin_path, dest=dest, source=source or os.environ.get("UFA_PACK_SOURCE"))


def engine_root(root: os.PathLike | str) -> Path:
    return Path(root) / "86-ultimate-funnel-ai"


def skill_folder(root: os.PathLike | str, skill: int | str) -> Path:
    """The folder of one packed skill: 6, 44, 71 or 86."""
    try:
        number = int(skill)
    except (TypeError, ValueError):
        raise PackError(f"unknown skill number {skill!r}") from None
    if number not in SKILL_FOLDERS:
        raise PackError(f"unknown skill number {skill!r}")
    folder = Path(root) / SKILL_FOLDERS[number]
    if not folder.is_dir():
        raise PackError(f"the unpacked pack has no folder {SKILL_FOLDERS[number]!r}")
    return folder


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Fetch, check and unpack the pinned Ultimate Funnel engine pack.")
    parser.add_argument("--pin", default=str(DEFAULT_PIN), help="path to engine/pin.json")
    parser.add_argument("--source", default=None, help="archive path or URL (default: the onboarding release asset)")
    parser.add_argument("--dest", default=None, help="unpack folder outside the repository (default: a new temp folder)")
    parser.add_argument("--repo", default=DEFAULT_ONBOARDING_REPO, help="onboarding repository for the default release URL")
    args = parser.parse_args(argv)
    try:
        result = fetch_pack(args.pin, dest=args.dest, source=args.source, repo=args.repo)
    except PackError as exc:
        print(f"fetch_pack: error: {exc}", file=sys.stderr)
        return 2
    print(json.dumps({key: result[key] for key in ("root", "version", "commit", "sha256", "files", "archive")}, sort_keys=True))
    return 0


if __name__ == "__main__":
    sys.exit(main())
