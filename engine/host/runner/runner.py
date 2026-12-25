"""The runner inside the sandbox.

One run: fetch the run's folder from the company's files, run the one job (a
command given in the job specification), write a heartbeat while it runs, send
new and changed files back to the company's own folder, exit.

The model key is never in the sandbox (the starter adds it at the firewall), and
no secret is written into the run folder, the heartbeat, or any file the job
leaves behind: secrets live in the process environment only, and the child job
gets them from there, never from a file.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import threading
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple

from .files import (
    BUCKET_RE,
    URL_RE,
    CompanyFiles,
    FileFingerprint,
    RunnerFilesError,
    changed_files,
    check_id,
    files_from_spec,
    scan_folder,
)
from .heartbeat import HeartbeatWriter

EXIT_OK = 0
EXIT_JOB_FAILED = 1
EXIT_BAD_SPEC = 64
EXIT_FILES_ERROR = 65

MAX_FILE_BYTES = 64 * 1024 * 1024
MAX_REASON = 300
DEFAULT_WORK_DIR = "/vercel/sandbox/ufa/run"
DEFAULT_HEARTBEAT_PATH = "/vercel/sandbox/ufa/heartbeat.json"
DEFAULT_HEARTBEAT_INTERVAL = 20.0
HOME_ASK = "UFA_FILES_HOME_ASK"  # the job writes this file to have its files sent home now, and reads the answer beside it
HOME_LOOK_SECONDS = 0.25
SEND_TRIES, SEND_PAUSE = 3, 2.0  # one answer that does not come throws no finished work away

SPEC_REQUIRED = ("job_id", "company_id", "run_id", "attempt", "command", "files")
SPEC_OPTIONAL = ("work_dir", "heartbeat_path", "heartbeat_interval_seconds", "secret_env_names")
SPEC_KEYS = set(SPEC_REQUIRED) | set(SPEC_OPTIONAL)

SECRET_NAME_RE = re.compile(r"(TOKEN|KEY|SECRET|PASSWORD|REFRESH)", re.IGNORECASE)
MODEL_KEY_NAME_RE = re.compile(r"MODEL.*(KEY|TOKEN)|(KEY|TOKEN).*MODEL", re.IGNORECASE)
PROVIDER_KEY_NAME_RE = re.compile(
    r"^(OPENAI|ANTHROPIC|CLAUDE|GEMINI|GOOGLE_AI|GOOGLE_GENERATIVE_AI|MISTRAL|GROQ|OPENROUTER|COHERE|TOGETHER|PERPLEXITY|XAI|DEEPSEEK|AZURE_OPENAI)_(API_KEY|KEY|TOKEN)$",
    re.IGNORECASE,
)
INFRA_KEY_NAMES = {
    "SUPABASE_SERVICE_ROLE_KEY",
    "SUPABASE_SERVICE_KEY",
    "SERVICE_ROLE_KEY",
    "VERCEL_TOKEN",
    "VERCEL_OIDC_TOKEN",
    "CRON_SECRET",
}


class RunnerError(Exception):
    """The runner cannot do its job; `code` is the process exit code."""

    def __init__(self, reason: str, code: int = EXIT_JOB_FAILED):
        super().__init__(reason)
        self.reason = reason
        self.code = code


@dataclass
class RunResult:
    exit_code: int
    job_exit_code: int
    reason: Optional[str]
    changed_files: List[str]
    beats: int
    loaded_files: List[str]


def _check_absolute_path(value: Any, field: str) -> str:
    if not isinstance(value, str) or not value.startswith("/") or "\x00" in value:
        raise RunnerError(f"{field} must be an absolute path inside the sandbox", EXIT_BAD_SPEC)
    return value


def load_spec(path: Path) -> Dict[str, Any]:
    """Read and check the job specification written by the starter (no secrets in it)."""
    try:
        raw = json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        raise RunnerError("the job specification could not be read", EXIT_BAD_SPEC) from None
    if not isinstance(raw, dict):
        raise RunnerError("the job specification must be an object", EXIT_BAD_SPEC)
    extra = sorted(set(raw) - SPEC_KEYS)
    if extra:
        raise RunnerError(f"the job specification has an unknown field {extra[0]!r}", EXIT_BAD_SPEC)
    missing = [field for field in SPEC_REQUIRED if field not in raw]
    if missing:
        raise RunnerError(f"the job specification is missing {missing[0]!r}", EXIT_BAD_SPEC)
    try:
        job_id = check_id(raw["job_id"], "job_id")
        company_id = check_id(raw["company_id"], "company_id")
        run_id = check_id(raw["run_id"], "run_id")
    except RunnerFilesError as error:
        raise RunnerError(str(error), EXIT_BAD_SPEC) from None
    attempt = raw["attempt"]
    if not isinstance(attempt, int) or isinstance(attempt, bool) or attempt < 1:
        raise RunnerError("attempt must be a positive whole number", EXIT_BAD_SPEC)
    command = raw["command"]
    if not isinstance(command, list) or not 1 <= len(command) <= 64:
        raise RunnerError("command must be a list of 1 to 64 parts", EXIT_BAD_SPEC)
    clean_command: List[str] = []
    for part in command:
        if not isinstance(part, str) or not part or len(part) > 1024 or "\x00" in part:
            raise RunnerError("command parts must be plain non-empty strings", EXIT_BAD_SPEC)
        clean_command.append(part)
    files = raw["files"]
    if not isinstance(files, dict) or set(files) != {"url", "bucket"}:
        raise RunnerError("files must name the company files url and bucket", EXIT_BAD_SPEC)
    if not isinstance(files["url"], str) or not URL_RE.match(files["url"]):
        raise RunnerError("the company files url must be an https address", EXIT_BAD_SPEC)
    if not isinstance(files["bucket"], str) or not BUCKET_RE.match(files["bucket"]):
        raise RunnerError("the company files bucket name is not a plain name", EXIT_BAD_SPEC)
    work_dir = _check_absolute_path(raw.get("work_dir", DEFAULT_WORK_DIR), "work_dir")
    heartbeat_path = _check_absolute_path(raw.get("heartbeat_path", DEFAULT_HEARTBEAT_PATH), "heartbeat_path")
    work_resolved = Path(work_dir).resolve()
    heart_resolved = Path(heartbeat_path).resolve()
    try:
        heart_resolved.relative_to(work_resolved)
        raise RunnerError("the heartbeat file must live outside the run folder", EXIT_BAD_SPEC)
    except ValueError:
        pass
    interval = raw.get("heartbeat_interval_seconds", DEFAULT_HEARTBEAT_INTERVAL)
    if not isinstance(interval, (int, float)) or isinstance(interval, bool) or not 0 < interval <= 3600:
        raise RunnerError("heartbeat_interval_seconds must be within one hour", EXIT_BAD_SPEC)
    secret_names = raw.get("secret_env_names", [])
    if not isinstance(secret_names, list) or any(not isinstance(name, str) for name in secret_names):
        raise RunnerError("secret_env_names must be a list of names", EXIT_BAD_SPEC)
    return {
        "job_id": job_id,
        "company_id": company_id,
        "run_id": run_id,
        "attempt": attempt,
        "command": clean_command,
        "work_dir": work_dir,
        "heartbeat_path": heartbeat_path,
        "heartbeat_interval_seconds": float(interval),
        "secret_env_names": list(secret_names),
        "files": {"url": files["url"], "bucket": files["bucket"]},
    }


def secret_values(environ: Dict[str, str]) -> List[str]:
    """Values a failure line must never repeat: anything held under a secret-like name."""
    values: List[str] = []
    for name, value in environ.items():
        if not isinstance(value, str) or len(value) < 6:
            continue
        if SECRET_NAME_RE.search(name):
            values.append(value)
            bearer = re.match(r"^Bearer\s+(.+)$", value, re.IGNORECASE)
            if bearer and len(bearer.group(1)) >= 6:
                values.append(bearer.group(1))
    return sorted(set(values), key=len, reverse=True)


def sanitize_reason(text: str, environ: Dict[str, str]) -> str:
    """One plain line of at most 300 characters with every secret value hidden."""
    lines = [line.strip() for line in str(text or "").splitlines() if line.strip()]
    line = lines[-1] if lines else ""
    try:
        line = str(json.loads(line)["message"])  # the engine's own answer: its plain sentence, not the first part of its record
    except (ValueError, TypeError, KeyError):
        pass
    for value in secret_values(environ):
        line = line.replace(value, "[hidden]")
    line = re.sub(r"\s+", " ", line).strip()
    return line[:MAX_REASON]


def _forbidden_env_name(name: str) -> bool:
    if name == "UFA_JOB_FILES_TOKEN" or name in INFRA_KEY_NAMES:
        return True
    return bool(MODEL_KEY_NAME_RE.search(name) or PROVIDER_KEY_NAME_RE.match(name))


def child_environment(environ: Dict[str, str], secret_env_names: List[str]) -> Dict[str, str]:
    """The job process's environment: job secrets from env only, never the model or infra keys."""
    child: Dict[str, str] = {}
    for name, value in environ.items():
        if _forbidden_env_name(name) or not isinstance(value, str):
            continue
        child[name] = value
    for name in secret_env_names:
        if name in environ and not _forbidden_env_name(name):
            child[name] = environ[name]
    return child


def _default_command(
    command: List[str], work_dir: Path, env: Dict[str, str]
) -> Tuple[int, str]:
    try:
        done = subprocess.run(
            command,
            cwd=str(work_dir),
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            errors="replace",
        )
    except FileNotFoundError:
        return 127, "The job's program was not found in the worker image."
    except PermissionError:
        return 126, "The job's program could not be started."
    if done.returncode == 0:
        return 0, ""
    return int(done.returncode), done.stderr or done.stdout or f"The job exited with code {done.returncode}."


def run_job(
    spec: Dict[str, Any],
    *,
    files: Optional[CompanyFiles] = None,
    environ: Optional[Dict[str, str]] = None,
    work_dir: Optional[Path] = None,
    heartbeat_path: Optional[Path] = None,
    heartbeat_interval: Optional[float] = None,
    run_command: Optional[Callable[[List[str], Path, Dict[str, str]], Any]] = None,
    on_beat: Optional[Callable[[Dict[str, object]], None]] = None,
    clock: Optional[Callable[[], datetime]] = None,
) -> RunResult:
    env = dict(os.environ if environ is None else environ)
    run_dir = Path(work_dir) if work_dir is not None else Path(spec["work_dir"])
    beat_path = Path(heartbeat_path) if heartbeat_path is not None else Path(spec["heartbeat_path"])
    if not run_dir.is_absolute() or not beat_path.is_absolute():
        raise RunnerError("work_dir and heartbeat_path must be absolute paths", EXIT_BAD_SPEC)
    run_dir.mkdir(parents=True, exist_ok=True)
    beat_path.parent.mkdir(parents=True, exist_ok=True)

    company_id = spec["company_id"]
    run_id = spec["run_id"]
    try:
        company_files = files if files is not None else files_from_spec(spec["files"], env)
        company_files.fetch_run_folder(company_id, run_id, run_dir)
    except RunnerFilesError as error:
        raise RunnerError(str(error), EXIT_FILES_ERROR) from None
    before = scan_folder(run_dir)
    sent, last_seen = dict(before), dict(before)
    sending = threading.Lock()  # a beat and the job's own ask never carry the same file at once

    def send(names: List[str], now: Dict[str, FileFingerprint]) -> None:
        for name in names:
            data = (run_dir / name).read_bytes()
            if len(data) > MAX_FILE_BYTES:
                raise RunnerFilesError("a job file is too big to send back")
            for tried in range(1, SEND_TRIES + 1):
                try:
                    company_files.send_run_changes(company_id, run_id, [(name, data)])
                    break
                except RunnerFilesError:
                    if tried == SEND_TRIES:
                        raise
                    time.sleep(SEND_PAUSE)
            sent[name] = now[name]

    def send_so_far(_beat: Dict[str, object]) -> None:
        """The job's time limit takes the whole sandbox with it, so finished files go home while the job works on."""
        with sending:
            now = scan_folder(run_dir)
            # A file still changing between two beats may be half written: it goes with the next one.
            ready = [name for name in changed_files(sent, now) if last_seen.get(name) == now[name] and now[name].size <= MAX_FILE_BYTES]
            last_seen.clear()
            last_seen.update(now)
            send(ready, now)

    ask = beat_path.parent / "files-home"
    over = threading.Event()

    def send_when_asked() -> None:
        """The job waits for this before it records a page as built: a record is never home before its files."""
        while not over.wait(HOME_LOOK_SECONDS):
            try:
                token = ask.read_text(encoding="utf-8")
                ask.unlink()
            except OSError:
                continue
            try:
                with sending:
                    now = scan_folder(run_dir)
                    send(changed_files(sent, now), now)
                said = "home"
            except (OSError, RunnerFilesError):
                said = "not home"
            half = ask.with_name(f"{ask.name}.half")
            half.write_text(f"{token} {said}", encoding="utf-8")
            half.replace(ask.with_name(f"{ask.name}.answer"))

    def each_beat(beat: Dict[str, object]) -> None:
        try:
            send_so_far(beat)
        except (OSError, RunnerFilesError):
            pass  # the next beat sends it, and the end of the job says so when it cannot be sent at all
        if on_beat is not None:
            on_beat(beat)

    interval = spec.get("heartbeat_interval_seconds", DEFAULT_HEARTBEAT_INTERVAL)
    if heartbeat_interval is not None:
        interval = heartbeat_interval
    heartbeat = HeartbeatWriter(
        beat_path,
        job_id=spec["job_id"],
        company_id=company_id,
        attempt=spec["attempt"],
        interval_seconds=float(interval),
        clock=clock or (lambda: datetime.now(timezone.utc)),
        on_beat=each_beat,
    )
    heartbeat.start()
    command = list(spec["command"])
    child_env = {**child_environment(env, list(spec.get("secret_env_names", []))), HOME_ASK: str(ask)}
    listener = threading.Thread(target=send_when_asked, name="files-home", daemon=True)
    listener.start()
    job_exit = 1
    reason: Optional[str] = None
    try:
        runner = run_command or _default_command
        try:
            outcome = runner(command, run_dir, child_env)
        except Exception as error:  # the job's own failure path
            outcome = (1, f"The job could not run: {type(error).__name__}")
        if isinstance(outcome, tuple):
            job_exit = int(outcome[0])
            raw_reason = str(outcome[1] or "")
        else:
            job_exit = int(outcome)
            raw_reason = ""
        if job_exit != 0:
            reason = sanitize_reason(raw_reason or f"The job exited with code {job_exit}.", env) or "The job failed."
    finally:
        over.set()
        listener.join()
        heartbeat.stop()

    with sending:
        after = scan_folder(run_dir)
        # What is home already does not go again: 25 MB sent twice was cut off by the time limit. A file that went home changed
        # and was put back since does go again, or the company keeps the passing state of it.
        changed = sorted({*changed_files(before, after), *changed_files(sent, after)})
        try:
            send(changed_files(sent, after), after)
        except (OSError, RunnerFilesError) as error:
            raise RunnerError(str(error), EXIT_FILES_ERROR) from None

    exit_code = EXIT_OK if job_exit == 0 else job_exit
    return RunResult(
        exit_code=exit_code,
        job_exit_code=job_exit,
        reason=reason,
        changed_files=changed,
        beats=heartbeat.beats,
        loaded_files=sorted(before),
    )


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(prog="engine.host.runner", description="Run one job inside the worker sandbox.")
    sub = parser.add_subparsers(dest="command", required=True)
    run = sub.add_parser("run", help="fetch the run folder, run the job, send changed files back")
    run.add_argument("--spec", required=True, help="path to the job specification JSON")
    args = parser.parse_args(argv)
    try:
        spec = load_spec(Path(args.spec))
        result = run_job(spec)
    except RunnerError as error:
        print(error.reason, file=sys.stderr)
        return error.code
    except Exception as error:  # keep the failure path real and never print a secret
        print(f"The runner stopped: {type(error).__name__}", file=sys.stderr)
        return EXIT_JOB_FAILED
    if result.reason:
        print(result.reason, file=sys.stderr)
    else:
        print(f"done: {len(result.changed_files)} file(s) sent back")
    return result.exit_code


if __name__ == "__main__":
    raise SystemExit(main())
