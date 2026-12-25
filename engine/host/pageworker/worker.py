"""F102 page worker for Skill 71: one model session for one item.

Skill 71's swarm runner starts this command through its ``generic-shell``
runtime (``scripts/swarm_runner.py``, placeholders ``{run_dir} {stage} {item}
{kind} {brief} {note}``).  The worker prints ``SESSION: <id>``, asks the
writer model for the item (or the checker model for a review), writes only the
named outputs and the note file, and writes no receipt, review or gate state.
Model routes come from ``--writer-route``/``--checker-route`` or the
``UFA_PAGE_WORKER_WRITER_ROUTE``/``UFA_PAGE_WORKER_CHECKER_ROUTE`` settings;
Skill 71's own files are found at ``--skill-root``, ``UFA_SKILL71_ROOT`` or
``UFA_PACK_ROOT``/71-blackceo-signature-page.

Start Skill 71's runner with ``runner_env(...)``: its official review receipt is
written by the runner, not by this worker, and says "independent" with one model
unless ``SKILL71_REVIEWER_MODEL`` is set there.  A one-model review is refused
without it.

With ``--desk`` (the engine's ``skill71/desk.py``) the item is made to pass Skill 71's own checks before it is
handed in: the desk's ``writing/<stage>.md`` in the run folder is read beside the brief, and its ``## Read``
list takes the place of the contract's; the outputs are written one at a time, so a session that was cut off
goes on from the file it stopped at; and what ``desk.py check`` refuses goes back to the writer, at most
``MAX_REPAIRS`` times.

Exit codes follow the Skill 71 spawn contract: 0 done, 2 connection failure,
3 the item could not be made or a read/write was refused.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import time
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Dict, Iterable, List, Mapping, Optional, Sequence, Tuple

from engine.host.models import InvalidInput, ModelRequestError, wire

EXIT_OK = 0
EXIT_CONNECTION = 2
EXIT_ITEM_FAILED = 3

SESSION_PREFIX = "SESSION:"
MAX_PROMPT_FILE_CHARS = 60_000
MAX_PROMPT_TOTAL_CHARS = 180_000
DESK_PROMPT_CHARS = 320_000  # Skill 71's long-form guide is 194,000 characters and governs the copy whole
SHORT_TEXTS = "finished_words"  # the criterion the engine's desk asks a copy review for by this name (desk.py finished)
NAMED_CRITERIA = re.compile(r"^Criteria the review must score: (.+)$", re.M)  # the names desk.py criteria() gives, the one above among them
LOWEST_SCORE = 8  # Skill 71's stage contract, for the copy
MAX_REPAIRS = 3  # the copy guides' own limit
SESSION_SECONDS = 900  # when Skill 71's runner ends a writer; a runner that gives a stage another time says so (SKILL71_WORKER_SECONDS)
REVIEW_SECONDS = 580  # and a reviewer after 600
END_SECONDS = 20  # the last answer is home this long before the session's end
ASK_SECONDS = 250  # the longest answer of a model that thinks took 190 seconds: with less than this left, no repair is asked for
RETURNED = "The reviewer failed this item. Defects:"  # the runner's own words when a review sends an item back
DEFAULT_MAX_TOKENS = 8192
DEFAULT_TIMEOUT = 60.0

ID_RE = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$")
ADDRESS_RE = re.compile(r"^https?://[^\s@]+$")
KEY_NAME_RE = re.compile(r"^[A-Z][A-Z0-9_]{1,79}$")
WIRE_FORMATS = ("openai_chat", "anthropic_messages")
KINDS = ("work", "review")
PRIVATE_DENY_FILES = (
    "state.json",
    "run-events.jsonl",
    "runner-state.json",
    "runner-log.jsonl",
    "runner-fallback.json",
    "browser-sessions.jsonl",
    "test-scenario.json",
    "crash-once",
)
PRIVATE_DENY_DIRS = ("receipts", "reviews", "briefs", "attempts")
TEXT_SUFFIXES = (".md", ".txt", ".json", ".html", ".css", ".js", ".csv", ".yml", ".yaml", ".py", ".sh", "")


class PageWorkerError(Exception):
    """Base error with the process exit code the runner observes."""

    code = EXIT_ITEM_FAILED

    def __init__(self, reason: str):
        super().__init__(reason)
        self.reason = reason


class ConnectionFailure(PageWorkerError):
    """The model connection could not be reached or gave no usable answer."""

    code = EXIT_CONNECTION


class ItemFailed(PageWorkerError):
    """The model could not make the item, or its answer failed validation."""

    code = EXIT_ITEM_FAILED


class PathRefused(ItemFailed):
    """A read outside the brief or a write outside the named outputs."""


@dataclass(frozen=True)
class Route:
    """One engine ``model_connection`` shape; a route names its key, never a key value."""

    role: str
    address: str
    wire_format: str
    model: str
    key_name: Optional[str] = None

    def connection(self) -> Dict[str, Any]:
        kind = "9router_style" if self.wire_format == "openai_chat" else "provider_style"
        return {
            "connection_id": f"pageworker_{self.role}",
            "company_id": "pageworker",
            "connection_name": f"Page worker {self.role}",
            "kind": kind,
            "address": self.address,
            "key_name": self.key_name,
        }


def load_route(path: Path, role: str) -> Route:
    """Read one F99 model_connection route from a JSON file (no key value in it)."""
    raw_path = Path(path)
    try:
        data = json.loads(raw_path.read_text(encoding="utf-8"))
    except OSError:
        raise ConnectionFailure(f"the {role} model connection file could not be read") from None
    except (ValueError, UnicodeError):
        raise ConnectionFailure(f"the {role} model connection file is not valid JSON") from None
    if not isinstance(data, dict):
        raise ConnectionFailure(f"the {role} model connection must be an object")
    address = data.get("address")
    wire_format = data.get("wire_format")
    model = data.get("model")
    key_name = data.get("key_name")
    if not isinstance(address, str) or not ADDRESS_RE.match(address):
        raise ConnectionFailure(f"the {role} model connection has no plain http or https address")
    if wire_format not in WIRE_FORMATS:
        raise ConnectionFailure(f"the {role} model connection wire format is not known")
    if not isinstance(model, str) or not model.strip() or len(model) > 200 or "\n" in model or "\r" in model:
        raise ConnectionFailure(f"the {role} model connection has no model name set")
    if key_name is not None and (not isinstance(key_name, str) or not KEY_NAME_RE.match(key_name)):
        raise ConnectionFailure(f"the {role} model connection key_name is not a plain setting name")
    return Route(role=role, address=address, wire_format=wire_format, model=model.strip(), key_name=key_name)


def _secret_reader(name: str) -> str:
    """Read the named setting from the process environment only; never from a file."""
    value = os.environ.get(name)
    if not value:
        raise KeyError(name)
    return value


def _complete(route: Route, messages: Sequence[Mapping[str, Any]], max_tokens: int, timeout: float) -> str:
    """Ask one model route for one answer through F99's frozen wire client."""
    try:
        turn = wire.complete_turn(
            route.connection(),
            route.model,
            list(messages),
            (),
            secret_reader=_secret_reader,
            timeout=timeout,
            max_tokens=max_tokens,
        )
    except ModelRequestError as error:
        raise ConnectionFailure(error.reason) from None
    except InvalidInput as error:
        raise ConnectionFailure(str(error)) from None
    if turn.get("tool_calls"):
        raise ItemFailed("The model answered with a tool call instead of the item's content.")
    text = turn.get("text")
    if not isinstance(text, str):
        raise ItemFailed("The model gave no words for the item.")
    return text


# ---------------------------------------------------------------------------
# Brief parsing


def _sections(text: str) -> Dict[str, List[str]]:
    sections: Dict[str, List[str]] = {"": []}
    current = ""
    for line in text.splitlines():
        if line.startswith("## "):
            current = line.strip()
            sections.setdefault(current, [])
        else:
            sections.setdefault(current, []).append(line)
    return sections


def _remove_parentheticals(text: str) -> str:
    return re.sub(r"\s*\([^)]*\)", " ", text)


def _path_candidates(line: str) -> List[str]:
    """Pull likely path names from one brief bullet, without searching files."""
    body = _remove_parentheticals(line.strip())
    found: List[str] = []
    for token in re.findall(r"[A-Za-z0-9_.\-/~]+", body):
        token = token.strip("`'\"")
        if not token or token in (".", ".."):
            continue
        if "/" in token or token.endswith((".md", ".json", ".txt", ".html", ".png", ".pdf")):
            if token not in found:
                found.append(token)
    return found


def _input_and_read_candidates(lines: Iterable[str], *, allow_all: bool) -> List[str]:
    candidates: List[str] = []
    for raw in lines:
        line = raw.strip()
        if not line.startswith("- "):
            continue
        body = line[2:].strip()
        low = body.lower()
        if not allow_all and (low.startswith("run folder:") or low.startswith("scores file to write:")):
            continue
        for candidate in _path_candidates(body):
            if candidate not in candidates:
                candidates.append(candidate)
    return candidates


def load_brief(path: Path) -> Dict[str, Any]:
    """Read the brief's named outputs, inputs and reads; no other file is opened."""
    brief_path = Path(path)
    try:
        text = brief_path.read_text(encoding="utf-8")
    except OSError:
        raise ItemFailed("the brief could not be read") from None
    except UnicodeError:
        raise ItemFailed("the brief is not UTF-8 text") from None
    sections = _sections(text)
    outputs: List[str] = []
    for raw in sections.get("## Expected outputs", []):
        line = raw.strip()
        if line.startswith("- "):
            value = _remove_parentheticals(line[2:]).strip().strip("`")
            if value and value not in outputs:
                outputs.append(value)
    input_candidates = _input_and_read_candidates(sections.get("## Inputs", []), allow_all=False)
    read_candidates = _input_and_read_candidates(sections.get("## Read before working", []), allow_all=True)
    read_candidates += _input_and_read_candidates(sections.get("## Read before scoring", []), allow_all=True)
    objective = ""
    for line in text.splitlines():
        if line.strip().lower().startswith("objective:"):
            objective = line.split(":", 1)[1].strip()
            break
    return {
        "path": brief_path,
        "text": text,
        "outputs": outputs,
        "input_candidates": input_candidates,
        "read_candidates": read_candidates,
        "objective": objective,
    }


# ---------------------------------------------------------------------------
# Path guards


def _inside(path: Path, root: Optional[Path]) -> bool:
    if root is None:
        return False
    return path == root or root in path.parents


def _looks_like_escape(raw: str) -> bool:
    path = Path(raw)
    return path.is_absolute() or ".." in path.parts or raw.startswith("~")


class ReadGuard:
    """Only the brief, its named inputs and Skill 71's reference files may be read."""

    def __init__(
        self,
        run_dir: Path,
        skill_root: Optional[Path],
        brief_path: Path,
        note_path: Path,
        *,
        scores_path: Optional[Path] = None,
        explicit_reads: Iterable[Path] = (),
        expected_outputs: Iterable[Path] = (),
    ) -> None:
        self.run_dir = Path(run_dir).resolve()
        self.skill_root = Path(skill_root).resolve() if skill_root is not None else None
        self.brief_path = Path(brief_path).resolve()
        self.note_path = Path(note_path).resolve()
        self.scores_path = Path(scores_path).resolve() if scores_path is not None else None
        self.explicit_reads = tuple(Path(p).resolve() for p in explicit_reads)
        self.expected_outputs = tuple(Path(p).resolve() for p in expected_outputs)
        self.read_paths: List[Path] = []

    def _allowed(self, path: Path) -> bool:
        if path in (self.brief_path, self.note_path) or (self.scores_path is not None and path == self.scores_path):
            return True
        if _inside(path, self.run_dir):
            if _inside(path, self.run_dir / "private"):
                return False
            if path in self.expected_outputs:
                return True
            if any(path == item or item in path.parents for item in self.explicit_reads):
                return True
            return False
        if self.skill_root is not None and _inside(path, self.skill_root):
            if _inside(path, self.skill_root / "references"):
                return True
            return any(path == item or item in path.parents for item in self.explicit_reads)
        return False

    def check(self, path: Path) -> Path:
        resolved = Path(path)
        if not resolved.is_absolute():
            resolved = self.run_dir / resolved
        resolved = resolved.resolve()
        if not self._allowed(resolved):
            raise PathRefused(f"read outside the brief: {self._label(resolved)}")
        return resolved

    def read_text(self, path: Path) -> str:
        resolved = self.check(path)
        try:
            text = resolved.read_text(encoding="utf-8", errors="replace")
        except OSError:
            raise ItemFailed(f"a file named in the brief could not be read: {self._label(resolved)}") from None
        self.read_paths.append(resolved)
        return text

    def _label(self, path: Path) -> str:
        for root in (self.run_dir, self.skill_root):
            if _inside(path, root):
                return str(path.relative_to(root))
        return path.name


class WriteGuard:
    """Only the brief's named outputs, the note file and a review's scores file may be written."""

    def __init__(
        self,
        run_dir: Path,
        skill_root: Optional[Path],
        expected_outputs: Sequence[str],
        note_path: Path,
        *,
        kind: str = "work",
    ) -> None:
        self.run_dir = Path(run_dir).resolve()
        self.skill_root = Path(skill_root).resolve() if skill_root is not None else None
        self.note_path = self._resolve_inside(str(note_path), "note")
        self.scores_path = Path(str(self.note_path) + ".scores.json") if kind == "review" else None
        self.outputs: Dict[str, Path] = {}
        for raw in expected_outputs:
            target = self._resolve_inside(raw, "named output")
            if _inside(target, self.run_dir / "private") or self._forbidden(target):
                raise PathRefused(f"write outside the named outputs: {raw}")
            key = target.relative_to(self.run_dir).as_posix()
            if key in self.outputs:
                raise PathRefused(f"write outside the named outputs: {raw} appears twice")
            self.outputs[key] = target
        if self._forbidden(self.note_path):
            raise PathRefused("the note path is not a plain note file")
        self.written: List[Path] = []

    def _resolve_inside(self, raw: str, label: str) -> Path:
        value = Path(raw.strip().strip("`"))
        candidate = value if value.is_absolute() else (self.run_dir / value)
        resolved = candidate.resolve()
        if not _inside(resolved, self.run_dir):
            raise PathRefused(f"a {label} path must stay inside the run folder: {raw}")
        return resolved

    def _forbidden(self, path: Path) -> bool:
        if not _inside(path, self.run_dir):
            return True
        if self.skill_root is not None and _inside(path, self.skill_root):
            return True
        rel = path.relative_to(self.run_dir)
        parts = rel.parts
        if any(part in ("receipts", "reviews") for part in parts):
            return True
        if path.name.endswith(".review.json") or "gate" in (parts[0] if parts else ""):
            return True
        if rel.as_posix() in PRIVATE_DENY_FILES:
            return True
        if parts and parts[0] == "private":
            if len(parts) < 2:
                return True
            if parts[1] in PRIVATE_DENY_DIRS or parts[1] in PRIVATE_DENY_FILES:
                return True
            if parts[1] == "notes":
                return path not in (self.note_path, self.scores_path)
            return True
        return False

    def _allowed(self, path: Path) -> bool:
        if self._forbidden(path):
            return False
        if path in (self.note_path, self.scores_path):
            return True
        return path in set(self.outputs.values())

    def write_text(self, path: Path, text: str) -> Path:
        resolved = Path(path)
        if not resolved.is_absolute():
            resolved = self.run_dir / resolved
        resolved = resolved.resolve()
        if not self._allowed(resolved):
            raise PathRefused(f"write outside the named outputs: {resolved.name}")
        if not isinstance(text, str):
            raise ItemFailed("only text outputs can be written")
        resolved.parent.mkdir(parents=True, exist_ok=True)
        resolved.write_text(text, encoding="utf-8")
        self.written.append(resolved)
        return resolved

    def write_note(self, text: str) -> Path:
        return self.write_text(self.note_path, text)

    def write_outputs(self, files: Any, *, partial: bool = False) -> List[Path]:
        if not isinstance(files, dict) or not files:
            raise ItemFailed("the model returned no named outputs")
        prepared: List[Tuple[Path, str]] = []
        seen: set = set()
        for raw_key, value in files.items():
            if not isinstance(raw_key, str) or not raw_key.strip():
                raise PathRefused("a write outside the named outputs has no plain name")
            key = raw_key.strip().strip("`")
            target = self._resolve_inside(key, "named output")
            if target not in set(self.outputs.values()):
                raise PathRefused(f"write outside the named outputs: {raw_key}")
            if target in seen:
                raise PathRefused(f"write outside the named outputs: {raw_key} appears twice")
            if not isinstance(value, str):
                if value is None or (target.suffix.lower() == ".json" and isinstance(value, (dict, list, int, float, bool))):
                    value = json.dumps(value, indent=2, sort_keys=True) + "\n"
                else:
                    raise ItemFailed(f"the model gave no text for {raw_key}")
            seen.add(target)
            prepared.append((target, value))
        missing = [] if partial else [key for key, target in self.outputs.items() if target not in seen]
        if missing:
            raise ItemFailed("the model did not make: " + ", ".join(missing))
        return [self.write_text(target, value) for target, value in prepared]


# ---------------------------------------------------------------------------
# Brief reads and prompt


def _resolve_brief_reads(
    candidates: Sequence[str], run_dir: Path, skill_root: Optional[Path]
) -> List[Path]:
    resolved: List[Path] = []
    for raw in candidates:
        value = Path(raw)
        options: List[Path] = []
        if value.is_absolute():
            options = [value.resolve()]
        else:
            options.append((run_dir / value).resolve())
            if skill_root is not None:
                options.append((skill_root / value).resolve())
        kept = [p for p in options if _inside(p, run_dir) or _inside(p, skill_root)]
        if not kept:
            if _looks_like_escape(raw):
                raise PathRefused(f"read outside the brief: {raw}")
            continue
        for path in kept:
            if path not in resolved:
                resolved.append(path)
    return resolved


def _prompt_material(guard: ReadGuard, explicit_reads: Sequence[Path], *,
                     each: int = MAX_PROMPT_FILE_CHARS, total: int = MAX_PROMPT_TOTAL_CHARS) -> str:
    chunks: List[str] = []
    used = 0
    files: List[Path] = []
    for item in explicit_reads:
        guard.check(item)  # refused before any stat or open, even when the named path is absent
        if item.is_file():
            files.append(item)
        elif item.is_dir():
            try:
                files.extend(sorted(p for p in item.iterdir() if p.is_file() and p.suffix.lower() in TEXT_SUFFIXES))
            except OSError:
                continue
    for path in files:
        if used >= total:
            break
        try:
            text = guard.read_text(path)
        except PageWorkerError:
            raise
        # shortcut: prompt reads are capped per file and in total; raise when long copy needs full context
        if len(text) > each:
            text = text[:each] + "\n[cut]\n"
        remaining = total - used
        text = text[:remaining]
        used += len(text)
        label = path.name
        for root in (guard.run_dir, guard.skill_root):
            if _inside(path, root):
                label = path.relative_to(root).as_posix()
                break
        chunks.append(f"### {label}\n\n{text}")
    return "\n\n".join(chunks)


def _json_object(text: str, label: str) -> Dict[str, Any]:
    raw = text.strip()
    if raw.startswith("```"):
        lines = raw.splitlines()
        if lines and lines[0].startswith("```"):
            lines = lines[1:]
        if lines and lines[-1].strip() == "```":
            lines = lines[:-1]
        raw = "\n".join(lines).strip()
    try:
        value, _ = json.JSONDecoder().raw_decode(raw)  # a mark too many after the object is no part of it
    except (ValueError, TypeError):
        raise ItemFailed(f"The model did not answer with JSON for the {label}.") from None
    if not isinstance(value, dict):
        raise ItemFailed(f"The model's {label} answer is not a JSON object.")
    return value


def _json_answer(ask: Callable[[], str], label: str) -> Dict[str, Any]:
    """The model's JSON object; an answer that is none is asked for once more."""
    try:
        return _json_object(ask(), label)
    except ItemFailed:
        return _json_object(ask(), label)


# ---------------------------------------------------------------------------
# Work and review


def session_id_for(stage: str, item: str, kind: str, explicit: Optional[str] = None,
                   author_session: Optional[str] = None) -> str:
    if explicit is not None and explicit.strip():
        session = explicit.strip()
        if not ID_RE.match(session):
            raise ItemFailed("the given session id is not a plain id")
        if kind == "review" and author_session and session == author_session:
            raise ItemFailed("a review must run in a session different from the author's")
        return session
    base = f"pageworker-{stage}-{item}-{kind}-{uuid.uuid4().hex[:12]}"
    session = re.sub(r"[^A-Za-z0-9_.:-]+", "-", base)
    while kind == "review" and author_session and session == author_session:
        session = re.sub(r"[^A-Za-z0-9_.:-]+", "-", f"pageworker-{stage}-{item}-{kind}-{uuid.uuid4().hex[:12]}")
    return session


def _write_note(guard: WriteGuard, lines: Sequence[str]) -> None:
    try:
        guard.write_note("\n".join(lines).rstrip() + "\n")
    except OSError:
        pass


def _work(route: Route, brief: Dict[str, Any], material: str,
          max_tokens: int, timeout: float, outputs: Optional[Sequence[str]] = None) -> Tuple[Dict[str, Any], Optional[str]]:
    outputs = outputs or brief["outputs"]
    system = (
        "You are the page worker for Skill 71. Do exactly the one item in the brief. "
        "Return only one JSON object: {\"files\": {<relative output path>: <file text>}} with "
        "one entry for every expected output and nothing else. Put any working note in a "
        "\"note\" string beside \"files\"."
    )
    user = (
        f"Objective: {brief['objective'] or brief['path'].name}\n\n"
        f"## Brief\n\n{brief['text']}\n\n"
        f"## Files the brief names\n\n{material or '(none)'}\n\n"
        "## Expected outputs\n\n" + "\n".join(f"- {path}" for path in outputs) + "\n\n"
        "Return the JSON object now."
    )
    data = _json_answer(lambda: _complete(route, [{"role": "system", "content": system}, {"role": "user", "content": user}],
                                          max_tokens, timeout), "item")
    if "files" in data:
        files = data.get("files")
        extra_note = data.get("note") if isinstance(data.get("note"), str) else None
    else:
        files = data
        extra_note = None
    if isinstance(files, dict) and "note" in files and "note" not in brief["outputs"]:
        # Many models put the note the brief asks for among the files. Only this one key; every other unnamed file is refused.
        files = dict(files)
        misplaced = files.pop("note")
        extra_note = extra_note or (misplaced if isinstance(misplaced, str) else None)
    return files, extra_note


def _failures(desk: Path, skill_root: Path, run: Path, stage: str) -> List[str]:
    """What Skill 71's own checks refuse in the item as it stands on disk, in their words."""
    done = subprocess.run([sys.executable, str(desk), "check", str(skill_root), str(run), stage],
                          capture_output=True, text=True, timeout=300)
    if done.returncode == 0:
        return []
    said = [line for line in done.stdout.splitlines() if line.strip()]
    if done.returncode != 1 or not said:  # Python itself also ends with 1 when it breaks, and then no reason is printed
        raise ItemFailed("the checks of this item could not run: " + (done.stderr.strip().splitlines() or ["no reason given"])[-1][:300])
    return said


def _work_checked(route: Route, brief: Dict[str, Any], material: str, guard: WriteGuard, desk: Path, skill_root: Path,
                  stage: str, max_tokens: int, timeout: float) -> Tuple[List[Path], str]:
    """Make every output that is not there yet, then have the writer repair what the checks or a reviewer refused.
    Answers the outputs and the writer's own notes."""
    started, notes = time.monotonic(), []
    session = float(os.environ.get("SKILL71_WORKER_SECONDS") or SESSION_SECONDS)

    def on_disk() -> Dict[str, str]:
        found = {key: path.read_text(encoding="utf-8") for key, path in guard.outputs.items() if path.is_file()}
        return {key: text for key, text in found.items() if text.strip()}

    def shown(files: Mapping[str, str]) -> str:
        return "\n\n".join(f"### {key}\n\n{text}" for key, text in files.items())

    for key in guard.outputs:
        made = on_disk()
        if key in made:
            continue
        # The first file is written from the guides, the others from the files before them.
        files, note = _work(route, brief, shown(made) or material, max_tokens, timeout, [key])
        notes.append(note)
        guard.write_outputs({name: text for name, text in files.items() if name == key} or files, partial=True)
    _, returned, defects = brief["text"].partition(RETURNED)
    failures = [defects.split("\n\n")[0].strip()] if returned else _failures(desk, skill_root, guard.run_dir, stage)
    for _ in range(MAX_REPAIRS):
        if not failures or time.monotonic() - started > session - ASK_SECONDS:
            break
        asked = {**brief, "text": brief["text"] + "\n\n## What is wrong with the files now\n\n" + "\n".join(f"- {one}" for one in failures)
                 + "\n\nReturn every file that has to change, whole, and no other. Change only what these lines name, "
                 "and carry a changed sentence into every file that holds it."}
        files, note = _work(route, asked, shown(on_disk()), max_tokens, min(timeout, session - END_SECONDS - (time.monotonic() - started)))
        notes.append(note)
        guard.write_outputs(files, partial=True)
        failures = _failures(desk, skill_root, guard.run_dir, stage)
    if failures:
        raise ItemFailed("; ".join(failures))
    return list(guard.outputs.values()), "\n\n".join(filter(None, notes))


def _review(route: Route, brief: Dict[str, Any], material: str,
            max_tokens: int, timeout: float) -> Dict[str, Any]:
    """The reviewer's scores. Criteria the brief names and the answer leaves out are asked for once more, by name; what was scored stands."""
    started = time.monotonic()
    system = (
        "You are the independent reviewer for Skill 71. Score the one item in the brief "
        "against its rubric. Return only one JSON object: {\"criteria\": {\"<name>\": "
        "{\"score\": <0-10>, \"note\": \"<at least 40 characters of evidence>\"}}, "
        "\"verdict\": \"pass\"|\"fail\", \"defects\": \"<named defects on a fail>\"}."
    )
    named = NAMED_CRITERIA.search(brief["text"])
    # an engine from before these rules names one of them, or none
    wanted = [one.strip() for one in named[1].split(",")] if named else [SHORT_TEXTS] if SHORT_TEXTS in brief["text"] else []
    user = (
        f"Objective: {brief['objective'] or brief['path'].name}\n\n"
        f"## Brief\n\n{brief['text']}\n\n"
        f"## Files the brief names\n\n{material or '(none)'}\n\n"
        "Score what is on disk and return the JSON object now."
        + (f" One of its criteria is named {wanted[0]}." if len(wanted) == 1 else f" Its criteria are named {', '.join(wanted)}." if wanted else "")
    )
    messages = [{"role": "system", "content": system}, {"role": "user", "content": user}]

    def ask(said: Sequence[Dict[str, Any]]) -> Dict[str, Any]:
        return _json_answer(lambda: _complete(
            route, said, max_tokens, max(1.0, min(timeout, REVIEW_SECONDS - (time.monotonic() - started)))), "review")

    def answer() -> Dict[str, Any]:
        first = ask(messages)
        try:
            return _checked_scores(first)
        except PaperFault as why:  # its paper is asked for once more; every score and the verdict stay as they were given
            again = ask([*messages, {"role": "assistant", "content": json.dumps(first, ensure_ascii=False)}, {"role": "user", "content":
                         f"That answer is refused: {why.reason}. Your scores and your verdict stand. Return the same JSON object with only that put right."}])
            notes = again.get("criteria") if isinstance(again.get("criteria"), dict) else {}
            for name, one in first["criteria"].items():
                if _short(one.get("note")) and isinstance(notes.get(name), dict):
                    one["note"] = notes[name].get("note")
            return _checked_scores({**first, "defects": first.get("defects") or again.get("defects")})

    def left_out(scores: Mapping[str, Any]) -> List[str]:
        given = [re.sub(r"[\W_]+", "_", name.lower()) for name in scores["criteria"]]
        return [one for one in wanted if not any(one in name for name in given)]

    result = answer()
    missing = left_out(result)
    if missing:
        messages += [{"role": "assistant", "content": json.dumps(result, ensure_ascii=False)}, {"role": "user", "content":
                     f"These criteria have no score yet: {', '.join(missing)}. Score them now, by exactly these names, in the same JSON object. "
                     "What you scored before stands."}]
        more = answer()
        result["criteria"].update({name: one for name, one in more["criteria"].items() if name not in result["criteria"]})
        if "fail" in (result["verdict"], more["verdict"]):
            result["verdict"] = "fail"
            result["defects"] = "; ".join(dict.fromkeys(filter(None, (result.get("defects"), more.get("defects")))))
        still = left_out(result)
        if still:
            raise ItemFailed(f"the review did not score {', '.join(still)}, so nobody judged that part of the words")
    return result


class PaperFault(ItemFailed):
    """The marks are there, but not every reason a review has to give."""


def _short(note: Any) -> bool:
    return not isinstance(note, str) or len(note.strip()) < 40


def _checked_scores(scores: Mapping[str, Any]) -> Dict[str, Any]:
    criteria = scores.get("criteria")
    if not isinstance(criteria, dict) or not criteria:
        raise ItemFailed("the review has no criteria scores")
    clean: Dict[str, Dict[str, Any]] = {}
    paper: List[str] = []
    for name, entry in criteria.items():
        if not isinstance(name, str) or not name.strip() or not isinstance(entry, dict):
            raise ItemFailed("a review criterion must be a named score object")
        score = entry.get("score")
        note = entry.get("note")
        if not isinstance(score, (int, float)) or isinstance(score, bool) or not 0 <= float(score) <= 10:
            raise ItemFailed(f"review criterion {name!r} has no score from 0 to 10")
        if _short(note):
            paper.append(f"review criterion {name!r} has no evidence note of 40 characters or more")
            continue
        clean[name.strip()] = {"score": score, "note": note.strip()}
    verdict = scores.get("verdict")
    if verdict not in ("pass", "fail"):
        raise ItemFailed("the review verdict must be pass or fail")
    result: Dict[str, Any] = {"criteria": clean, "verdict": verdict}
    defects = scores.get("defects")
    if verdict == "fail":
        if isinstance(defects, list):
            defects = "; ".join(str(x).strip() for x in defects if str(x).strip())
        if not isinstance(defects, str) or not defects.strip():
            paper.append("a failed review must name its defects")
    if paper:
        raise PaperFault("; ".join(paper))
    if isinstance(defects, str) and defects.strip():
        result["defects"] = defects.strip()
    return result


def _model_independence(writer_route: Optional[Route], reviewer_route: Route) -> str:
    if writer_route is None:
        return "unknown"
    same = " ".join(writer_route.model.lower().split()) == " ".join(reviewer_route.model.lower().split())
    return "same_model" if same else "independent"


def runner_env(environ: Mapping[str, str], writer_route: Route,
               checker_route: Optional[Route] = None) -> Dict[str, str]:
    """``environ`` for starting Skill 71's runner, so its receipts tell the truth about the reviewer's model.

    The runner never passes the author's model to ``write_review.py``, so naming the reviewer's
    makes the receipt say ``independent_review: false``; that is why two models leave it unset.
    """
    env = dict(environ)
    env.pop("SKILL71_REVIEWER_MODEL", None)
    reviewer = checker_route or writer_route
    if _model_independence(writer_route, reviewer) != "independent":
        env["SKILL71_REVIEWER_MODEL"] = reviewer.model
    return env


def _model_stamp(writer_route: Optional[Route], checker_route: Optional[Route], route: Route,
                 session: str, author_session: Optional[str]) -> Dict[str, Any]:
    """The stamp Skill 71's write_review applies to model independence.

    With one model (no separate checker connection, or the same model on both)
    the review is not independent: model_independence is same_model and
    independent_review is false, so the Skill 71 stamp never claims a second
    model did the review.
    """
    author_model = writer_route.model if writer_route is not None else None
    reviewer_model = route.model
    state = _model_independence(writer_route, route)
    same_session = bool(author_session and session == author_session)
    return {
        "author_session": author_session or "unknown-author",
        "reviewer_session": session,
        "author_model": author_model or "UNKNOWN",
        "reviewer_model": reviewer_model,
        "model_independence": state,
        "independent_review": bool(state == "independent" and not same_session),
    }


def run_item(
    *,
    run_dir: Path,
    stage: str,
    item: str,
    kind: str,
    brief_path: Path,
    note_path: Path,
    writer_route: Optional[Route] = None,
    checker_route: Optional[Route] = None,
    skill_root: Optional[Path] = None,
    session_id: Optional[str] = None,
    author_session: Optional[str] = None,
    max_tokens: int = DEFAULT_MAX_TOKENS,
    timeout: float = DEFAULT_TIMEOUT,
    desk: Optional[Path] = None,
) -> Dict[str, Any]:
    """Do one Skill 71 item and return its observed result; raises PageWorkerError."""
    if kind not in KINDS:
        raise ItemFailed("kind must be work or review")
    run = Path(run_dir).resolve()
    brief_file = Path(brief_path)
    if not brief_file.is_absolute():
        brief_file = run / brief_file
    brief_file = brief_file.resolve()
    note = Path(note_path)
    if not note.is_absolute():
        note = run / note
    note = note.resolve()
    if writer_route is None and checker_route is None:
        raise ConnectionFailure("no model connection is configured for the page worker")
    if kind == "work" and writer_route is None:
        raise ConnectionFailure("no writer model connection is configured for the page worker")
    session = session_id_for(stage, item, kind, session_id, author_session)

    brief = load_brief(brief_file)
    candidates = list(brief["input_candidates"]) + list(brief["read_candidates"])
    if desk is not None:
        if skill_root is None:
            raise ItemFailed("the page worker was not told where Skill 71 is")
        own = (run / "writing" / f"{stage}.md").read_text(encoding="utf-8")
        brief["text"] += f"\n\n## This page\n\n{own}"
        # What is reviewed comes first, so a long guide can never push it out.
        candidates = ([stage] if kind == "review" else []) + _input_and_read_candidates(_sections(own).get("## Read", []), allow_all=True)
    explicit_reads = _resolve_brief_reads(candidates, run, skill_root)
    expected_outputs = list(brief["outputs"])
    write_guard = WriteGuard(run, skill_root, expected_outputs, note, kind=kind)
    read_guard = ReadGuard(
        run, skill_root, brief_file, note,
        scores_path=write_guard.scores_path,
        explicit_reads=explicit_reads,
        expected_outputs=[p for p in write_guard.outputs.values()],
    )
    read_guard.read_text(brief_file)
    material = (_prompt_material(read_guard, explicit_reads) if desk is None else
                _prompt_material(read_guard, explicit_reads, each=DESK_PROMPT_CHARS, total=DESK_PROMPT_CHARS))
    route = writer_route if kind == "work" else (checker_route or writer_route)
    if route is None:
        raise ConnectionFailure("no model connection is configured for the page worker")

    try:
        if kind == "work":
            if desk is not None:
                written, model_note = _work_checked(route, brief, material, write_guard, desk, skill_root, stage, max_tokens, timeout)
            else:
                files, model_note = _work(route, brief, material, max_tokens, timeout)
                written = write_guard.write_outputs(files)
            note_lines = [
                f"session: {session}",
                f"stage: {stage}",
                f"item: {item}",
                f"kind: work",
                f"model: {route.model}",
                "outputs: " + ", ".join(path.relative_to(run).as_posix() for path in written),
            ]
            if model_note:
                note_lines += ["", model_note.strip()]
            _write_note(write_guard, note_lines)
            return {
                "exit": EXIT_OK,
                "session_id": session,
                "outputs": [path.relative_to(run).as_posix() for path in written],
                "note": str(write_guard.note_path),
            }
        if (_model_independence(writer_route, route) != "independent"
                and not os.environ.get("SKILL71_REVIEWER_MODEL", "").strip()):
            raise ItemFailed("this review has no second model, and Skill 71's runner was started without "
                             "SKILL71_REVIEWER_MODEL, so its receipt would call the review independent")
        scores = _review(route, brief, material, max_tokens, timeout)
        low = [f"{name} scored {one['score']}: {one['note']}" for name, one in scores["criteria"].items() if one["score"] < LOWEST_SCORE]
        if desk is not None and low:  # the gate refuses it either way; as a fail it goes back to its writer with the reasons
            scores.update(verdict="fail", defects="; ".join(filter(None, [scores.get("defects"), *low])))
        if scores.get("defects"):  # the runner hands this text to write_review.py, which reads a JSON list
            scores["defects"] = json.dumps([scores["defects"]], ensure_ascii=False)
        stamp = _model_stamp(writer_route, checker_route, route, session, author_session)
        scores.update(stamp)
        target = write_guard.scores_path
        assert target is not None
        write_guard.write_text(target, json.dumps(scores, indent=2, sort_keys=True) + "\n")
        _write_note(write_guard, [
            f"session: {session}",
            f"stage: {stage}",
            f"item: {item}",
            f"kind: review",
            f"model: {route.model}",
            f"reviewer_session: {session}",
            f"model_independence: {stamp['model_independence']}",
            f"independent_review: {str(stamp['independent_review']).lower()}",
            "scores: " + target.relative_to(run).as_posix(),
        ])
        return {
            "exit": EXIT_OK,
            "session_id": session,
            "scores": str(target),
            "stamp": stamp,
            "note": str(write_guard.note_path),
        }
    except PageWorkerError as error:
        _write_note(write_guard, [
            f"session: {session}",
            f"stage: {stage}",
            f"item: {item}",
            f"kind: {kind}",
            f"failed: {error.reason}",
        ])
        raise


def _default_skill_root() -> Optional[Path]:
    for name in ("UFA_SKILL71_ROOT", "SKILL71_ROOT"):
        value = os.environ.get(name)
        if value:
            return Path(value)
    pack = os.environ.get("UFA_PACK_ROOT")
    if pack:
        candidate = Path(pack) / "71-blackceo-signature-page"
        if candidate.is_dir():
            return candidate
    return None


def _route_arg(cli_value: Optional[str], env_name: str, role: str) -> Optional[Route]:
    raw = cli_value or os.environ.get(env_name)
    if not raw:
        return None
    return load_route(Path(raw), role)


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(prog="engine.host.pageworker", description="Skill 71 page worker: one session for one item.")
    parser.add_argument("--run", "--run-dir", dest="run_dir", required=True)
    parser.add_argument("--stage", required=True)
    parser.add_argument("--item", required=True)
    parser.add_argument("--kind", choices=KINDS, default="work")
    parser.add_argument("--brief", required=True)
    parser.add_argument("--note", required=True)
    parser.add_argument("--writer-route", default=None)
    parser.add_argument("--checker-route", default=None)
    parser.add_argument("--skill-root", default=None)
    parser.add_argument("--session-id", default=None)
    parser.add_argument("--author-session", default=os.environ.get("UFA_PAGE_WORKER_AUTHOR_SESSION"))
    parser.add_argument("--desk", type=Path, default=None, help="the engine's desk.py: this page's own brief, and Skill 71's checks of it")
    parser.add_argument("--max-tokens", type=int, default=DEFAULT_MAX_TOKENS)
    parser.add_argument("--timeout", type=float, default=DEFAULT_TIMEOUT)
    args = parser.parse_args(argv)

    if args.max_tokens < 1:
        print("max_tokens must be a positive whole number", file=sys.stderr)
        return EXIT_CONNECTION
    try:
        session = session_id_for(args.stage, args.item, args.kind, args.session_id, args.author_session)
    except PageWorkerError as error:
        print(error.reason, file=sys.stderr)
        return error.code
    print(f"{SESSION_PREFIX} {session}", flush=True)
    try:
        writer = _route_arg(args.writer_route, "UFA_PAGE_WORKER_WRITER_ROUTE", "page_writer")
        checker = _route_arg(args.checker_route, "UFA_PAGE_WORKER_CHECKER_ROUTE", "page_checker")
        skill_root = Path(args.skill_root) if args.skill_root else _default_skill_root()
        result = run_item(
            run_dir=Path(args.run_dir),
            stage=args.stage,
            item=args.item,
            kind=args.kind,
            brief_path=Path(args.brief),
            note_path=Path(args.note),
            writer_route=writer,
            checker_route=checker,
            skill_root=skill_root,
            session_id=session,
            author_session=args.author_session,
            max_tokens=args.max_tokens,
            timeout=args.timeout,
            desk=args.desk,
        )
    except PageWorkerError as error:
        print(error.reason, file=sys.stderr)
        return error.code
    except Exception as error:  # real failure path, never print a secret value
        print(f"The page worker stopped: {type(error).__name__}", file=sys.stderr)
        return EXIT_ITEM_FAILED
    print(f"done: {args.stage} {args.item} {args.kind}", flush=True)
    return int(result["exit"])
