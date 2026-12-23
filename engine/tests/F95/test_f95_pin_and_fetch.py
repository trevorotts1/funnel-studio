"""F95-A1 and F95-A2: the pin and pack fetch, and no engine or skill source outside the fetched pack."""
from __future__ import annotations

import json
import shutil
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

TESTS_DIR = Path(__file__).resolve().parent
REPO_ROOT = TESTS_DIR.parents[2]
for path in (str(REPO_ROOT), str(TESTS_DIR)):
    if path not in sys.path:
        sys.path.insert(0, path)

from engine import fetch_pack as fp  # noqa: E402
import standin_pack  # noqa: E402

SKILL_ROOTS = {
    "86-ultimate-funnel-ai", "06-ghl-install-pages", "44-convert-and-flow-operator",
    "71-blackceo-signature-page", "shared-utils", "48-facebook-ad-generator",
}
ENGINE_FILES = {"dialect.py", "queries.py", "SQL-RULES.md", "SKILL.md", "skill-version.txt"}


def find_pack_sources(root: Path) -> list:
    """Engine or skill source files inside a repository: a skill folder, the engine's ufa package or
    one of the engine's own source files."""
    hits = []
    for path in sorted(root.rglob("*")):
        if not path.is_file():
            continue
        parts = path.relative_to(root).parts
        if any(part in {".git", "node_modules", ".next", "__pycache__"} for part in parts):
            continue
        if parts[0] in SKILL_ROOTS or "ufa" in parts or path.name in ENGINE_FILES:
            hits.append(path.relative_to(root).as_posix())
    return hits


class _ArchiveServer:
    def __init__(self, data: bytes) -> None:
        payload = data

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                if self.path == "/pack.tar.gz":
                    self.send_response(200)
                    self.send_header("Content-Type", "application/gzip")
                    self.send_header("Content-Length", str(len(payload)))
                    self.end_headers()
                    self.wfile.write(payload)
                else:
                    self.send_response(404)
                    self.end_headers()

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.httpd.daemon_threads = True
        self.thread = threading.Thread(target=self.httpd.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        self.thread.start()
        self.address = f"http://127.0.0.1:{self.httpd.server_address[1]}/pack.tar.gz"

    def close(self) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=5)


class FetchPackMixin(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="f95-fetch-"))
        self.addCleanup(shutil.rmtree, self.tmp, True)

    def good_pack(self, name: str = "good") -> dict:
        out = self.tmp / name
        info = standin_pack.write_standin_pack(out)
        pin = standin_pack.write_pin(self.tmp / f"{name}.pin.json", info)
        return {"info": info, "pin": pin, "dir": out}


class TestF95A1PinAndFetch(FetchPackMixin):
    def test_a1_a_matching_pack_is_verified_and_unpacked_outside_the_repository(self):
        made = self.good_pack()
        dest = self.tmp / "unpacked"
        result = fp.fetch_pack(made["pin"], dest=dest, source=made["info"]["archive"])
        self.assertEqual(result["version"], standin_pack.STANDIN_VERSION)
        self.assertEqual(result["commit"], standin_pack.STANDIN_COMMIT)
        self.assertEqual(result["sha256"], made["info"]["sha256"])
        self.assertTrue((dest / "pack-manifest.json").is_file())
        self.assertTrue((dest / "86-ultimate-funnel-ai" / "tests" / "F04" / "test_standin_store.py").is_file())
        self.assertNotIn(REPO_ROOT.resolve(), dest.resolve().parents)
        self.assertNotEqual(dest.resolve(), REPO_ROOT.resolve())

    def test_a1_archive_digest_mismatch_refuses_names_the_archive_and_unpacks_nothing(self):
        made = self.good_pack()
        bad = dict(made["info"], sha256="0" * 64)
        pin = standin_pack.write_pin(self.tmp / "bad.pin.json", bad)
        dest = self.tmp / "unpacked-bad"
        with self.assertRaises(fp.PackError) as caught:
            fp.fetch_pack(pin, dest=dest, source=made["info"]["archive"])
        self.assertIn("ultimate-funnel-pack-standin-1.tar.gz", str(caught.exception))
        self.assertIn("nothing was unpacked", str(caught.exception))
        self.assertFalse(dest.exists())
        self.assertEqual([], list(self.tmp.glob(".ufa-pack-*")))

    def test_a1_inner_file_mismatch_names_the_differing_file_and_unpacks_nothing(self):
        original = standin_pack.standin_files()
        changed_path = "86-ultimate-funnel-ai/tests/F04/test_standin_store.py"
        changed = dict(original)
        data, mode = original[changed_path]
        changed[changed_path] = (data + b"\n# changed without a new digest\n", mode)
        info = standin_pack.write_standin_pack(
            self.tmp / "changed", files=changed, rows=standin_pack.manifest_rows(original),
        )
        pin = standin_pack.write_pin(self.tmp / "changed.pin.json", info)
        dest = self.tmp / "unpacked-changed"
        with self.assertRaises(fp.PackError) as caught:
            fp.fetch_pack(pin, dest=dest, source=info["archive"])
        self.assertIn(changed_path, str(caught.exception))
        self.assertIn("nothing was unpacked", str(caught.exception))
        self.assertFalse(dest.exists())

    def test_a1_manifest_version_or_commit_mismatch_names_pack_manifest(self):
        for field, value in (("version", "other-1"), ("commit", "f" * 40)):
            with self.subTest(field=field):
                info = standin_pack.write_standin_pack(self.tmp / f"bad-{field}")
                bad = dict(info, **{field: value})
                pin = standin_pack.write_pin(self.tmp / f"bad-{field}.pin.json", bad)
                dest = self.tmp / f"unpacked-bad-{field}"
                with self.assertRaises(fp.PackError) as caught:
                    fp.fetch_pack(pin, dest=dest, source=info["archive"])
                self.assertIn("pack-manifest.json", str(caught.exception))
                self.assertFalse(dest.exists())

    def test_a1_a_missing_or_extra_member_is_named(self):
        files = standin_pack.standin_files()
        extra = dict(files)
        extra["86-ultimate-funnel-ai/extra.txt"] = (b"extra\n", "100644")
        info = standin_pack.write_standin_pack(self.tmp / "extra", files=extra, rows=standin_pack.manifest_rows(files))
        pin = standin_pack.write_pin(self.tmp / "extra.pin.json", info)
        dest = self.tmp / "unpacked-extra"
        with self.assertRaises(fp.PackError) as caught:
            fp.fetch_pack(pin, dest=dest, source=info["archive"])
        self.assertIn("86-ultimate-funnel-ai/extra.txt", str(caught.exception))
        self.assertFalse(dest.exists())

        rows_with_missing = standin_pack.manifest_rows(files) + [{
            "path": "86-ultimate-funnel-ai/missing.txt", "sha256": "a" * 64, "size": 1, "mode": "100644",
        }]
        info = standin_pack.write_standin_pack(self.tmp / "missing", files=files, rows=rows_with_missing)
        pin = standin_pack.write_pin(self.tmp / "missing.pin.json", info)
        dest = self.tmp / "unpacked-missing"
        with self.assertRaises(fp.PackError) as caught:
            fp.fetch_pack(pin, dest=dest, source=info["archive"])
        self.assertIn("86-ultimate-funnel-ai/missing.txt", str(caught.exception))
        self.assertFalse(dest.exists())

    def test_a1_unsafe_member_path_is_refused_and_named(self):
        files = standin_pack.standin_files()
        files["../escape.txt"] = (b"escape\n", "100644")
        info = standin_pack.write_standin_pack(self.tmp / "unsafe", files=files)
        pin = standin_pack.write_pin(self.tmp / "unsafe.pin.json", info)
        dest = self.tmp / "unpacked-unsafe"
        with self.assertRaises(fp.PackError) as caught:
            fp.fetch_pack(pin, dest=dest, source=info["archive"])
        self.assertIn("../escape.txt", str(caught.exception))
        self.assertFalse(dest.exists())
        self.assertFalse((self.tmp / "escape.txt").exists())

    def test_a1_unpack_folder_inside_the_repository_is_refused(self):
        made = self.good_pack()
        dest = REPO_ROOT / "engine" / "tests" / "F95" / "unpacked-should-not-exist"
        with self.assertRaises(fp.PackError) as caught:
            fp.fetch_pack(made["pin"], dest=dest, source=made["info"]["archive"])
        self.assertIn("outside the repository", str(caught.exception))
        self.assertFalse(dest.exists())

    def test_a1_pin_holds_exactly_three_fields_and_accepts_named_aliases(self):
        made = self.good_pack()
        pin = fp.load_pin(made["pin"])
        self.assertEqual((pin.version, pin.commit, pin.sha256), (
            standin_pack.STANDIN_VERSION, standin_pack.STANDIN_COMMIT, made["info"]["sha256"],
        ))
        alias_path = self.tmp / "alias.pin.json"
        alias_path.write_text(json.dumps({
            "version": pin.version, "source_commit": pin.commit, "archive_sha256": pin.sha256,
        }), encoding="utf-8")
        self.assertEqual(fp.load_pin(alias_path), pin)
        for bad in (
            {"version": pin.version, "commit": pin.commit},
            {"version": pin.version, "commit": pin.commit, "sha256": pin.sha256, "extra": True},
            {"version": pin.version, "commit": pin.commit, "sha256": "not-a-digest"},
            {"version": pin.version, "commit": "not-a-commit", "sha256": pin.sha256},
            {"version": "", "commit": pin.commit, "sha256": pin.sha256},
        ):
            path = self.tmp / "bad-shape.pin.json"
            path.write_text(json.dumps(bad), encoding="utf-8")
            with self.assertRaises(fp.PackError):
                fp.load_pin(path)

    def test_a1_http_download_verifies_the_archive_and_a_missing_url_is_refused(self):
        made = self.good_pack()
        server = _ArchiveServer(Path(made["info"]["archive"]).read_bytes())
        self.addCleanup(server.close)
        dest = self.tmp / "unpacked-http"
        result = fp.fetch_pack(made["pin"], dest=dest, source=server.address)
        self.assertEqual(result["sha256"], made["info"]["sha256"])
        self.assertTrue((dest / "86-ultimate-funnel-ai" / "SKILL.md").is_file())
        dest2 = self.tmp / "unpacked-404"
        with self.assertRaises(fp.PackError) as caught:
            fp.fetch_pack(made["pin"], dest=dest2, source=server.address.replace("pack.tar.gz", "missing.tar.gz"))
        self.assertIn("could not be fetched", str(caught.exception))
        self.assertFalse(dest2.exists())

    def test_the_repository_pin_has_the_three_pinned_facts(self):
        raw = json.loads((REPO_ROOT / "engine" / "pin.json").read_text(encoding="utf-8"))
        self.assertEqual(sorted(raw), ["commit", "sha256", "version"])
        pin = fp.load_pin(REPO_ROOT / "engine" / "pin.json")
        self.assertEqual(fp.archive_name(pin), f"ultimate-funnel-pack-{pin.version}.tar.gz")
        urls = fp.default_release_urls(pin)
        self.assertTrue(urls[0].endswith(f"/ufa-pack-v{pin.version}/{fp.archive_name(pin)}"))
        self.assertIn(f"/ufa-pack-{pin.commit[:12]}/", urls[1])


class TestF95A2NoEngineSourceInRepository(FetchPackMixin):
    def test_a2_no_engine_or_skill_source_exists_outside_the_fetched_folder(self):
        self.assertEqual([], find_pack_sources(REPO_ROOT))
        made = self.good_pack()
        unpacked = self.tmp / "outside-repo-pack"
        fp.fetch_pack(made["pin"], dest=unpacked, source=made["info"]["archive"])
        self.assertTrue((unpacked / "86-ultimate-funnel-ai" / "tests" / "F04" / "test_standin_store.py").is_file())
        self.assertEqual([], find_pack_sources(REPO_ROOT), "the unpacked pack must not land inside the repository")

    def test_a2_the_search_catches_planted_engine_and_skill_files(self):
        fake = self.tmp / "fake-repo"
        planted = [
            "86-ultimate-funnel-ai/ufa/core/store/dialect.py",
            "71-blackceo-signature-page/scripts/entry.py",
            "06-ghl-install-pages/tools/x.py",
            "engine/dialect.py",
        ]
        allowed = [
            "engine/host/models/records.py",
            "engine/fetch_pack.py",
            "apps/web/src/lib/contract/common.ts",
        ]
        for rel in planted + allowed:
            target = fake / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text("x = 1\n", encoding="utf-8")
        hits = find_pack_sources(fake)
        self.assertEqual(sorted(hits), sorted(planted))


if __name__ == "__main__":
    unittest.main()
