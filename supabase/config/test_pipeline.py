"""F110 pipeline tests: environments, checks, secret search and database changes.

Plain Python with PyYAML. They read the workflow files, the list of setting
names per environment, the secret scanner and the settings guard, and run the
secret search against throwaway git repositories. They use stand-in settings
only: no secret value is read, no network is used and no live service is
called. The browser test itself runs on GitHub from checks.yml.
"""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

import yaml

REPO = Path(__file__).resolve().parents[2]
CONFIG_DIR = REPO / "supabase" / "config"
WORKFLOWS = REPO / ".github" / "workflows"
if str(CONFIG_DIR) not in sys.path:
    sys.path.insert(0, str(CONFIG_DIR))

import secret_search  # noqa: E402


# --- helpers ---------------------------------------------------------------


def load_workflow(path: Path) -> dict:
    data = yaml.safe_load(path.read_text(encoding="utf-8"))
    assert isinstance(data, dict), path.name
    return data


def on_config(workflow: dict):
    # PyYAML reads an unquoted "on" key as the boolean True.
    if "on" in workflow:
        return workflow["on"]
    assert True in workflow, "workflow has no 'on' trigger"
    return workflow[True]


def environment_name(job: dict):
    environment = job.get("environment")
    if isinstance(environment, dict):
        return environment.get("name")
    return environment


def needs_of(job: dict) -> list[str]:
    needs = job.get("needs", [])
    if isinstance(needs, str):
        return [needs]
    return list(needs)


def job_text(job: dict) -> str:
    return json.dumps(job, sort_keys=True)


def may_fail_marks(node) -> list[str]:
    found: list[str] = []
    if isinstance(node, dict):
        for key, value in node.items():
            if key == "continue-on-error" and value not in (False, None, "false", "False"):
                found.append(str(value))
            found.extend(may_fail_marks(value))
    elif isinstance(node, list):
        for item in node:
            found.extend(may_fail_marks(item))
    return found


def workflow_files() -> list[Path]:
    return sorted(path for path in WORKFLOWS.glob("*.y*ml") if path.is_file())


def environments() -> dict:
    return json.loads((CONFIG_DIR / "environments.json").read_text(encoding="utf-8"))


def node_binary() -> str:
    node = shutil.which("node")
    assert node, "node is needed to run the settings guard"
    return node


def run_node(script: str, env_extra: dict[str, str], tmp_path: Path, name: str, args: list[str] | None = None):
    script_file = tmp_path / name
    script_file.write_text(script, encoding="utf-8")
    env = {key: os.environ.get(key, "") for key in ("PATH", "HOME", "TMPDIR")}
    env.update(env_extra)
    return subprocess.run(
        [node_binary(), str(script_file), *(args or [])],
        cwd=REPO,
        env=env,
        capture_output=True,
        text=True,
        timeout=60,
    )


def guard_script() -> str:
    uri = (CONFIG_DIR / "environments.mjs").as_uri()
    return (
        f"import {{ assertBuildEnvironment }} from {json.dumps(uri)};\n"
        "const input = JSON.parse(process.argv[2]);\n"
        "try { console.log(assertBuildEnvironment(input)); }\n"
        "catch (error) { console.error(error.message); process.exit(13); }\n"
    )


def next_config_script() -> str:
    uri = (REPO / "apps" / "web" / "next.config.mjs").as_uri()
    return (
        f"const mod = await import({json.dumps(uri)});\n"
        "if (!mod.default || typeof mod.default !== 'object') { console.error('no default config'); process.exit(14); }\n"
        "console.log('next config loaded');\n"
    )


def preview_env(config: dict) -> dict[str, str]:
    env = {name: "test" for name in config["environments"]["test"]["preview_names"]}
    env["VERCEL_ENV"] = "preview"
    env["UFA_ENVIRONMENT"] = "test"
    return env


def git(repo: Path, *args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(["git", "-C", str(repo), *args], capture_output=True, text=True, check=True)


def commit(repo: Path, path: str, text: str, message: str) -> str:
    (repo / path).write_text(text, encoding="utf-8")
    git(repo, "add", path)
    git(repo, "commit", "-q", "-m", message)
    return git(repo, "rev-parse", "HEAD").stdout.strip()


def database_url(user: str, password: str, host: str, scheme: str = "postgres") -> str:
    """Built from pieces at run time, so this source holds no address with a password."""
    return scheme + "://" + user + ":" + password + "@" + host


# --- F110-A1: a change that adds anything shaped like a key fails ----------


def fake_key_shapes() -> dict[str, str]:
    """Key shapes built from pieces at run time, so this source holds none."""
    return {
        "private-key-block": "-----BEGIN " + "RSA " + "PRIVATE KEY-----",
        "aws-access-key": "AK" + "IA" + "A1" * 8,
        "github-token": "gh" + "p_" + "a1" * 18,
        "github-fine-grained-token": "github_" + "pat_" + "a1" * 11,
        "slack-token": "xo" + "xb-" + "a1" * 5,
        "stripe-key": "sk_" + "live_" + "a1" * 8,
        "stripe-webhook-secret": "wh" + "sec_" + "a1" * 12,
        "model-provider-key": "s" + "k-" + "proj-" + "a1" * 10,
        "google-api-key": "AI" + "za" + "a1" * 17 + "b",
        "google-oauth-secret": "GO" + "CSPX-" + "a1" * 10,
        "supabase-secret": "sb_" + "secret_" + "a1" * 10,
        "supabase-access-token": "sb" + "p_" + "a1" * 10,
        "npm-token": "np" + "m_" + "a1" * 18,
        "pypi-token": "py" + "pi-" + "a1" * 25,
        "huggingface-token": "h" + "f_" + "a1" * 10,
        "gitlab-token": "gl" + "pat-" + "a1" * 10,
        "sendgrid-key": "S" + "G." + "a1" * 8 + "." + "b2" * 8,
        "telegram-bot-token": "12" + "345678:" + "a1" * 17 + "b",
        "jwt-shaped": "ey" + "JhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9." + "ey" + "J" + "a1" * 20 + "." + "b2" * 10,
        "long-value-for-key-name": "API_" + "KEY=" + "a1b2c3d4e5f6g7h8" * 2,
    }


def test_a1_scanner_catches_every_key_shape_without_printing_it():
    shapes = fake_key_shapes()
    for rule_name, value in shapes.items():
        diff = (
            "diff --git a/notes.txt b/notes.txt\n"
            "--- a/notes.txt\n"
            "+++ b/notes.txt\n"
            "@@ -0,0 +1,2 @@\n"
            "+a clean line\n"
            f"+value is {value}\n"
        )
        findings = secret_search.scan_added_lines(diff)
        assert any(rule == rule_name for _, _, rule in findings), (rule_name, findings)
        assert all(value not in str(finding) for finding in findings)
        assert all(path == "notes.txt" and line == 2 for path, line, _ in findings)


def test_a1_scanner_catches_a_value_on_every_secret_setting_name():
    value = "a1b2c3d4e5f6g7h8" * 4
    # An address is caught by its own rule, by its password and not by its name.
    settings = [name for name in environments()["server_only_names"] if not name.endswith("_URL")]
    assert {"CRON_SECRET", "UFA_ENGINE_SECRET", "SUPABASE_JWT_SECRET"} <= set(settings)
    for name in [*settings, "secret", "token"]:
        for line in (
            f"{name}={value}",
            f"{name}: '{value}'",
            f'"{name}": "{value}"',
            f"const {name} = `{value}`;",
            f"const {name}: string = '{value}';",
            f"let {name}: string | undefined = `{value}`;",
            f"const key = process.env.{name} ?? '{value}';",
            f"const key = process.env.{name}?.trim() || '{value}';",
            f"const a = token ?? '{'a' * 32}'; const {name} = '{value}';",
        ):
            findings = secret_search.scan_added_lines(f"+++ b/notes.txt\n@@ -0,0 +1,1 @@\n+{line}\n")
            assert findings == [("notes.txt", 1, "long-value-for-key-name")], (name, line[: len(name) + 4])


def test_a1_scanner_passes_clean_added_lines():
    diff = (
        "diff --git a/notes.txt b/notes.txt\n"
        "--- a/notes.txt\n"
        "+++ b/notes.txt\n"
        "@@ -1,1 +1,7 @@\n"
        "-old line\n"
        "+SUPABASE_SERVICE_ROLE_KEY =\n"
        "+LIVE_SUPABASE_DB_URL: ${{ secrets.LIVE_SUPABASE_DB_URL }}\n"
        "+const name = 'stand-in-role';\n"
        "+const CRON_SECRET: string = process.env.CRON_SECRET ?? '';\n"
        "+const token = `${prefix}-${process.env.UFA_ENGINE_SECRET || 'stand-in'}`;\n"
        f"+open(token ?? '', '{'a1b2c3d4' * 4}');\n"
        "+the settings names are listed in the config file\n"
    )
    assert secret_search.scan_added_lines(diff) == []


def test_a1_scanner_fails_a_change_that_adds_a_key_and_passes_its_removal(tmp_path):
    repo = tmp_path / "repo"
    repo.mkdir()
    git(repo, "init", "-q")
    git(repo, "config", "user.name", "Pipeline Test")
    git(repo, "config", "user.email", "pipeline@example.invalid")
    base = commit(repo, "README.md", "clean\n", "base")
    clean_head = commit(repo, "notes.txt", "ordinary words\n", "clean change")
    fake = fake_key_shapes()["github-token"]
    key_head = commit(repo, "notes.txt", "ordinary words\n" + fake + "\n", "adds a key")
    removed_head = commit(repo, "notes.txt", "ordinary words\n", "removes the key")
    script = CONFIG_DIR / "secret_search.py"

    def run(head: str):
        return subprocess.run(
            [sys.executable, "-I", str(script), "--base", base, "--head", head],
            cwd=repo,
            capture_output=True,
            text=True,
            timeout=60,
        )

    clean = run(clean_head)
    assert clean.returncode == 0, clean.stderr
    failed = run(key_head)
    assert failed.returncode == 1
    assert "notes.txt:" in failed.stdout
    assert "github-token" in failed.stdout
    assert fake not in failed.stdout and fake not in failed.stderr
    removed = run(removed_head)
    assert removed.returncode == 0, removed.stderr


def test_a1_secret_search_workflow_runs_the_scanner_on_pull_requests():
    doc = load_workflow(WORKFLOWS / "secret-search.yml")
    assert "pull_request" in on_config(doc)
    jobs = doc["jobs"]
    assert len(jobs) == 1
    job = next(iter(jobs.values()))
    text = job_text(job)
    assert "supabase/config/secret_search.py" in text
    assert "github.event.pull_request.base.sha" in text
    assert "github.event.pull_request.head.sha" in text
    checkout = next(step for step in job["steps"] if str(step.get("uses", "")).startswith("actions/checkout"))
    assert checkout.get("with", {}).get("fetch-depth") == 0


def test_secret_search_catches_a_database_address_with_its_password():
    lines = [
        "DATABASE_URL="
        + database_url(
            "postgres",
            "Sup3rExamplePassw0rd99",
            "db.abcdefghijklmnopqrst.supabase.co:5432/postgres",
            scheme="postgresql",
        ),
        "TEST_SUPABASE_DB_URL: '"
        + database_url(
            "postgres.abcd",
            "An0therExamplePw123456",
            "aws-0-us-east-1.pooler.supabase.com:6543/postgres",
        )
        + "'",
    ]
    for line in lines:
        diff = (
            "diff --git a/notes.txt b/notes.txt\n"
            "--- a/notes.txt\n"
            "+++ b/notes.txt\n"
            "@@ -0,0 +1,2 @@\n"
            "+clean line\n"
            f"+{line}\n"
        )
        findings = secret_search.scan_added_lines(diff)
        assert findings == [("notes.txt", 2, "database-address-with-password")], findings

    localhost = database_url("postgres", "postgres", "localhost:5432/postgres")
    diff = (
        "diff --git a/notes.txt b/notes.txt\n"
        "--- a/notes.txt\n"
        "+++ b/notes.txt\n"
        "@@ -0,0 +1,1 @@\n"
        f"+{localhost}\n"
    )
    assert secret_search.scan_added_lines(diff) == []


def test_a1_scanner_ignores_localhost_loopback_and_placeholder_database_passwords():
    reported = database_url("user", "realpassword", "host")
    diff = (
        "diff --git a/notes.txt b/notes.txt\n"
        "--- a/notes.txt\n"
        "+++ b/notes.txt\n"
        "@@ -0,0 +1,1 @@\n"
        f"+{reported}\n"
    )
    assert secret_search.scan_added_lines(diff) == [("notes.txt", 1, "database-address-with-password")]

    ignored = [
        database_url("user", "realpassword", "localhost:5432/postgres"),
        f"'{database_url('user', 'realpassword', 'localhost')}'",
        database_url("user", "realpassword", "127.0.0.1:5432/postgres"),
        database_url("user", "realpassword", "127.0.0.1"),
        database_url("user", "password", "db.example.com:5432/postgres"),
        database_url("user", "postgres", "db.example.com:5432/postgres"),
        database_url("user", "${DB_PASSWORD}", "db.example.com:5432/postgres"),
        database_url("user", "<password>", "db.example.com:5432/postgres"),
    ]
    for line in ignored:
        diff = (
            "diff --git a/notes.txt b/notes.txt\n"
            "--- a/notes.txt\n"
            "+++ b/notes.txt\n"
            "@@ -0,0 +1,1 @@\n"
            f"+{line}\n"
        )
        assert secret_search.scan_added_lines(diff) == [], line


# --- F110-A2: a preview build holds no Live value ---------------------------


def test_a2_names_per_environment_keep_live_out_of_preview():
    config = environments()
    names = config["environments"]
    assert {"checks", "test", "live"} <= set(names)
    valid = re.compile(r"^[A-Z][A-Z0-9_]*$")
    for environment, entry in names.items():
        assert isinstance(entry["names"], list), environment
        for name in entry["names"]:
            assert valid.match(name), (environment, name)
        assert valid.match(entry["database"]) or entry["database"], environment
    assert names["checks"]["names"] == []
    preview = names["test"]["preview_names"]
    assert isinstance(preview, list) and preview
    test_names = set(names["test"]["names"])
    live_names = set(names["live"]["names"])
    live_only = sorted(live_names - test_names)
    assert live_only, "at least one setting belongs only to Live"
    assert "LIVE_SUPABASE_DB_URL" in live_only
    assert set(preview) <= test_names, "a preview build holds only Test names"
    assert not (set(preview) & set(live_only)), "a preview build holds no Live-only name"
    assert not any(name.startswith("LIVE_") for name in preview)
    assert not any(name.startswith("NEXT_PUBLIC_") for name in live_only)
    assert "TEST_SUPABASE_DB_URL" in test_names and "TEST_SUPABASE_DB_URL" not in preview
    assert "TEST_SUPABASE_DB_URL" not in live_names


def test_a2_owner_link_secret_is_a_server_only_name():
    config = environments()
    names = config["environments"]
    server_only = config.get("server_only_names")
    assert isinstance(server_only, list)
    assert "UFA_OWNER_LINK_SECRET" in server_only
    assert set(server_only) <= set(names["test"]["names"])
    assert set(server_only) <= set(names["live"]["names"])
    assert "UFA_OWNER_LINK_SECRET" in names["test"]["preview_names"]
    assert all(not name.startswith("NEXT_PUBLIC_") for name in server_only)


def test_a2_guard_accepts_only_previews_without_live_values(tmp_path):
    config = environments()
    script = guard_script()
    clean = preview_env(config)
    result = run_node(script, clean, tmp_path, "guard.mjs", [json.dumps(clean)])
    assert result.returncode == 0, result.stderr
    assert result.stdout.strip() == "test"

    planted = "stand-in-live-value-not-printed"
    dirty = dict(clean)
    dirty["LIVE_SUPABASE_DB_URL"] = planted
    result = run_node(script, dirty, tmp_path, "guard.mjs", [json.dumps(dirty)])
    assert result.returncode == 13
    assert "LIVE_SUPABASE_DB_URL" in result.stderr
    assert planted not in result.stderr and planted not in result.stdout

    accepted = [
        {"UFA_ENVIRONMENT": "checks"},
        {"VERCEL_ENV": "production", "UFA_ENVIRONMENT": "live", "LIVE_SUPABASE_DB_URL": "set"},
        {"VERCEL_ENV": "production", "LIVE_SUPABASE_DB_URL": "set"},
        {"VERCEL_ENV": "preview", "UFA_ENVIRONMENT": "test"},
        {"VERCEL_ENV": "development"},
        {},
    ]
    for case in accepted:
        result = run_node(script, case, tmp_path, "guard.mjs", [json.dumps(case)])
        assert result.returncode == 0, (case, result.stderr)
        assert planted not in result.stdout and planted not in result.stderr

    rejected = [
        {"VERCEL_ENV": "preview", "UFA_ENVIRONMENT": "live"},
        {"VERCEL_ENV": "preview"},
        {"VERCEL_ENV": "preview", "UFA_ENVIRONMENT": "checks"},
        {"VERCEL_ENV": "development", "LIVE_SUPABASE_DB_URL": "set"},
        {"VERCEL_ENV": "preview", "UFA_ENVIRONMENT": "staging"},
        {"VERCEL_ENV": "production", "UFA_ENVIRONMENT": "test"},
    ]
    for case in rejected:
        result = run_node(script, case, tmp_path, "guard.mjs", [json.dumps(case)])
        if case.get("UFA_ENVIRONMENT") in ("staging", "checks"):
            assert result.returncode == 13 and "UFA_ENVIRONMENT" in result.stderr
        elif case == {"VERCEL_ENV": "preview"}:
            assert result.returncode == 13 and "UFA_ENVIRONMENT=test" in result.stderr
        elif "LIVE_SUPABASE_DB_URL" in case:
            assert result.returncode == 13 and "LIVE_SUPABASE_DB_URL" in result.stderr
        else:
            assert result.returncode == 13, (case, result.stdout, result.stderr)


def test_a2_next_config_refuses_a_preview_build_with_a_live_value(tmp_path):
    script = next_config_script()
    clean = preview_env(environments())
    result = run_node(script, clean, tmp_path, "next-config.mjs")
    assert result.returncode == 0, result.stderr

    planted = "stand-in-live-value-not-printed"
    dirty = dict(clean)
    dirty["LIVE_SUPABASE_DB_URL"] = planted
    result = run_node(script, dirty, tmp_path, "next-config.mjs")
    assert result.returncode != 0
    assert "LIVE_SUPABASE_DB_URL" in result.stderr
    assert planted not in result.stderr and planted not in result.stdout


# --- F110-A3: applying to Live cannot start without the named step ---------


def test_a3_the_approval_step_refuses_when_github_holds_no_required_reviewer(tmp_path):
    job = load_workflow(WORKFLOWS / "release.yml")["jobs"]["approve-live"]
    assert job["permissions"] == {"actions": "read"}
    fake_gh = tmp_path / "gh"
    for answer, code, allowed in (("1", 0, True), ("0", 0, False), ("", 0, False), ("", 1, False)):
        fake_gh.write_text(f"#!/bin/sh\necho '{answer}'\nexit {code}\n", encoding="utf-8")
        fake_gh.chmod(0o755)
        result = subprocess.run(
            ["bash", "-e", "-c", job["steps"][0]["run"]],
            env={"PATH": f"{tmp_path}:/usr/bin:/bin", "GITHUB_REPOSITORY": "example/example"},
            capture_output=True,
            text=True,
            timeout=60,
        )
        assert (result.returncode == 0) is allowed, (answer, code, result.stdout, result.stderr)


def test_a3_live_apply_needs_the_named_approval_step():
    doc = load_workflow(WORKFLOWS / "release.yml")
    on = on_config(doc)
    assert "push" in on and "workflow_dispatch" in on
    assert "pull_request" not in on
    inputs = on["workflow_dispatch"]["inputs"]
    assert inputs["apply"]["required"] is True
    assert inputs["apply"]["default"] == "none"
    assert set(inputs["apply"]["options"]) == {"none", "live"}

    jobs = doc["jobs"]
    assert {"apply-test", "approve-live", "apply-live"} <= set(jobs)
    approve = jobs["approve-live"]
    apply_live = jobs["apply-live"]
    apply_test = jobs["apply-test"]

    assert environment_name(approve) == "live"
    assert approve.get("steps"), "the approval step is a real job"
    assert "approve" in str(approve.get("name", "")).lower()
    assert "approve-live" in needs_of(apply_live)
    assert environment_name(apply_live) == "live"
    assert "LIVE_SUPABASE_DB_URL" in job_text(apply_live)
    assert "apply-migrations.sh" in job_text(apply_live)

    for job in (approve, apply_live):
        condition = str(job.get("if", ""))
        assert "github.event_name == 'workflow_dispatch'" in condition
        assert "inputs.apply == 'live'" in condition

    assert environment_name(apply_test) == "test"
    assert "github.event_name == 'push'" in str(apply_test.get("if", ""))
    assert "TEST_SUPABASE_DB_URL" in job_text(apply_test)
    assert "LIVE_SUPABASE_DB_URL" not in job_text(apply_test)
    assert "apply-migrations.sh" in job_text(apply_test)

    assert "test-clock.sql" in job_text(apply_test)
    assert [name for name, job in jobs.items() if "test-clock.sql" in job_text(job)] == ["apply-test"], "Live's clock is Vercel"
    assert "supportsCancellation" not in (REPO / "apps/web/vercel.json").read_text(encoding="utf-8")

    for name, job in jobs.items():
        if name != "apply-live":
            assert "LIVE_SUPABASE_DB_URL" not in job_text(job), name
        if name not in ("apply-live", "approve-live"):
            assert environment_name(job) != "live", name
        assert not may_fail_marks(job), name


def test_a3_migration_runner_needs_a_postgres_address_and_never_prints_it():
    script_path = CONFIG_DIR / "apply-migrations.sh"
    script = script_path.read_text(encoding="utf-8")
    assert "DATABASE_URL" in script
    assert "postgres://*|postgresql://*" in script
    assert "ON_ERROR_STOP=1" in script
    assert "supabase/migrations/[0-9][0-9][0-9][0-9]_*.sql" in script
    assert "echo \"$url\"" not in script and "echo $url" not in script
    bash_check = subprocess.run(["bash", "-n", str(script_path)], capture_output=True, text=True)
    assert bash_check.returncode == 0, bash_check.stderr

    env = {key: value for key, value in os.environ.items() if key != "DATABASE_URL"}
    missing = subprocess.run(["bash", str(script_path)], capture_output=True, text=True, env=env, timeout=30)
    assert missing.returncode == 2
    assert "DATABASE_URL" in missing.stderr
    wrong_env = dict(env)
    wrong_env["DATABASE_URL"] = "not-a-postgres-address"
    wrong = subprocess.run(["bash", str(script_path)], capture_output=True, text=True, env=wrong_env, timeout=30)
    assert wrong.returncode == 2
    assert "not-a-postgres-address" not in wrong.stderr and "not-a-postgres-address" not in wrong.stdout


def test_a3_migration_runner_applies_each_file_in_one_transaction():
    script = (CONFIG_DIR / "apply-migrations.sh").read_text(encoding="utf-8")
    calls = [line.strip() for line in script.splitlines() if 'psql "$url"' in line]
    assert len(calls) == 1, calls
    assert "--single-transaction" in calls[0], calls[0]
    assert '-f "$file"' in calls[0], calls[0]


def test_a3_releasing_doc_names_the_approval_step_and_the_limits():
    doc = (REPO / "docs" / "RELEASING.md").read_text(encoding="utf-8")
    for phrase in (
        "The three environments",
        "approve-live",
        "required reviewer",
        "GitHub Environment",
        "TEST_SUPABASE_DB_URL",
        "LIVE_SUPABASE_DB_URL",
        "supabase/config/environments.json",
        "apply-migrations.sh",
        "never runs on a push or a pull request",
        "continue-on-error",
    ):
        assert phrase in doc, phrase


# --- F110-A4: every check runs on a pull request and none may fail ---------


def test_a4_every_check_runs_on_pull_requests_and_none_may_fail():
    files = workflow_files()
    names = {path.name for path in files}
    assert {"checks.yml", "secret-search.yml", "release.yml", "walls.yml"} <= names
    for path in files:
        doc = load_workflow(path)
        assert isinstance(doc.get("jobs"), dict) and doc["jobs"], path.name
        assert not may_fail_marks(doc), f"{path.name} marks a job or step may fail"
        on = on_config(doc)
        if path.name in ("release.yml", "worker-image.yml"):  # these two make something; they check nothing
            assert "pull_request" not in on, f"{path.name} never runs on a pull request"
            continue
        assert "pull_request" in on, f"{path.name} does not run on a pull request"
        trigger = on["pull_request"]
        if isinstance(trigger, dict):
            assert "paths" not in trigger and "paths-ignore" not in trigger, path.name
            assert "branches-ignore" not in trigger, path.name
            branches = trigger.get("branches")
            if branches is not None:
                assert "main" in branches, path.name


def test_a4_checks_workflow_wires_every_suite_in_one_job():
    doc = load_workflow(WORKFLOWS / "checks.yml")
    on = on_config(doc)
    assert "pull_request" in on and "push" in on
    jobs = doc["jobs"]
    assert len(jobs) == 1, "checks.yml runs its checks as one job"
    job = next(iter(jobs.values()))
    runs = "\n".join(str(step.get("run", "")) for step in job.get("steps", []))
    for needed in (
        "npm run test:unit",
        "engine/tests",
        "supabase/config",
        "npm run build",
        "playwright.config.ts",
    ):
        assert needed in runs, needed
    assert "secrets." not in job_text(job)
    assert "continue-on-error" not in job_text(job)


def test_a4_environment_names_agree_with_the_release_workflow():
    names = environments()["environments"]
    test_names = set(names["test"]["names"])
    live_names = set(names["live"]["names"])
    assert "TEST_SUPABASE_DB_URL" in test_names
    assert "LIVE_SUPABASE_DB_URL" in live_names
    assert "LIVE_SUPABASE_DB_URL" not in test_names
    assert "TEST_SUPABASE_DB_URL" not in live_names
