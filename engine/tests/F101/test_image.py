"""F101 image recipe tests: Linux, Python, the pack and Skill 6's browser runtime; no secret in it."""
from __future__ import annotations

import re
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[3]
IMAGE_DIR = REPO_ROOT / "engine" / "image"
RUNNER_DIR = REPO_ROOT / "engine" / "host" / "runner"

DOCKERFILE = (IMAGE_DIR / "Dockerfile").read_text(encoding="utf-8")
BUILD_SH = (IMAGE_DIR / "build.sh").read_text(encoding="utf-8")

HOME_PREFIX = "/" + "Users/"
VOLUME_PREFIX = "/" + "Volumes/"
TMP_PREFIX = "/" + "tmp"

SECRET_ENV_LINE = re.compile(
    r"^\s*(?:ARG|ENV)\s+[A-Z0-9_]*(?:TOKEN|KEY|SECRET|PASSWORD|CREDENTIAL)[A-Z0-9_]*[=\s]",
    re.MULTILINE | re.IGNORECASE,
)


class ImageRecipeTests(unittest.TestCase):
    def test_image_is_linux_python_pack_runner_and_browser_runtime(self):
        self.assertIn("FROM python:3.12", DOCKERFILE)
        self.assertIn("COPY pack/ /opt/ufa/pack/", DOCKERFILE)
        self.assertIn("COPY engine/host/runner/ /opt/ufa/engine/host/runner/", DOCKERFILE)
        self.assertIn("playwright", DOCKERFILE)
        self.assertIn("install --with-deps chromium", DOCKERFILE)
        self.assertIn("WORKDIR /vercel/sandbox", DOCKERFILE)
        self.assertIn("USER ubuntu", DOCKERFILE)
        self.assertIn("python3", DOCKERFILE)
        self.assertTrue((RUNNER_DIR / "runner.py").is_file())
        self.assertTrue((RUNNER_DIR / "__main__.py").is_file())

    def test_no_secret_is_written_into_the_image(self):
        self.assertIsNone(SECRET_ENV_LINE.search(DOCKERFILE), "no ARG or ENV carries a secret")
        self.assertIsNone(SECRET_ENV_LINE.search(BUILD_SH), "no ARG or ENV carries a secret")
        copy_lines = [line.strip() for line in DOCKERFILE.splitlines() if line.strip().startswith("COPY ")]
        self.assertEqual(
            sorted(copy_lines),
            sorted([
                "COPY engine/host/runner/ /opt/ufa/engine/host/runner/",
                "COPY pack/ /opt/ufa/pack/",
            ]),
            "the image copies only the runner and the pinned pack",
        )
        self.assertNotIn(".env", DOCKERFILE)
        self.assertNotIn("COPY . ", DOCKERFILE)
        self.assertNotIn("docker build --build-arg", BUILD_SH)
        self.assertNotIn("--secret", DOCKERFILE)
        image_files = sorted(path.name for path in IMAGE_DIR.iterdir() if path.is_file())
        self.assertEqual(image_files, ["Dockerfile", "build.sh"])

    def test_build_script_uses_the_pinned_pack_and_portable_scratch_only(self):
        self.assertIn("engine/pin.json", BUILD_SH)
        self.assertIn("vercel vcr build docker", BUILD_SH)
        self.assertIn('mktemp -d "$TMPDIR', BUILD_SH)
        self.assertIn("trap", BUILD_SH)
        self.assertIn('cp -R "$pack_dir" "$context/pack"', BUILD_SH)
        self.assertIn("engine/host/runner", BUILD_SH)
        for text in (DOCKERFILE, BUILD_SH):
            self.assertNotIn(TMP_PREFIX, text)
            self.assertNotIn(HOME_PREFIX, text)
            self.assertNotIn(VOLUME_PREFIX, text)

    def test_worker_source_carries_no_absolute_mac_path(self):
        files = [
            IMAGE_DIR / "Dockerfile",
            IMAGE_DIR / "build.sh",
            RUNNER_DIR / "__init__.py",
            RUNNER_DIR / "__main__.py",
            RUNNER_DIR / "files.py",
            RUNNER_DIR / "heartbeat.py",
            RUNNER_DIR / "runner.py",
        ]
        for path in files:
            text = path.read_text(encoding="utf-8")
            self.assertNotIn(HOME_PREFIX, text, path.name)
            self.assertNotIn(VOLUME_PREFIX, text, path.name)


if __name__ == "__main__":
    unittest.main()
