"""The heartbeat the sandbox runner writes while the one job runs.

Inside the sandbox it is a small JSON file with no secret in it; the outside
starter watches the file and renews the job's lease through the keeper. The
file lives beside the run folder, never inside it, so it is never sent back as
a job file, and with saved copies off it dies with the sandbox.
"""
from __future__ import annotations

import json
import os
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable, Dict, Optional

from .files import check_id


def time_text(when: Optional[datetime] = None) -> str:
    when = when or datetime.now(timezone.utc)
    if when.tzinfo is None:
        when = when.replace(tzinfo=timezone.utc)
    return when.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


class HeartbeatWriter:
    """Writes a beat now and on a fixed interval until stopped."""

    def __init__(
        self,
        path: Path,
        *,
        job_id: str,
        company_id: str,
        attempt: int,
        interval_seconds: float = 20.0,
        clock: Callable[[], datetime] = lambda: datetime.now(timezone.utc),
        on_beat: Optional[Callable[[Dict[str, object]], None]] = None,
    ) -> None:
        self.path = Path(path)
        self.job_id = check_id(job_id, "job_id")
        self.company_id = check_id(company_id, "company_id")
        if not isinstance(attempt, int) or isinstance(attempt, bool) or attempt < 1:
            raise ValueError("attempt must be a positive whole number")
        self.attempt = attempt
        if not isinstance(interval_seconds, (int, float)) or interval_seconds <= 0:
            raise ValueError("heartbeat interval must be positive")
        self.interval_seconds = float(interval_seconds)
        self.clock = clock
        self.on_beat = on_beat
        self._stop = threading.Event()
        self._thread: Optional[threading.Thread] = None
        self.beats = 0
        self.last: Optional[Dict[str, object]] = None

    def payload(self) -> Dict[str, object]:
        return {
            "job_id": self.job_id,
            "company_id": self.company_id,
            "attempt": self.attempt,
            "beat_at": time_text(self.clock()),
            "beats": self.beats + 1,
        }

    def beat(self) -> Dict[str, object]:
        payload = self.payload()
        self.path.parent.mkdir(parents=True, exist_ok=True)
        temp = self.path.with_name(f".{self.path.name}.{os.getpid()}.tmp")
        data = json.dumps(payload, sort_keys=True).encode("utf-8")
        fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        try:
            os.write(fd, data)
        finally:
            os.close(fd)
        os.replace(temp, self.path)
        self.beats += 1
        self.last = payload
        if self.on_beat is not None:
            self.on_beat(payload)
        return payload

    def _loop(self) -> None:
        while not self._stop.wait(self.interval_seconds):
            try:
                self.beat()
            except OSError:
                pass

    def start(self) -> "HeartbeatWriter":
        self.beat()
        self._thread = threading.Thread(target=self._loop, name="ufa-runner-heartbeat", daemon=True)
        self._thread.start()
        return self

    def stop(self) -> None:
        self._stop.set()
        if self._thread is not None:
            self._thread.join(timeout=5)
            self._thread = None

    def __enter__(self) -> "HeartbeatWriter":
        return self.start()

    def __exit__(self, *exc_info: object) -> None:
        self.stop()


def read_heartbeat(path: Path) -> Optional[Dict[str, object]]:
    try:
        raw = json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return raw if isinstance(raw, dict) else None
