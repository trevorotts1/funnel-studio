"""F95 test support: a small deterministic stand-in pack.

It mirrors the shape F114's build_pack.py produces (a .tar.gz with
pack-manifest.json and per-file digests) without containing any real engine or
skill source.  Its own store tests run through the cloud connection and prove
that a pack's tests pass that way.  The real pinned pack is checked by
engine-pin.yml from the pinned onboarding commit.
"""
from __future__ import annotations

import gzip
import hashlib
import io
import json
import os
import tarfile
from pathlib import Path
from typing import Dict, Optional, Tuple

STANDIN_VERSION = "standin-1"
STANDIN_COMMIT = "0123456789abcdef0123456789abcdef01234567"

STANDIN_STORE_TEST = '''"""The stand-in pack's own store tests: two companies through the cloud connection."""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import store_fixture  # noqa: E402


class StandinStoreWallTests(unittest.TestCase):
    def test_store_round_trip_and_the_company_wall_through_the_cloud_connection(self):
        path = store_fixture.new_path()
        store_fixture.ensure_standin_table(path)
        a = store_fixture.company_connection("company-a", path)
        b = store_fixture.company_connection("company-b", path)
        none = store_fixture.no_company_connection(path)
        try:
            a.execute("INSERT INTO standin_records (client_id, value) VALUES (%s, %s)", ("company-a", "alpha"))
            b.execute("INSERT INTO standin_records (client_id, value) VALUES (%s, %s)", ("company-b", "beta"))
            self.assertEqual(["alpha"], [row["value"] for row in a.execute("SELECT value FROM standin_records ORDER BY value").fetchall()])
            self.assertEqual(["beta"], [row["value"] for row in b.execute("SELECT value FROM standin_records ORDER BY value").fetchall()])
            self.assertEqual(0, a.execute("SELECT COUNT(*) FROM standin_records WHERE client_id = %s", ("company-b",)).fetchone()[0])
            self.assertEqual(0, none.execute("SELECT COUNT(*) FROM standin_records").fetchone()[0])
            with self.assertRaises(Exception):
                a.execute("INSERT INTO standin_records (client_id, value) VALUES (%s, %s)", ("company-b", "cross"))
            with self.assertRaises(Exception):
                none.execute("INSERT INTO standin_records (client_id, value) VALUES (%s, %s)", ("company-a", "none"))
            self.assertEqual(1, a.execute("SELECT COUNT(*) FROM standin_records").fetchone()[0])
            self.assertEqual(1, b.execute("SELECT COUNT(*) FROM standin_records").fetchone()[0])
        finally:
            a.close()
            b.close()
            none.close()


if __name__ == "__main__":
    unittest.main()
'''


def _sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def standin_files(version: str = STANDIN_VERSION) -> Dict[str, Tuple[bytes, str]]:
    return {
        "86-ultimate-funnel-ai/skill-version.txt": (f"{version}\n".encode("utf-8"), "100644"),
        "86-ultimate-funnel-ai/SKILL.md": (b"# Stand-in engine pack\n\nOnly F95's own tests use this. It is not engine source.\n", "100644"),
        "86-ultimate-funnel-ai/tests/F04/test_standin_store.py": (STANDIN_STORE_TEST.encode("utf-8"), "100644"),
    }


def manifest_rows(files: Dict[str, Tuple[bytes, str]]) -> list:
    rows = []
    for path in sorted(files):
        data, mode = files[path]
        rows.append({"path": path, "sha256": _sha256(data), "size": len(data), "mode": mode})
    return rows


def archive_bytes(files: Dict[str, Tuple[bytes, str]], rows: list, *, version: str, commit: str) -> bytes:
    """The deterministic .tar.gz: fixed order, owners, modes, mtime and gzip header."""
    inner = {"pack": "ultimate-funnel-ai", "format": 1, "version": version, "source_commit": commit, "files": rows}
    manifest = (json.dumps(inner, indent=2, sort_keys=True, ensure_ascii=False) + "\n").encode("utf-8")
    members = sorted([("pack-manifest.json", manifest, "100644")] +
                     [(path, data, mode) for path, (data, mode) in files.items()])
    raw = io.BytesIO()
    with gzip.GzipFile(filename="", mode="wb", fileobj=raw, compresslevel=6, mtime=0) as gz:
        with tarfile.open(fileobj=gz, mode="w", format=tarfile.GNU_FORMAT) as tar:
            for name, data, mode in members:
                info = tarfile.TarInfo(name=name)
                info.size = len(data)
                info.mode = int(mode, 8) & 0o777
                info.uid = info.gid = 0
                info.uname = info.gname = ""
                info.mtime = 0
                tar.addfile(info, io.BytesIO(data))
    return raw.getvalue()


def write_standin_pack(out_dir: os.PathLike | str, *, version: str = STANDIN_VERSION,
                       commit: str = STANDIN_COMMIT, files: Optional[Dict[str, Tuple[bytes, str]]] = None,
                       rows: Optional[list] = None) -> dict:
    """Build the stand-in archive; `rows` may differ to craft a manifest mismatch."""
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    chosen = dict(files if files is not None else standin_files(version))
    manifest = manifest_rows(chosen) if rows is None else rows
    data = archive_bytes(chosen, manifest, version=version, commit=commit)
    name = f"ultimate-funnel-pack-{version}.tar.gz"
    archive = out / name
    archive.write_bytes(data)
    return {"archive": str(archive), "version": version, "commit": commit, "sha256": _sha256(data), "files": len(chosen) + 1}


def write_pin(path: os.PathLike | str, info: dict) -> Path:
    pin_path = Path(path)
    pin_path.write_text(json.dumps({
        "version": info["version"], "commit": info["commit"], "sha256": info["sha256"],
    }, indent=2) + "\n", encoding="utf-8")
    return pin_path
