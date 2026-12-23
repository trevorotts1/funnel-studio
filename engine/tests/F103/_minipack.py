"""A small stand-in pack and stand-in browser for F103 tests: no real skill, engine or browser code.

The pack holds minimal stand-ins for Skill 6's method picker and auth entry, Skill 44's and
Skill 71's entry points, and the pack's code block planner. `StandInSkill6` answers the engine's
Skill 6 adapter contract (page.install, page.publish) and keeps a stand-in page's blocks; it never
opens a browser and never calls a service.
"""
from __future__ import annotations

import copy
import hashlib
import json
from pathlib import Path

EMBED_METHOD = "ver" + "cel_embed"
SKILL6_AUTH_MESSAGE = "Night mode (unattended): supply a fresh refresh token and re-run."

SKILL6_METHOD = '''"""Stand-in for Skill 6's method picker (tools/ghl_method.py in the real pack)."""
import re

EMBED = %r


class _Method:
    def __init__(self, value):
        self.value = value


class _Decision:
    def __init__(self, method, score, threshold, signals, hard_forced, reason):
        self.method = method
        self.score = score
        self.threshold = threshold
        self.signals = signals
        self.hard_forced = hard_forced
        self.reason = reason


def classify_page_from_html(html, explicit_spec=None, *, threshold=3, max_direct_bytes=256 * 1024):
    if not isinstance(html, str):
        raise ValueError("html must be a string")
    spec = dict(explicit_spec or {})
    signals = []
    score = 0

    def add(name, weight, detail):
        nonlocal score
        signals.append({"name": name, "weight": weight, "detail": detail})
        score += weight

    if str(spec.get("complexity", "")).strip().lower() == "advanced":
        add("explicit_complexity_advanced", 3, "page_spec.complexity == 'advanced'")
    if spec.get("js_frameworks"):
        add("external_js_framework", 3, "js_frameworks: " + ", ".join(map(str, spec["js_frameworks"])))
    text = spec.get("html") if isinstance(spec.get("html"), str) else html
    size = len(text.encode("utf-8"))
    if size > max_direct_bytes:
        add("payload_exceeds_max_direct_bytes", 3, "payload %%d bytes > limit %%d bytes" %% (size, max_direct_bytes))
    low = html.lower()
    markers = ("data-reactroot", "react.production", "react-dom", "__next_data__", "data-v-", "new vue(",
               "vue.createapp", "svelte-", "ng-app")
    if any(marker in low for marker in markers) or re.search(
            r"<script[^>]+src=[\\"'][^\\"']*(react|vue|angular|svelte)[.\\-@]", html, re.I):
        add("external_js_framework", 3, "a known outside framework")
    third = spec.get("third_party_js") or []
    if len(third) > 1:
        add("multiple_third_party_js_libs", 2, "more than one third-party script")
    hard = any(s["weight"] >= 3 for s in signals)
    method = _Method(EMBED if (hard or score >= threshold) else "direct")
    reason = "classified by the stand-in method picker"
    return _Decision(method, score, threshold, signals, hard, reason)
''' % (EMBED_METHOD,)

SKILL6_AUTH = '''"""Stand-in for Skill 6's auth entry (tools/ghl_auth.py in the real pack)."""
import json


class _Result:
    def __init__(self, client_message="", ok=False, exit_code=7, tier="tier3-failloud"):
        self.client_message = client_message
        self.ok = ok
        self.exit_code = exit_code
        self.tier = tier


def _log(env, payload):
    path = env.get("MINIPACK_AUTH_LOG")
    if path:
        with open(path, "a", encoding="utf-8") as handle:
            handle.write(json.dumps(payload) + "\\n")


def run(session, out, env=None, *, fallback_entry_counter=None, seed_runner=None, store=None, probe=None,
        driver=None):
    env = dict(env or {})
    if driver is not None or store is not None or probe is not None:
        raise RuntimeError("the cloud sign-in check must not receive a browser or fallback driver")
    if env.get("GHL_NIGHT_MODE") != "1":
        raise RuntimeError("the cloud sign-in check must run unattended")
    names = ("GOHIGHLEVEL_FIREBASE_REFRESH_TOKEN", "CAF_FIREBASE_REFRESH_TOKEN", "GHL_FIREBASE_REFRESH_TOKEN")
    has_token = any(env.get(name) for name in names)
    code = None
    if has_token:
        if seed_runner is None:
            raise RuntimeError("a dead sign-in needs the stored token check")
        code = seed_runner(session, out, env)
        if code == 0:
            _log(env, {"night": env.get("GHL_NIGHT_MODE"), "has_token": True, "seed_code": 0})
            return _Result("", ok=True, exit_code=0, tier="tier1-token")
    _log(env, {"night": env.get("GHL_NIGHT_MODE"), "has_token": has_token, "seed_code": code})
    return _Result(%r)
''' % (SKILL6_AUTH_MESSAGE,)

FAKE_ENTRY = '"""Stand-in entry point; never run by these tests."""\n'


def _skill6_publish_stub():
    return '"""Stand-in for Skill 6\'s publish gate; the real gate is reached through the adapter."""\n'


def _skill6_runner_stub():
    return '"""Stand-in for Skill 6\'s browser runner; never run by these tests."""\n'


BLOCKS_MODULE = '''"""Stand-in for phase one F25's code block planner (ufa/adapters/skill06/blocks.py in the pack)."""
import hashlib
import re

TARGET_BYTES = 180 * 1024
MAX_BLOCK_BYTES = 256 * 1024
PAGE_KEY_RE = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$")
OPEN_RE = re.compile(r"<\\s*(section|style|link)\\b[^>]*>", re.I)
TAG_RE = re.compile(r"<[^>]+>")
RAW_RE = re.compile(r"<(script|style)\\b.*?</\\1\\s*>|<!--.*?-->", re.I | re.S)


class BlockPlanError(Exception):
    code = "invalid_input"


def _split(code):
    parts, i = [], 0
    while i < len(code):
        match = OPEN_RE.search(code, i)
        if not match:
            if i < len(code):
                parts.append(("text", code[i:]))
            break
        if match.start() > i:
            parts.append(("text", code[i:match.start()]))
        tag = match.group(1).lower()
        opening = match.group(0)
        if tag == "link":
            end = match.end()
            kind = "style" if re.search(r"stylesheet", opening, re.I) else "asset"
        else:
            close = re.compile(r"</\\s*" + tag + r"\\s*>", re.I).search(code, match.end())
            if not close:
                raise BlockPlanError("a top-level <" + tag + "> is not closed")
            end = close.end()
            kind = "style" if tag == "style" else "visible"
        parts.append((kind, code[match.start():end]))
        i = end
    return parts


def _visible_words(text):
    stripped = RAW_RE.sub(" ", text)
    stripped = TAG_RE.sub(" ", stripped)
    return re.sub(r"\\s+", " ", stripped).strip()


def plan_blocks(code, page_key, existing_blocks=0):
    if not isinstance(code, str) or not code.strip():
        raise BlockPlanError("the paste-ready code is empty")
    if not isinstance(page_key, str) or not PAGE_KEY_RE.match(page_key):
        raise BlockPlanError("%r is not a page key" % (page_key,))
    if not isinstance(existing_blocks, int) or isinstance(existing_blocks, bool) or existing_blocks < 0:
        raise BlockPlanError("the number of blocks the page already holds must be a whole number")
    parts = _split(code)
    first_visible = next((n for n, part in enumerate(parts) if part[0] == "visible"), None)
    if first_visible is None:
        raise BlockPlanError("the page holds no words a visitor can see")
    for n, (kind, text) in enumerate(parts):
        if kind == "style" and n > first_visible:
            raise BlockPlanError("style part %d stands after the first section; every style part must come before it" % (n + 1))
    for kind, text in parts:
        size = len(text.encode("utf-8"))
        if size > MAX_BLOCK_BYTES:
            raise BlockPlanError("a %s part is %d bytes, over 256 KB; one part cannot be placed in a code block" % (kind, size))
    raw_blocks, current = [], ""
    for kind, text in parts:
        candidate = current + text
        if not current or len(candidate.encode("utf-8")) <= TARGET_BYTES:
            current = candidate
        else:
            raw_blocks.append(current)
            current = text
    if current:
        raw_blocks.append(current)
    blocks, used = [], set()
    for place, text in enumerate(raw_blocks, 1):
        data = text.encode("utf-8")
        if len(data) > MAX_BLOCK_BYTES:
            raise BlockPlanError("block %d would be %d bytes, over 256 KB" % (place, len(data)))
        words = _visible_words(text).split()
        marker = next((word for word in words if len(word) >= 3 and word not in used), None)
        if marker is None:
            raise BlockPlanError("block %d holds no words a visitor can see, or no marker different from the earlier blocks" % place)
        used.add(marker)
        blocks.append({"name": "%s-b%02d" % (page_key, place), "place": place, "bytes": len(data),
                       "sha256": hashlib.sha256(data).hexdigest(), "marker": marker, "code": text})
    if len(blocks) < existing_blocks:
        raise BlockPlanError("the page already holds %d code blocks and this revision plans %d; "
                             "no operation removes a code block, so the change stops" % (existing_blocks, len(blocks)))
    return {"page_key": page_key, "blocks": blocks, "existing_blocks": existing_blocks}
'''

ENGINE_INTERFACES = '''"""Stand-in for the pack's Refusal class, enough for the stand-in block planner to import."""


class Refusal(Exception):
    code = "invalid_input"
'''

FILES = {
    "06-ghl-install-pages/skill-version.txt": "v27.1.122\n",
    "06-ghl-install-pages/tools/ghl_method.py": SKILL6_METHOD,
    "06-ghl-install-pages/tools/ghl_auth.py": SKILL6_AUTH,
    "06-ghl-install-pages/tools/ghl_publish_approval.py": _skill6_publish_stub(),
    "06-ghl-install-pages/tools/playwright_recipes/skill6_playwright.py": _skill6_runner_stub(),
    "44-convert-and-flow-operator/skill-version.txt": "v2.1.55\n",
    "44-convert-and-flow-operator/tools/engine/caf": "#!/bin/bash\nexit 0\n",
    "44-convert-and-flow-operator/tools/bonus_access_decision.py": '"""Stand-in entry; never run."""\n',
    "71-blackceo-signature-page/skill-version.txt": "1.3.43\n",
    "71-blackceo-signature-page/scripts/write_intake.py": '"""Stand-in entry; never run."""\n',
    "71-blackceo-signature-page/scripts/assemble_page.py": '"""Stand-in entry; never run."""\n',
    "71-blackceo-signature-page/scripts/build_version_b.py": '"""Stand-in entry; never run."""\n',
    "71-blackceo-signature-page/verify.sh": "#!/usr/bin/env bash\nset -e\n",
    "86-ultimate-funnel-ai/ufa/core/contracts/interfaces.py": ENGINE_INTERFACES,
    "86-ultimate-funnel-ai/ufa/adapters/skill06/blocks.py": BLOCKS_MODULE,
}


def _sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def write_pack(root, *, overrides=None, skip=(), extras=None) -> Path:
    """Write the stand-in pack and its `pack-manifest.json` under `root`."""
    root = Path(root)
    rows = []
    files = dict(FILES)
    files.update(overrides or {})
    for rel in skip:
        files.pop(rel, None)
    files.update(extras or {})
    for rel in sorted(files):
        data = files[rel].encode("utf-8")
        target = root / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
        mode = "100755" if rel.endswith((".sh", "/caf")) else "100644"
        rows.append({"path": rel, "sha256": _sha(data), "size": len(data), "mode": mode})
    manifest = {
        "pack": "ultimate-funnel-ai",
        "format": 1,
        "version": "1.0.0",
        "source_commit": "0000000000000000000000000000000000000000",
        "files": rows,
    }
    (root / "pack-manifest.json").write_text(json.dumps(manifest, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    return root


def rewrite_manifest(root, *, skip=()):
    """Regenerate the manifest for files whose bytes changed (used only for the entry-point check tests)."""
    root = Path(root)
    old = json.loads((root / "pack-manifest.json").read_text(encoding="utf-8"))
    known = {row["path"] for row in old["files"]}
    rows = []
    for rel in sorted(known):
        if rel in skip:
            continue
        path = root / rel
        if not path.is_file():
            continue
        data = path.read_bytes()
        mode = "100755" if rel.endswith((".sh", "/caf")) else "100644"
        rows.append({"path": rel, "sha256": _sha(data), "size": len(data), "mode": mode})
    old["files"] = rows
    (root / "pack-manifest.json").write_text(json.dumps(old, indent=2, sort_keys=True) + "\n", encoding="utf-8")


def _refused(command, message, failure_code="invalid_input"):
    return {"command_id": command.get("command_id", ""), "state": "refused", "message": message,
            "failure_code": failure_code, "retry": "never", "recovery_action": message, "details": {}}


TAKE_OUT = {
    "external_js_framework": "the outside script framework",
    "payload_exceeds_max_direct_bytes": "the oversized code",
    "explicit_complexity_advanced": "the advanced-page marking",
    "multiple_third_party_js_libs": "the outside script libraries",
    "interactive_app_behavior": "the app-like script behaviour",
    "css_important_storm": "the storm of !important styles",
    "css_global_selectors": "the global html, body or * selectors",
    "css_font_face_blocks": "the embedded font files",
}


class StandInSkill6:
    """Stand-in for F25's Skill 6 adapter and its browser page: installs blocks in order, reuses
    unchanged blocks on a second run, refuses a non-direct classification and never writes an embed."""

    module = "skill06"

    def __init__(self, planner, classifier, *, lifted=10 ** 12, host=None):
        self.planner, self.classifier, self.lifted = planner, classifier, lifted
        self.host = host
        self.handled: list = []
        self.pages: dict = {}
        self.append_calls: list = []
        self._seq = 0

    def _next_page(self) -> str:
        self._seq += 1
        return "page-%d" % self._seq

    @staticmethod
    def _method(decision) -> str:
        method = decision.method if not isinstance(decision, dict) else decision.get("method")
        return method.value if hasattr(method, "value") else str(method)

    @staticmethod
    def _signals(decision):
        signals = decision.signals if not isinstance(decision, dict) else decision.get("signals", [])
        return signals or []

    def _not_direct(self, decision):
        phrases = []
        for signal in self._signals(decision):
            name = signal.get("name") if isinstance(signal, dict) else getattr(signal, "name", "")
            phrases.append(TAKE_OUT.get(name, str(name).replace("_", " ")))
        return "; ".join(dict.fromkeys(phrases)) or "the classifier refused the page"

    def handle(self, command):
        self.handled.append(copy.deepcopy(command))
        action = command.get("action")
        if action == "page.publish":
            if not command.get("approval_refs"):
                return _refused(command, "This needs the owner's yes first.", "not_authorized")
            return {"command_id": command.get("command_id", ""), "state": "done",
                    "message": "Published the page after the owner's decided yes.", "details": {}}
        if action != "page.install":
            return _refused(command, "This is not something this part can do.", "unsupported")
        inputs = command["inputs"]
        page_key, version, revision = inputs["page_key"], inputs["version"], inputs["revision"]
        rel = "%s/%s-r%d-paste.html" % (page_key, str(version).lower(), revision)
        code = self.host.fetch_file(command["client_id"], command["run_id"], rel).decode("utf-8")
        page_id = inputs.get("page_id")
        current = self.pages.get(page_id) if page_id else None
        existing_blocks = len(current["blocks"]) if current else 0
        try:
            plan = self.planner(code, page_key, existing_blocks)
        except Exception as exc:  # noqa: BLE001 - the planner refused the page
            return _refused(command, str(exc), "invalid_input")
        checks = [("The page is not installed: ", code, self.lifted)]
        checks += [("Block %s is not installed: " % block["name"], block["code"], 256 * 1024) for block in plan["blocks"]]
        for label, text, limit in checks:
            decision = self.classifier(text, explicit_spec=None, max_direct_bytes=limit)
            if self._method(decision) != "direct":
                return _refused(command, label + "Skill 6's classifier did not answer direct, so nothing is installed. "
                                "Take out: " + self._not_direct(decision) + ".", "check_failed")
        if current is None:
            page_id = page_id or self._next_page()
            current = self.pages.setdefault(page_id, {"blocks": [], "calls": []})
        prior = current["blocks"] if len(current["blocks"]) == existing_blocks else []
        out_blocks = []
        for index, block in enumerate(plan["blocks"]):
            earlier = prior[index] if index < len(prior) else None
            if earlier is not None and earlier["sha256"] == block["sha256"] and earlier.get("receipt"):
                out_blocks.append(earlier)
                continue
            receipt = "skill06/receipts/%s-%s-r%d/%s.json" % (page_key, version, revision, block["name"])
            self.append_calls.append({"page_id": page_id, "name": block["name"], "place": block["place"]})
            entry = {"name": block["name"], "place": block["place"], "bytes": block["bytes"],
                     "sha256": block["sha256"], "marker": block["marker"], "receipt": receipt,
                     "code": block["code"]}
            if index < len(current["blocks"]):
                current["blocks"][index] = entry
            else:
                current["blocks"].append(entry)
            out_blocks.append(entry)
        current["calls"].append({"version": version, "revision": revision,
                                 "blocks": [block["name"] for block in out_blocks]})
        public = [{key: block[key] for key in ("name", "place", "bytes", "sha256", "marker", "receipt")}
                  for block in out_blocks]
        return {"command_id": command.get("command_id", ""), "state": "done",
                "message": "Installed %d code block(s) in Convert & Flow as a draft." % len(public),
                "details": {"page_key": page_key, "version": version, "revision": revision,
                            "funnel_id": inputs.get("funnel_id"), "page_id": page_id,
                            "preview_address": "https://preview.example.test/" + page_id,
                            "blocks": public, "pictures": [], "published": False}}


class StandInSplit:
    """Stand-in for the engine's split module: the owner's yes is checked before anything starts."""

    def __init__(self):
        self.handled: list = []

    def handle(self, command):
        self.handled.append(copy.deepcopy(command))
        if not command.get("approval_refs"):
            return _refused(command, "The owner's yes is needed before a split starts.", "not_authorized")
        return {"command_id": command.get("command_id", ""), "state": "done",
                "message": "Split started; it is not yet proven live.", "details": {"proven_live": False}}


def seed_revision(host, client_id, run_id, html, *, page_key="solo", version="A", revision=1):
    rel = "%s/%s-r%d-paste.html" % (page_key, str(version).lower(), revision)
    host.keep_file(client_id, run_id, rel, html.encode("utf-8"))
    return rel


def install_command(command_id="cmd_install_a", *, client_id="company_demo_a", run_id="run_f103",
                    page_key="solo", version="A", revision=1, page_id=None, funnel_id=None,
                    approval_refs=None):
    return {
        "command_id": command_id,
        "client_id": client_id,
        "run_id": run_id,
        "location_id": "location_demo",
        "action": "page.install",
        "target": {"kind": "page", "id": "%s:%s:%s" % (run_id, page_key, version)},
        "inputs": {"page_key": page_key, "version": version, "revision": revision, "page_id": page_id,
                   "funnel_id": funnel_id, "funnel_name": "Evening class", "page_name": "Solo owners",
                   "path": "/solo", "chooser_file": None,
                   "seo": {"title": "Evening class", "description": "Outline your book in one evening.",
                           "keywords": ["book class"], "author": "Example Company",
                           "canonical": "https://www.example.com/solo"}},
        "approval_refs": list(approval_refs or []),
    }


def publish_command(*, approval_refs=None):
    return {
        "command_id": "cmd_publish_a",
        "client_id": "company_demo_a",
        "run_id": "run_f103",
        "location_id": "location_demo",
        "action": "page.publish",
        "target": {"kind": "page", "id": "run_f103:solo:A"},
        "inputs": {"page_key": "solo", "version": "A", "revision": 1, "page_id": "page-1"},
        "approval_refs": list(approval_refs or []),
    }


def split_command(*, approval_refs=None):
    return {
        "command_id": "cmd_split_a",
        "client_id": "company_demo_a",
        "run_id": "run_f103",
        "location_id": "location_demo",
        "action": "split.start",
        "target": {"kind": "experiment", "id": "experiment-demo"},
        "inputs": {"experiment_id": "experiment-demo"},
        "approval_refs": list(approval_refs or []),
    }
