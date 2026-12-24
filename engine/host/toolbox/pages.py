"""F103: the page method picker and the block plan rules.

Skill 6's method picker (`tools/ghl_method.py` in the pack) answers one method for a page.
This app closes the outside-embed lane: any answer other than `direct` is refused, and the page
goes in as code blocks inside Convert & Flow, or the job stops with a plain reason.

The cut itself is phase one's F25 adapter in the pack (`ufa/adapters/skill06/blocks.py`); this
module only calls it and checks the plan it returns: shared style in the first block, blocks in
section order, no id twice across the blocks, each block at most 256 KB. No embed of an outside
page is ever written here.
"""
from __future__ import annotations

import hashlib
import re
from typing import Any, Dict, List, Mapping, Optional, Sequence

MAX_BLOCK_BYTES = 256 * 1024
HASH_RE = re.compile(r"^[0-9a-f]{64}$")
COMMENT_RE = re.compile(r"<!--.*?-->", re.S)
RAW_RE = re.compile(r"<(?P<tag>script|style|textarea|title)\b[^>]*>(?P<body>.*?)</(?P=tag)\s*>", re.I | re.S)
STYLE_RE = re.compile(
    r"<\s*style\b|<\s*link\b[^>]*\brel\s*=\s*(?:\"[^\"]*stylesheet[^\"]*\"|'[^']*stylesheet[^']*'|[^\s>]*stylesheet[^\s>]*)",
    re.I)
ID_RE = re.compile(r"(?<![-\w:])id\s*=\s*(?:\"([^\"]*)\"|'([^']*)'|([^\s>]+))", re.I)


class PageError(Exception):
    """A page or its block plan breaks the code-block rule; nothing was installed."""


def clip_plain(text: Any, limit: int = 300) -> str:
    line = " ".join(str(text or "").split())
    return line if len(line) <= limit else line[:limit - 3].rstrip() + "..."


def normalise_decision(decision: Any) -> Dict[str, Any]:
    """One method-picker answer as {method, score, signals, reason}; accepts its class or a dict."""
    if isinstance(decision, Mapping):
        method = decision.get("method")
        score = decision.get("score", 0)
        signals = decision.get("signals") or []
        reason = decision.get("reason") or ""
    else:
        method = getattr(decision, "method", None)
        score = getattr(decision, "score", 0)
        signals = getattr(decision, "signals", None) or []
        reason = getattr(decision, "reason", "") or ""
    if hasattr(method, "value"):
        method = method.value
    if not isinstance(method, str) or not method:
        raise PageError("Skill 6's method picker gave no method")
    clean_signals: List[Dict[str, Any]] = []
    for signal in signals:
        if isinstance(signal, Mapping):
            clean_signals.append(dict(signal))
        elif hasattr(signal, "name"):
            clean_signals.append({"name": getattr(signal, "name", "")})
        elif isinstance(signal, str):
            clean_signals.append({"name": signal})
    try:
        score_value = int(score)
    except (TypeError, ValueError):
        score_value = 0
    return {"method": method, "score": score_value, "signals": clean_signals, "reason": str(reason)}


def classify_with_pack(pack: Any, code: str, explicit_spec: Optional[Mapping[str, Any]] = None) -> Dict[str, Any]:
    """Ask Skill 6's own method picker in the pack for the method of `code`."""
    module = pack.load_skill_module(6, "tools/ghl_method.py")
    classify = getattr(module, "classify_page_from_html", None)
    if not callable(classify):
        raise PageError("Skill 6's method picker has no classify_page_from_html")
    try:
        decision = classify(code, explicit_spec=dict(explicit_spec) if explicit_spec is not None else None,
                            max_direct_bytes=MAX_BLOCK_BYTES)
    except Exception as exc:  # noqa: BLE001 - Skill 6's method picker stopped
        raise PageError("Skill 6's method picker stopped: " + type(exc).__name__) from None
    return normalise_decision(decision)


def plan_with_pack(pack: Any, code: str, page_key: str, existing_blocks: int = 0) -> Dict[str, Any]:
    """Call the one cutter in the pack (F25's `plan_blocks`); no second cutter is written here."""
    module = pack.import_engine_module("ufa.adapters.skill06.blocks")
    plan = getattr(module, "plan_blocks", None)
    if not callable(plan):
        raise PageError("the pack's code block planner has no plan_blocks")
    return plan(code, page_key, existing_blocks)


def plain_embed_reason(method: str, signals: Sequence[Mapping[str, Any]], page_key: str) -> str:
    """One plain sentence saying why the method picker's non-direct answer is refused."""
    parts: List[str] = []
    for signal in signals:
        name = str((signal or {}).get("name") or "").strip()
        if name == "payload_exceeds_max_direct_bytes":
            parts.append("the page code is over 256 KB")
        elif name == "external_js_framework":
            parts.append("the page uses an outside script framework")
        elif name == "explicit_complexity_advanced":
            parts.append("the page is marked advanced")
        elif name:
            parts.append(name.replace("_", " "))
    take = "; ".join(dict.fromkeys(parts)) or "the method picker chose an outside embed"
    return (f"The method picker answered {method!r} for page {page_key}: {take}. The app never embeds "
            "an outside page; page code goes in as code blocks inside Convert & Flow, or the job stops.")


def _masked_markup(code: str) -> str:
    """`code` with comments and the contents of raw-text elements blanked, positions kept."""
    def blank_comments(match: "re.Match[str]") -> str:
        return " " * len(match.group(0))

    def blank_raw(match: "re.Match[str]") -> str:
        whole = match.group(0)
        opening = re.match(r"<[^>]*>", whole)
        prefix_len = opening.end() if opening else 0
        body_len = len(match.group("body"))
        suffix = whole[prefix_len + body_len:]
        return whole[:prefix_len] + " " * body_len + suffix

    masked = COMMENT_RE.sub(blank_comments, code)
    return RAW_RE.sub(blank_raw, masked)


def _duplicate_ids(code: str) -> List[str]:
    seen, twice = set(), []
    for match in ID_RE.finditer(_masked_markup(code)):
        value = next((group for group in match.groups() if group), "")
        if not value:
            continue
        if value in seen and value not in twice:
            twice.append(value)
        seen.add(value)
    return twice


def validate_block_plan(plan: Any, code: str) -> None:
    """Check one block plan from the pack's cutter against the code-block rule."""
    if not isinstance(plan, Mapping):
        raise PageError("the code block plan is not an object")
    blocks = plan.get("blocks")
    if not isinstance(blocks, list) or not blocks:
        raise PageError("the page holds no code block")
    names: List[str] = []
    pieces: List[str] = []
    for index, block in enumerate(blocks, 1):
        if not isinstance(block, Mapping):
            raise PageError(f"code block {index} is not an object")
        name = block.get("name")
        place = block.get("place")
        text = block.get("code")
        if not isinstance(name, str) or not name.strip():
            raise PageError(f"code block {index} has no name")
        if not isinstance(place, int) or isinstance(place, bool) or place != index:
            raise PageError(f"code block {name} is out of section order (place {place!r}, expected {index})")
        if not isinstance(text, str) or not text:
            raise PageError(f"code block {name} is empty")
        if name in names:
            raise PageError(f"code block {name} appears twice in the plan")
        names.append(name)
        data = text.encode("utf-8")
        if len(data) > MAX_BLOCK_BYTES:
            raise PageError(f"code block {name} is {len(data)} bytes, over 256 KB; a section cannot be split")
        if "bytes" in block and block["bytes"] != len(data):
            raise PageError(f"code block {name} states the wrong byte count")
        if "sha256" in block:
            expected = block["sha256"]
            actual = hashlib.sha256(data).hexdigest()
            if not isinstance(expected, str) or expected != actual:
                raise PageError(f"code block {name} does not match its digest")
        if "marker" in block and (not isinstance(block["marker"], str) or not block["marker"]):
            raise PageError(f"code block {name} has no visible marker")
        pieces.append(text)
    if "".join(pieces) != code:
        raise PageError("the code blocks joined in order do not give back the page code")
    first_len = len(blocks[0]["code"])
    for match in STYLE_RE.finditer(_masked_markup(code)):
        if match.start() >= first_len:
            raise PageError("a style part stands after the first code block; the shared style must be in the first block")
    duplicates = _duplicate_ids(code)
    if duplicates:
        raise PageError(f"the id {duplicates[0]!r} is used more than once across the code blocks")


def validate_installed_blocks(blocks: Any) -> None:
    """Check the installed blocks Skill 6 returned: places in section order, every name once."""
    if not isinstance(blocks, list) or not blocks:
        raise PageError("Skill 6 returned no installed code blocks")
    seen = set()
    for index, block in enumerate(blocks, 1):
        if not isinstance(block, Mapping):
            raise PageError(f"installed code block {index} is not an object")
        name, place = block.get("name"), block.get("place")
        if not isinstance(name, str) or not name.strip() or name in seen:
            raise PageError(f"installed code block {index} has a missing or repeated name")
        if not isinstance(place, int) or isinstance(place, bool) or place != index:
            raise PageError(f"installed code block {name} is out of section order")
        size = block.get("bytes")
        if not isinstance(size, int) or isinstance(size, bool) or size <= 0 or size > MAX_BLOCK_BYTES:
            raise PageError(f"installed code block {name} has a size outside the code block limit")
        digest = block.get("sha256")
        if not isinstance(digest, str) or not HASH_RE.match(digest):
            raise PageError(f"installed code block {name} has no SHA-256 digest")
        seen.add(name)
