#!/usr/bin/env python3
"""F110 secret search: fails when an added line of a change looks like a key.

Reads `git diff --unified=0 <base>...<head>` and checks every added line.
The matching value is never printed: a finding names only the file, the line
number in the new file and the rule. Standard library only; no network.

Run by .github/workflows/secret-search.yml on every pull request into main.
"""
from __future__ import annotations

import argparse
import re
import subprocess
import sys
from dataclasses import dataclass
from typing import Callable


def _looks_like_a_value(match: re.Match[str]) -> bool:
    value = match.group(1)
    if not re.search(r"[A-Za-z]", value) or not re.search(r"\d", value):
        return False
    return len(set(value)) >= 6


def _valid_database_address(match: re.Match[str]) -> bool:
    password, host = match.group(1), match.group(2)
    host = host.lower().strip("'\"")
    if host in ("localhost", "127.0.0.1"):
        return False
    if re.fullmatch(r"(?:password|postgres)+", password, re.IGNORECASE):
        return False
    if re.fullmatch(r"\$\{[^}]*\}|<[^>]*>", password):
        return False
    return True


@dataclass(frozen=True)
class Rule:
    name: str
    pattern: re.Pattern[str]
    valid: Callable[[re.Match[str]], bool] | None = None


RULES: tuple[Rule, ...] = (
    Rule(
        "private-key-block",
        re.compile(r"-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----"),
    ),
    Rule(
        "aws-access-key",
        re.compile(r"\b(?:AKIA|ASIA|AGPA|AIDA|AROA|AIPA|ANPA|ANVA)[0-9A-Z]{16}\b"),
    ),
    Rule(
        "github-token",
        re.compile(r"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}\b"),
    ),
    Rule(
        "github-fine-grained-token",
        re.compile(r"\bgithub_pat_[A-Za-z0-9_]{22,}\b"),
    ),
    Rule(
        "slack-token",
        re.compile(r"\bxox[abprs]-[A-Za-z0-9-]{10,}\b"),
    ),
    Rule(
        "stripe-key",
        re.compile(r"\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b"),
    ),
    Rule(
        "stripe-webhook-secret",
        re.compile(r"\bwhsec_[A-Za-z0-9]{24,}\b"),
    ),
    Rule(
        "model-provider-key",
        re.compile(r"\bsk-(?:ant-|proj-|or-v1-)?[A-Za-z0-9_-]{20,}\b"),
    ),
    Rule(
        "google-api-key",
        re.compile(r"\bAIza[0-9A-Za-z_-]{35}\b"),
    ),
    Rule(
        "google-oauth-secret",
        re.compile(r"\bGOCSPX-[A-Za-z0-9_-]{20,}\b"),
    ),
    Rule(
        "supabase-secret",
        re.compile(r"\bsb_(?:secret|publishable)_[A-Za-z0-9_-]{20,}\b"),
    ),
    Rule(
        "supabase-access-token",
        re.compile(r"\bsbp_[A-Za-z0-9]{20,}\b"),
    ),
    Rule(
        "npm-token",
        re.compile(r"\bnpm_[A-Za-z0-9]{36}\b"),
    ),
    Rule(
        "pypi-token",
        re.compile(r"\bpypi-[A-Za-z0-9_-]{50,}\b"),
    ),
    Rule(
        "huggingface-token",
        re.compile(r"\bhf_[A-Za-z0-9]{20,}\b"),
    ),
    Rule(
        "gitlab-token",
        re.compile(r"\bglpat-[A-Za-z0-9_-]{20,}\b"),
    ),
    Rule(
        "sendgrid-key",
        re.compile(r"\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\b"),
    ),
    Rule(
        "telegram-bot-token",
        re.compile(r"\b[0-9]{8,10}:[A-Za-z0-9_-]{35}\b"),
    ),
    Rule(
        "jwt-shaped",
        re.compile(
            r"\beyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{40,}\.[A-Za-z0-9_-]{20,}\b"
        ),
    ),
    Rule(
        "long-value-for-key-name",
        re.compile(
            r"(?i)\b[A-Za-z0-9_.-]*"
            r"(?:api[_-]?key|apikey|secret|token|private[_-]?key|"
            r"service[_-]?role[_-]?key|password|passwd)"
            r"[A-Za-z0-9_.-]*(?:"
            r"[\"'`]?\s*[:=]\s*[\"'`]?"
            # TypeScript: a type before the value, or the value as a ?? or || fallback.
            r"|[?!]?\s*:(?:[\w\s.|&\[\]]|<[^<>=;]*>)+=\s*[\"'`]"
            r"|[^;,]{0,120}?(?:\?\?|\|\|)=?\s*[\"'`]"
            r")([A-Za-z0-9+/=_-]{32,})[\"'`]?"
        ),
        _looks_like_a_value,
    ),
    Rule(
        "database-address-with-password",
        re.compile(
            r"\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqps?)://"
            r"[^\s:/@]+:([^\s@/]{6,})@([^\s:/]+)"
        ),
        _valid_database_address,
    ),
)


def _unquote(path: str) -> str:
    if len(path) >= 2 and path[0] == '"' and path[-1] == '"':
        return path[1:-1].encode("utf-8").decode("unicode_escape")
    return path


def scan_added_lines(diff_text: str) -> list[tuple[str, int, str]]:
    """Returns (path, line in the new file, rule name) for added lines shaped like a key."""
    findings: list[tuple[str, int, str]] = []
    current: str | None = None
    new_line = 0
    for raw in diff_text.splitlines():
        if raw.startswith("+++ "):
            path = raw[4:].strip()
            current = None if path == "/dev/null" else _unquote(path[2:] if path.startswith("b/") else path)
            continue
        if raw.startswith("--- "):
            continue
        if raw.startswith("@@"):
            match = re.search(r"\+(\d+)(?:,\d+)?", raw)
            if match:
                new_line = int(match.group(1))
            continue
        if raw.startswith("+"):
            text = raw[1:]
            if current is not None:
                for rule in RULES:
                    if any(rule.valid is None or rule.valid(found) for found in rule.pattern.finditer(text)):
                        findings.append((current, new_line, rule.name))
            new_line += 1
        elif raw.startswith(" "):
            new_line += 1
    return findings


def read_diff(base: str, head: str) -> str:
    result = subprocess.run(
        ["git", "diff", "--unified=0", "--no-color", "--no-ext-diff", f"{base}...{head}"],
        capture_output=True,
        text=True,
        check=False,
    )
    if result.returncode != 0:
        reason = result.stderr.strip().splitlines()[0] if result.stderr.strip() else "unknown error"
        raise RuntimeError(reason[:300])
    return result.stdout


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base", required=True, help="base commit or ref of the change")
    parser.add_argument("--head", required=True, help="head commit or ref of the change")
    args = parser.parse_args(argv)
    try:
        diff_text = read_diff(args.base, args.head)
    except RuntimeError as error:
        print(f"secret search: could not read the change: {error}", file=sys.stderr)
        return 2
    findings = scan_added_lines(diff_text)
    if findings:
        for path, line, rule in findings:
            print(f"{path}:{line}: {rule}")
        print(
            f"secret search: {len(findings)} finding(s) shaped like a key. Values are not printed.",
            file=sys.stderr,
        )
        return 1
    print("secret search: no added line looks like a key.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
