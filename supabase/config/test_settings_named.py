"""Every setting the code reads is named in environments.json and explained in docs/RELEASING.md.

The scan reads the source only. It fails closed: a read whose name it cannot work
out must be listed in READ_BY_VARIABLE, so a new one cannot slip past.
"""
from __future__ import annotations

import ast
import json
import os
import re
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
SKIP_FOLDERS = {"node_modules", "tests", "__pycache__"}

# Reads whose name is a variable: where, and the names it can hold. An empty
# list means the name comes from one job's own order, never from the app's settings.
READ_BY_VARIABLE = {
    "apps/web/next.config.mjs: whole": [],  # handed to supabase/config/environments.mjs, scanned below
    "supabase/config/environments.mjs: whole": ["UFA_ENVIRONMENT", "VERCEL_ENV"],
    "engine/host/store_conn/cloud.py: self.dsn_env": ["UFA_WORKER_DB_URL"],
    "engine/host/compose.py: HOME_ASK": ["UFA_FILES_HOME_ASK"],
    "engine/host/pageworker/worker.py: name": [],
    "engine/host/pageworker/worker.py: env_name": [
        "UFA_PAGE_WORKER_WRITER_ROUTE",
        "UFA_PAGE_WORKER_CHECKER_ROUTE",
    ],
    "engine/host/runner/runner.py: whole": [],
    "engine/host/runner/runner.py: name": [],
    "engine/host/toolbox/pack.py: whole": [],
    "engine/host/toolbox/pack.py: name": [],
}


def source_files(repo: Path):
    for top in ("apps", "engine", "supabase"):
        for folder, folders, names in os.walk(repo / top):
            folders[:] = [name for name in folders if name not in SKIP_FOLDERS and not name.startswith(".")]
            for name in names:
                if not name.startswith("test_"):
                    yield Path(folder) / name


def javascript_reads(text: str, constants: dict[str, set[str]]):
    """The names one file reads from process.env, then the reads it cannot name."""
    names, unknown, rest = set(), set(), text

    def take(pattern: str, use) -> None:
        nonlocal rest
        rest = re.sub(pattern, lambda match: use(match) or " ", rest)

    def by_constant(match) -> None:
        found = constants.get(match[1])
        names.update(found) if found else unknown.add(match[1])

    def by_braces(match) -> None:
        for part in match[1].split(","):
            if part.strip():
                names.add(re.split(r"[:=]", part)[0].strip())

    take(r"process\.env(?:\?\.|\.)([A-Za-z_]\w*)", lambda match: names.add(match[1]))
    take(r"process\.env(?:\?\.)?\[\s*['\"`](\w+)['\"`]\s*\]", lambda match: names.add(match[1]))
    take(r"process\.env(?:\?\.)?\[\s*([A-Za-z_$][\w$.]*)\s*\]", by_constant)
    take(r"\{([^{}]*)\}\s*=\s*process\.env\b", by_braces)
    if re.search(r"process\.env\b|process\[|\benv\b[^;\n]*from ['\"](?:node:)?process['\"]", rest):
        unknown.add("whole")
    return names, unknown


def python_reads(text: str):
    """The names one file reads from os.environ, then the reads it cannot name."""
    tree = ast.parse(text)
    names, unknown, understood = set(), set(), set()
    constants = {
        target.id: node.value.value
        for node in tree.body
        if isinstance(node, ast.Assign) and isinstance(node.value, ast.Constant) and isinstance(node.value.value, str)
        for target in node.targets
        if isinstance(target, ast.Name)
    }

    def is_environment(node) -> bool:
        return (isinstance(node, ast.Attribute) and node.attr in ("environ", "_environ")) or (
            isinstance(node, ast.Name) and node.id == "environ"
        )

    def add(key, loops) -> None:
        if isinstance(key, ast.Constant):
            names.add(key.value)
        elif isinstance(key, ast.Name) and key.id in loops:
            names.update(loops[key.id])
        elif isinstance(key, ast.Name) and key.id in constants:
            names.add(constants[key.id])
        else:
            unknown.add(ast.unparse(key))

    def walk(node, loops) -> None:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            if any(argument.arg == "start_response" for argument in node.args.args):
                return  # a web request's own "environ", not the settings
            loops = {}
        if isinstance(node, ast.For) and isinstance(node.target, ast.Name):
            loops = {name: held for name, held in loops.items() if name != node.target.id}
            if isinstance(node.iter, (ast.Tuple, ast.List)) and all(isinstance(e, ast.Constant) for e in node.iter.elts):
                loops[node.target.id] = [e.value for e in node.iter.elts]
        if isinstance(node, ast.Subscript) and is_environment(node.value):
            understood.add(node.value)
            add(node.slice, loops)
        elif isinstance(node, ast.Compare) and isinstance(node.ops[0], (ast.In, ast.NotIn)) and is_environment(node.comparators[0]):
            understood.add(node.comparators[0])
            add(node.left, loops)
        elif isinstance(node, ast.Call):
            called = node.func
            if isinstance(called, ast.Attribute) and called.attr in ("get", "pop", "setdefault") and is_environment(called.value):
                understood.add(called.value)
                add(node.args[0], loops)
            elif (called.attr if isinstance(called, ast.Attribute) else getattr(called, "id", "")) == "getenv":
                add(node.args[0], loops)
        if isinstance(node, ast.Attribute) and node.attr == "environ" and node not in understood:
            unknown.add("whole")
        if isinstance(node, ast.ImportFrom) and node.module == "os" and any(a.name == "environ" and a.asname for a in node.names):
            unknown.add("whole")
        for child in ast.iter_child_nodes(node):
            walk(child, loops)

    walk(tree, {})
    return names, unknown


def settings_read(repo: Path):
    """{setting: files that read it}, and every read whose name is not known."""
    files = list(source_files(repo))
    scripts = {p: p.read_text(encoding="utf-8") for p in files if p.suffix in (".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs")}
    constants: dict[str, set[str]] = {}
    for text in scripts.values():
        for name, value in re.findall(r"\bconst\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=\s*['\"]([A-Z][A-Z0-9_]*)['\"]", text):
            constants.setdefault(name, set()).add(value)
    read: dict[str, set[str]] = {}
    unknown = set()
    for path in files:
        if path in scripts:
            names, odd = javascript_reads(scripts[path], constants)
        elif path.suffix == ".py":
            names, odd = python_reads(path.read_text(encoding="utf-8"))
        else:
            continue
        where = path.relative_to(repo).as_posix()
        for name in names:
            read.setdefault(name, set()).add(where)
        unknown.update(f"{where}: {what}" for what in odd)
    return read, unknown


def listed_names() -> tuple[set[str], set[str]]:
    config = json.loads((REPO / "supabase" / "config" / "environments.json").read_text(encoding="utf-8"))
    places = config["environments"]
    return set(places["test"]["names"]) | set(places["live"]["names"]), set(config["names_nobody_types"])


def test_every_setting_the_code_reads_is_named():
    typed, not_typed = listed_names()
    read, unknown = settings_read(REPO)
    assert {"APP_ADDRESS", "BLACKCEO_SUPPORT_ACCOUNTS", "UFA_WORKER_DB_URL"} <= set(read), "the scan sees the code"
    missing = {name: sorted(where) for name, where in read.items() if name not in typed | not_typed}
    assert not missing, f"add to supabase/config/environments.json and docs/RELEASING.md: {missing}"
    new = sorted(unknown - set(READ_BY_VARIABLE))
    assert not new, f"read by a variable name; list the names in READ_BY_VARIABLE: {new}"
    held = {name for names in READ_BY_VARIABLE.values() for name in names}
    assert held <= typed | not_typed, sorted(held - typed - not_typed)


def test_a_setting_typed_by_a_person_is_the_same_in_preview_and_live_and_is_explained():
    typed, not_typed = listed_names()
    assert not typed & not_typed
    places = json.loads((REPO / "supabase" / "config" / "environments.json").read_text(encoding="utf-8"))["environments"]
    assert set(places["test"]["preview_names"]) == set(places["live"]["names"]) - {"LIVE_SUPABASE_DB_URL"}
    guide = (REPO / "docs" / "RELEASING.md").read_text(encoding="utf-8")
    missing = sorted(name for name in typed if f"| `{name}` |" not in guide)
    assert not missing, f"no row in the settings table of docs/RELEASING.md: {missing}"


def test_the_scan_catches_every_way_of_reading_a_setting(tmp_path):
    (tmp_path / "apps").mkdir()
    (tmp_path / "engine").mkdir()
    (tmp_path / "apps" / "a.ts").write_text(
        "const KEY: string = 'JS_CONSTANT';\n"
        "process.env.JS_DOT; process.env['JS_QUOTED']; process.env[KEY]; process.env?.JS_MAYBE;\n"
        "const { JS_BRACES, JS_RENAMED: other } = process.env;\n"
        "process.env[anything];\n",
        encoding="utf-8",
    )
    (tmp_path / "apps" / "b.ts").write_text("const settings = process.env;\n", encoding="utf-8")
    (tmp_path / "engine" / "a.py").write_text(
        "import os\nKEY = 'PY_CONSTANT'\n"
        "os.environ['PY_INDEX']; os.environ.get('PY_GET'); os.getenv('PY_GETENV'); os.environ[KEY]\n"
        "'PY_IN' in os.environ\n"
        "for name in ('PY_LOOP_A', 'PY_LOOP_B'):\n    os.environ.get(name)\n"
        "def read(anything):\n    return os.environ.get(anything)\n",
        encoding="utf-8",
    )
    (tmp_path / "engine" / "b.py").write_text("import os\nsettings = dict(os.environ)\n", encoding="utf-8")
    read, unknown = settings_read(tmp_path)
    assert set(read) == {
        "JS_CONSTANT", "JS_DOT", "JS_QUOTED", "JS_MAYBE", "JS_BRACES", "JS_RENAMED",
        "PY_CONSTANT", "PY_INDEX", "PY_GET", "PY_GETENV", "PY_IN", "PY_LOOP_A", "PY_LOOP_B",
    }
    assert unknown == {"apps/a.ts: anything", "apps/b.ts: whole", "engine/a.py: anything", "engine/b.py: whole"}
