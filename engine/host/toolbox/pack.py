"""F103: the packed skills, checked before use, and the host that points the engine's adapters at them.

The pack is the archive F114 builds from the onboarding repository's manifest. Its root holds
`pack-manifest.json` (the version, the source commit and every file's size and SHA-256) and the
skill folders under their repository-relative paths. Before any skill is used, every file in the
manifest is checked: a changed, missing or unexpected file stops the run and names the file.

The host tells the engine's adapters where each skill sits inside the pack (`skill_folder`) and
gives them the run folder, files and child runner their own interfaces ask for. No skill folder,
program or port outside the pack is consulted.
"""
from __future__ import annotations

import hashlib
import importlib
import importlib.util
import json
import os
import re
import subprocess
import sys
from pathlib import Path, PurePosixPath
from typing import Any, Dict, Iterable, List, Mapping, Optional, Sequence

PACK_MANIFEST_NAME = "pack-manifest.json"
PACK_NAME = "ultimate-funnel-ai"
PACK_FORMAT = 1
ENGINE_ROOT = "86-ultimate-funnel-ai"
DEFAULT_PACK_ROOT = "/opt/ufa/pack"
HASH_RE = re.compile(r"^[0-9a-f]{64}$")
ID_RE = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$")
SECRET_NAME_RE = re.compile(r"(TOKEN|KEY|SECRET|PASSWORD|REFRESH)", re.IGNORECASE)
CHUNK = 1024 * 1024

# What each skill is called in the pack, its version file, and the entry points the toolbox
# finds and checks before use. Every path is relative to the skill folder and listed in the pack.
SKILLS: Dict[int, Dict[str, Any]] = {
    6: {
        "folder": "06-ghl-install-pages",
        "version_file": "skill-version.txt",
        "entry_points": (
            "tools/ghl_method.py",
            "tools/ghl_auth.py",
            "tools/ghl_publish_approval.py",
            "tools/playwright_recipes/skill6_playwright.py",
        ),
    },
    44: {
        "folder": "44-convert-and-flow-operator",
        "version_file": "skill-version.txt",
        "entry_points": ("tools/engine/caf",),
    },
    71: {
        "folder": "71-blackceo-signature-page",
        "version_file": "skill-version.txt",
        "entry_points": (
            "scripts/write_intake.py",
            "scripts/assemble_page.py",
            "scripts/build_version_b.py",
            "verify.sh",
        ),
    },
}


class PackError(Exception):
    """The pack cannot be used. `file` is the pack-relative file when one is named."""

    def __init__(self, message: str, *, file: Optional[str] = None):
        super().__init__(message)
        self.file = file


class ToolboxNotAvailable(Exception):
    """Something the host was asked for is not present (a missing setting or run file)."""


def _safe_rel(value: Any, what: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise PackError(f"{what} must be a non-empty pack-relative path")
    path = PurePosixPath(value)
    if path.is_absolute() or ".." in path.parts or "\\" in value or "\x00" in value:
        raise PackError(f"{what} must stay inside the pack: {value!r}")
    normalized = path.as_posix()
    if normalized in ("", "."):
        raise PackError(f"{what} is not a file path: {value!r}")
    return normalized


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        while True:
            block = handle.read(CHUNK)
            if not block:
                break
            digest.update(block)
    return digest.hexdigest()


class SkillPack:
    """An unpacked pinned pack: its manifest, its skills and their entry points."""

    def __init__(self, root: Any):
        self.root = Path(root)
        self._manifest: Optional[Dict[str, Any]] = None
        self._files: Dict[str, Dict[str, Any]] = {}
        self._report: Optional[Dict[str, Any]] = None

    # ---- the manifest and the full check ------------------------------------------------------------
    def _load_manifest(self) -> None:
        path = self.root / PACK_MANIFEST_NAME
        if path.is_symlink() or not path.is_file():
            raise PackError(f"the pack manifest {PACK_MANIFEST_NAME} is missing", file=PACK_MANIFEST_NAME)
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            raise PackError(f"the pack manifest could not be read: {exc}", file=PACK_MANIFEST_NAME) from None
        if not isinstance(raw, dict):
            raise PackError("the pack manifest is not an object", file=PACK_MANIFEST_NAME)
        if raw.get("pack") != PACK_NAME or raw.get("format") != PACK_FORMAT:
            raise PackError("the pack manifest is not an Ultimate Funnel AI format 1 manifest",
                            file=PACK_MANIFEST_NAME)
        version = raw.get("version")
        if not isinstance(version, str) or not version.strip():
            raise PackError("the pack manifest has no version", file=PACK_MANIFEST_NAME)
        rows = raw.get("files")
        if not isinstance(rows, list) or not rows:
            raise PackError("the pack manifest lists no files", file=PACK_MANIFEST_NAME)
        index: Dict[str, Dict[str, Any]] = {}
        for row in rows:
            if not isinstance(row, dict):
                raise PackError("a pack manifest row is not an object", file=PACK_MANIFEST_NAME)
            rel = _safe_rel(row.get("path"), "a pack file path")
            digest, size, mode = row.get("sha256"), row.get("size"), row.get("mode")
            if not isinstance(digest, str) or not HASH_RE.match(digest):
                raise PackError(f"the pack manifest digest for {rel} is not a SHA-256 hex digest", file=rel)
            if not isinstance(size, int) or isinstance(size, bool) or size < 0:
                raise PackError(f"the pack manifest size for {rel} is not a whole number", file=rel)
            if mode not in ("100644", "100755"):
                raise PackError(f"the pack manifest mode for {rel} is not a packed file mode", file=rel)
            if rel == PACK_MANIFEST_NAME:
                raise PackError(f"the pack manifest lists itself: {rel}", file=rel)
            if rel in index:
                raise PackError(f"the pack manifest lists {rel} twice", file=rel)
            index[rel] = {"sha256": digest, "size": size, "mode": mode}
        self._manifest, self._files = raw, index

    def _check_one(self, rel: str) -> None:
        """Verify one manifest-listed file against its recorded size and digest."""
        row = self._files.get(rel)
        if row is None:
            raise PackError(f"the file {rel} is not in the pack manifest", file=rel)
        path = self.root / rel
        if path.is_symlink():
            raise PackError(f"the pack file {rel} is a link, not a packed file", file=rel)
        if not path.is_file():
            raise PackError(f"the pack file {rel} is missing from the pack", file=rel)
        try:
            size = path.stat().st_size
            digest = _sha256_file(path)
        except OSError as exc:
            raise PackError(f"the pack file {rel} could not be read: {exc}", file=rel) from None
        if size != row["size"] or digest != row["sha256"]:
            raise PackError(f"the pack file {rel} changed: its size or digest no longer matches the pack manifest",
                            file=rel)

    def _scan_for_extra(self) -> None:
        listed = set(self._files)
        roots = [spec["folder"] for spec in SKILLS.values()] + [ENGINE_ROOT]
        for base in roots:
            folder = self.root / base
            if not folder.is_dir():
                continue
            for path in sorted(folder.rglob("*")):
                rel = path.relative_to(self.root).as_posix()
                if path.is_symlink():
                    raise PackError(f"the pack holds a link, not a packed file: {rel}", file=rel)
                if not path.is_file():
                    continue
                if rel in listed or "__pycache__" in path.parts or path.suffix == ".pyc" or path.name == ".DS_Store":
                    continue
                raise PackError(f"the pack holds a file not in its manifest: {rel}", file=rel)

    def verify(self, *, refresh: bool = True) -> Dict[str, Any]:
        """Check every file, every skill version and every entry point. Re-checks by default."""
        if self._report is not None and not refresh:
            return self._report
        self._load_manifest()
        for rel in sorted(self._files):
            self._check_one(rel)
        self._scan_for_extra()
        skills: Dict[int, Dict[str, Any]] = {}
        for number in sorted(SKILLS):
            skills[number] = self._skill_info(number)
        self._report = {
            "pack": self._manifest["pack"],
            "format": self._manifest["format"],
            "version": self._manifest["version"],
            "source_commit": self._manifest.get("source_commit"),
            "root": str(self.root),
            "files": len(self._files),
            "skills": skills,
        }
        return self._report

    # ---- skills and the files inside them -----------------------------------------------------------
    def _skill_info(self, skill: int) -> Dict[str, Any]:
        if skill not in SKILLS:
            raise PackError(f"there is no packed skill {skill!r}")
        spec = SKILLS[skill]
        folder = spec["folder"]
        prefix = folder + "/"
        if not any(rel.startswith(prefix) for rel in self._files):
            raise PackError(f"the pack holds no files for skill {skill} ({folder})", file=folder)
        version_rel = prefix + spec["version_file"]
        if version_rel not in self._files:
            raise PackError(f"the version file of skill {skill} is not in the pack: {version_rel}",
                            file=version_rel)
        try:
            version = (self.root / version_rel).read_text(encoding="utf-8").strip()
        except (OSError, UnicodeDecodeError) as exc:
            raise PackError(f"the version file of skill {skill} could not be read: {exc}",
                            file=version_rel) from None
        if not version:
            raise PackError(f"the version file of skill {skill} is empty: {version_rel}", file=version_rel)
        entries = [self._check_entry(folder, rel) for rel in spec["entry_points"]]
        return {
            "skill": skill,
            "folder": str((self.root / folder).resolve()),
            "relative_folder": folder,
            "version": version,
            "entry_points": entries,
        }

    def _check_entry(self, folder: str, rel: str) -> str:
        full_rel = f"{folder}/{rel}"
        if full_rel not in self._files:
            raise PackError(f"the entry point {full_rel} is not in the pack", file=full_rel)
        path = self.root / full_rel
        if path.is_symlink() or not path.is_file():
            raise PackError(f"the entry point {full_rel} is missing from the pack", file=full_rel)
        try:
            data = path.read_bytes()
        except OSError as exc:
            raise PackError(f"the entry point {full_rel} could not be read: {exc}", file=full_rel) from None
        if not data.strip():
            raise PackError(f"the entry point {full_rel} is empty", file=full_rel)
        if rel.endswith(".py"):
            try:
                compile(data, full_rel, "exec")
            except SyntaxError as exc:
                raise PackError(f"the entry point {full_rel} is not valid Python: {exc.msg}", file=full_rel) from None
        else:
            first = data.split(b"\n", 1)[0].decode("utf-8", "replace").strip()
            if not first.startswith("#!") or not any(word in first for word in ("sh", "bash")):
                raise PackError(f"the entry point {full_rel} is not a runnable shell script", file=full_rel)
        return full_rel

    def skill_folder(self, skill: int) -> str:
        if self._report is None:
            self.verify()
        info = self._report["skills"].get(skill) if self._report else None
        if info is None:
            raise PackError(f"there is no packed skill {skill!r}")
        return info["folder"]

    # ---- loading code from verified pack files ------------------------------------------------------
    def verified_bytes(self, rel: str) -> bytes:
        if self._manifest is None:
            self._load_manifest()
        rel = _safe_rel(rel, "a pack file path")
        self._check_one(rel)
        return (self.root / rel).read_bytes()

    def load_skill_module(self, skill: int, rel: str, *, extra_paths: Iterable[Any] = ()) -> Any:
        """Load one Python module from a skill folder after checking its digest, with its folder on
        `sys.path` while it loads so its own sibling imports resolve."""
        if self._manifest is None:
            self._load_manifest()
        if skill not in SKILLS:
            raise PackError(f"there is no packed skill {skill!r}")
        folder = SKILLS[skill]["folder"]
        full_rel = f"{folder}/{rel}"
        data = self.verified_bytes(full_rel)
        added: List[str] = []
        candidates = [self.root / folder / Path(rel).parent] + [Path(entry) for entry in extra_paths]
        for candidate in candidates:
            text = str(candidate.resolve())
            if text not in sys.path:
                sys.path.insert(0, text)
                added.append(text)
        digest = self._files[full_rel]["sha256"][:12]
        name = f"ufa_pack_skill{skill}_{Path(rel).stem}_{digest}"
        try:
            module = sys.modules.get(name)
            if module is not None:
                return module
            spec = importlib.util.spec_from_file_location(name, str(self.root / full_rel))
            if spec is None or spec.loader is None:
                raise PackError(f"the module {full_rel} could not be loaded", file=full_rel)
            module = importlib.util.module_from_spec(spec)
            sys.modules[name] = module
            spec.loader.exec_module(module)
            return module
        except PackError:
            raise
        except Exception as exc:  # noqa: BLE001 - a broken pack module stops the run
            sys.modules.pop(name, None)
            raise PackError(f"the module {full_rel} could not be loaded: {type(exc).__name__}: {exc}",
                            file=full_rel) from None
        finally:
            for entry in added:
                try:
                    sys.path.remove(entry)
                except ValueError:
                    pass

    def import_engine_module(self, module_name: str) -> Any:
        """Import one engine module from the pack's engine folder, isolated from any other copy."""
        if self._manifest is None:
            self._load_manifest()
        engine_root = str((self.root / ENGINE_ROOT).resolve())
        stashed = {name: mod for name, mod in list(sys.modules.items())
                   if name == "ufa" or name.startswith("ufa.")}
        for name in stashed:
            sys.modules.pop(name, None)
        added = engine_root not in sys.path
        if added:
            sys.path.insert(0, engine_root)
        try:
            return importlib.import_module(module_name)
        except Exception as exc:  # noqa: BLE001 - a broken engine module stops the run
            raise PackError(f"the engine module {module_name} could not be loaded from the pack: "
                            f"{type(exc).__name__}: {exc}") from None
        finally:
            if added:
                try:
                    sys.path.remove(engine_root)
                except ValueError:
                    pass
            for name in [key for key in sys.modules if key == "ufa" or key.startswith("ufa.")]:
                sys.modules.pop(name, None)
            sys.modules.update(stashed)


class ToolboxHost:
    """The host the engine's adapters use in the cloud: skill folders from the pack, run folders and
    files in the workspace, and one child process at a time through `run_child`."""

    name = "cloud"

    def __init__(self, pack: SkillPack, workspace: Any, *, settings: Optional[Mapping[str, str]] = None,
                 environ: Optional[Mapping[str, str]] = None):
        self.pack = pack
        self.workspace = Path(workspace)
        self.workspace.mkdir(parents=True, exist_ok=True)
        self._settings = {str(k): str(v) for k, v in dict(settings or {}).items() if v is not None}
        self._environ = {str(k): str(v) for k, v in dict(os.environ if environ is None else environ).items()}

    # ---- the engine's own exceptions ---------------------------------------------------------------
    def _engine_class(self, name: str) -> Optional[type]:
        """The engine's Refusal / NotAvailable class, shared with the adapters loaded from the same
        pack. When the pack has no such class (a stand-in pack), the toolbox's own is used."""
        module = sys.modules.get("ufa.core.contracts.interfaces")
        if module is None:
            engine_root = str((self.pack.root / ENGINE_ROOT).resolve())
            added = engine_root not in sys.path
            if added:
                sys.path.insert(0, engine_root)
            try:
                module = importlib.import_module("ufa.core.contracts.interfaces")
            except Exception:  # noqa: BLE001 - a pack without the engine contracts still refuses cleanly
                module = None
            finally:
                if added:
                    try:
                        sys.path.remove(engine_root)
                    except ValueError:
                        pass
        cls = getattr(module, name, None) if module is not None else None
        return cls if isinstance(cls, type) and issubclass(cls, Exception) else None

    def _unavailable(self, message: str) -> Exception:
        cls = self._engine_class("NotAvailable")
        return cls(message) if cls is not None else ToolboxNotAvailable(message)

    def _refusal(self, message: str) -> Exception:
        cls = self._engine_class("Refusal")
        return cls(message) if cls is not None else ToolboxNotAvailable(message)

    # ---- where each skill is -----------------------------------------------------------------------
    def skill_folder(self, skill: int) -> Optional[str]:
        try:
            return self.pack.skill_folder(int(skill))
        except PackError:
            return None

    # ---- run folders and files --------------------------------------------------------------------
    def _run_path(self, client_id: str, run_id: str) -> str:
        parts = []
        for value in (client_id, run_id):
            if not isinstance(value, str) or not ID_RE.match(value):
                raise self._refusal(f"{value!r} is not an id")
            parts.append(value.replace(":", "+"))
        return "runs/" + "/".join(parts)

    def run_folder(self, client_id: str, run_id: str) -> str:
        path = self.workspace / self._run_path(client_id, run_id)
        path.mkdir(parents=True, exist_ok=True)
        return str(path)

    def _inside(self, client_id: str, run_id: str, path: str) -> str:
        base = self._run_path(client_id, run_id)
        inner = path[len(base) + 1:] if path.startswith(base + "/") else path
        posix = PurePosixPath(inner)
        if posix.is_absolute() or ".." in posix.parts or inner.startswith(("~", "runs/")) or not posix.parts:
            raise self._unavailable(f"{path!r} is not a file of this run")
        return f"{base}/{posix.as_posix()}"

    def keep_file(self, client_id: str, run_id: str, path: str, content: bytes) -> str:
        kept = self._inside(client_id, run_id, path)
        target = self.workspace / kept
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(bytes(content))
        return kept

    def fetch_file(self, client_id: str, run_id: str, path: str) -> bytes:
        kept = self._inside(client_id, run_id, path)
        try:
            return (self.workspace / kept).read_bytes()
        except OSError:
            raise self._unavailable(f"{path!r} is not a file of this run") from None

    # ---- one child process ------------------------------------------------------------------------
    def _resolve(self, names: Sequence[str], *, required: bool) -> Dict[str, str]:
        values: Dict[str, str] = {}
        missing: List[str] = []
        for name in names:
            value = self._settings.get(name) or self._environ.get(name) or ""
            if value:
                values[name] = value
            elif required:
                missing.append(name)
        if missing:
            raise self._unavailable("these settings are missing: " + ", ".join(sorted(missing)))
        return values

    def run_child(self, argv: Sequence[str], *, settings: Sequence[str] = (),
                  optional_settings: Sequence[str] = (), environment: Optional[Mapping[str, str]] = None,
                  folder: Optional[str] = None, input_text: Optional[str] = None,
                  timeout_seconds: float = 600) -> Dict[str, Any]:
        given = self._resolve(settings, required=True)
        given.update(self._resolve(optional_settings, required=False))
        child_env: Dict[str, str] = {
            "PATH": self._environ.get("PATH", "/usr/bin:/bin"),
            "HOME": str(self.workspace / "home"),
            "PYTHONDONTWRITEBYTECODE": "1",
            "PYTHONUNBUFFERED": "1",
        }
        if self._environ.get("PYTHONPATH"):
            child_env["PYTHONPATH"] = self._environ["PYTHONPATH"]
        Path(child_env["HOME"]).mkdir(parents=True, exist_ok=True)
        child_env.update({str(k): str(v) for k, v in dict(environment or {}).items()})
        child_env.update(given)
        argv = [str(part) for part in argv]
        work = folder or str(self.workspace)
        try:
            done = subprocess.run(argv, cwd=work, env=child_env, input=input_text, capture_output=True,
                                  text=True, errors="replace", timeout=float(timeout_seconds))
            result = {"exit_code": int(done.returncode), "output": done.stdout or "",
                      "error_output": done.stderr or "", "timed_out": False}
        except subprocess.TimeoutExpired as exc:
            def _text(value: Any) -> str:
                if value is None:
                    return ""
                return value.decode("utf-8", "replace") if isinstance(value, bytes) else str(value)
            result = {"exit_code": -1, "output": _text(exc.stdout), "error_output": _text(exc.stderr),
                      "timed_out": True}
        except FileNotFoundError:
            result = {"exit_code": 127, "output": "", "error_output": "the program was not found", "timed_out": False}
        except OSError as exc:
            result = {"exit_code": 126, "output": "", "error_output": type(exc).__name__, "timed_out": False}
        secret_values = list(given.values()) + [
            value for name, value in child_env.items() if SECRET_NAME_RE.search(name) and len(value) >= 6]
        ordered = sorted({value for value in secret_values if value}, key=len, reverse=True)
        for key in ("output", "error_output"):
            text = result[key]
            for value in ordered:
                text = text.replace(value, "[hidden]")
            result[key] = text
        return result
