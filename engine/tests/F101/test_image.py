"""F101 image recipe tests: Linux, Python, the pack and Skill 6's browser runtime; no secret in it."""
from __future__ import annotations

import os
import re
import subprocess
import sys
import tempfile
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
        self.assertIn("COPY engine/ /opt/ufa/engine/", DOCKERFILE)
        # 1.58.1 is a Node release only; pip has no such version, so the image could not be built.
        self.assertIn('"playwright==1.64.0"', DOCKERFILE)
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
                "COPY engine/requirements.txt /opt/ufa/engine/requirements.txt",
                "COPY engine/ /opt/ufa/engine/",
                "COPY pack/ /opt/ufa/pack/",
            ]),
            "the image copies only the host code and the pinned pack",
        )
        self.assertNotRegex(DOCKERFILE, r"\.env(?!iron)")  # an environment file, not os.environ
        self.assertNotIn("COPY . ", DOCKERFILE)
        self.assertNotIn("docker build --build-arg", BUILD_SH)
        self.assertNotIn("--secret", DOCKERFILE)
        image_files = sorted(path.name for path in IMAGE_DIR.iterdir() if path.is_file())
        self.assertEqual(image_files, ["Dockerfile", "build.sh"])

    def test_image_installs_the_database_driver_and_the_packed_skills_packages(self):
        self.assertIn("pip install --no-cache-dir -r /opt/ufa/engine/requirements.txt", DOCKERFILE)
        self.assertIn("psycopg", (REPO_ROOT / "engine" / "requirements.txt").read_text(encoding="utf-8"))
        # Skill 71's validate_design.py and Skill 44's caf import these when they load.
        for package in ("pillow", "jsonschema", "click", "requests"):
            self.assertRegex(DOCKERFILE, rf'pip install .*"{package}[=>]=')

    def test_the_image_holds_the_one_agent_browser_skill_6_reads_a_page_back_with(self):
        self.assertIn("agent-browser-0.27.0.tgz", DOCKERFILE)  # Skill 6's gates.json refuses every other version
        self.assertIn("62ef3bc80c75fc68cd70a45ec4ce981a67a4a95737580b67e8a4709afc28d875", DOCKERFILE)
        self.assertIn(" procps ", DOCKERFILE)  # its browser session asks ps who holds the browser

    def test_a_child_with_a_clean_environment_still_finds_the_browser(self):
        """Runs the recipe's own line in a throwaway venv, then starts its Python with only PATH, as the hosts do."""
        lines = [line for line in DOCKERFILE.splitlines() if line.startswith("RUN ") and "ufa_browsers.pth" in line]
        self.assertEqual(len(lines), 1, "the recipe writes the browser startup file once")
        with tempfile.TemporaryDirectory() as folder:
            venv = Path(folder) / "venv"
            subprocess.run([sys.executable, "-m", "venv", "--without-pip", str(venv)], check=True)
            env = {"PATH": os.pathsep.join([str(venv / "bin"), os.defpath])}
            subprocess.run(["sh", "-c", lines[0].removeprefix("RUN ")], env=env, check=True)
            child = subprocess.run(
                [str(venv / "bin" / "python"), "-c", "import os; print(os.environ.get('PLAYWRIGHT_BROWSERS_PATH'))"],
                env=env, capture_output=True, text=True,
            )
        self.assertEqual(child.stdout.strip(), "/opt/ufa/browsers", child.stderr)

    def test_build_context_holds_host_code_that_runs_alone(self):
        """Runs build.sh with a stand-in vercel, then loads the host code from the context alone."""
        with tempfile.TemporaryDirectory() as folder:
            scratch = Path(folder)
            (scratch / "pack" / "86-ultimate-funnel-ai").mkdir(parents=True)
            (scratch / "bin").mkdir()
            vercel = scratch / "bin" / "vercel"
            vercel.write_text('#!/bin/sh\ncp -R "$4" "$UFA_TEST_CONTEXT"\n', encoding="utf-8")
            vercel.chmod(0o755)
            context = scratch / "context"
            path = os.pathsep.join([str(scratch / "bin"), os.environ.get("PATH", os.defpath)])
            build = subprocess.run(
                ["bash", str(IMAGE_DIR / "build.sh"), str(scratch / "pack"), "example/worker:test"],
                env={"PATH": path, "TMPDIR": folder, "UFA_TEST_CONTEXT": str(context)},
                capture_output=True, text=True,
            )
            self.assertEqual(build.returncode, 0, build.stderr)
            self.assertEqual(sorted(p.name for p in context.iterdir()), ["Dockerfile", "engine", "pack"])
            self.assertEqual(sorted(p.name for p in (context / "engine").iterdir()),
                             ["api", "fetch_pack.py", "host", "requirements.txt"])
            self.assertEqual([p for p in context.rglob("*") if p.name == "tests" or p.name.startswith(".env")], [])
            modules = ["engine.api.command", "engine.api.turn"] + [
                f"engine.host.{p.parent.name}" for p in sorted((REPO_ROOT / "engine" / "host").glob("*/__init__.py"))]
            self.assertIn("engine.host.runner", modules)
            load = subprocess.run(
                [sys.executable, "-c", "import " + ", ".join(modules) + "; print(engine.api.command.__file__)"],
                cwd=scratch, env={"PATH": path, "PYTHONPATH": str(context), "PYTHONDONTWRITEBYTECODE": "1"},
                capture_output=True, text=True,
            )
            self.assertEqual(load.returncode, 0, load.stderr)
            self.assertEqual(Path(load.stdout.strip()), context / "engine" / "api" / "command.py")

    def test_build_script_uses_the_pinned_pack_and_portable_scratch_only(self):
        self.assertIn("engine/pin.json", BUILD_SH)
        self.assertIn("vercel vcr build docker", BUILD_SH)
        self.assertIn('mktemp -d "$TMPDIR', BUILD_SH)
        self.assertIn("trap", BUILD_SH)
        self.assertIn('cp -R "$pack_dir" "$context/pack"', BUILD_SH)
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
