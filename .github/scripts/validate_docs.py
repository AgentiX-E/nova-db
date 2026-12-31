#!/usr/bin/env python3
"""Documentation gate for the public NovaDB external documentation repository.

Checks: required files, English-only text, no secrets, valid relative links,
exactly one H1 per document, no trailing whitespace, and probe schema validity.
"""

from __future__ import annotations

import json
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parents[2]
REQUIRED = [
    "README.md",
    "docs/architecture/overview.md",
    "docs/guides/user-manual.md",
    "docs/guides/ai-extension.md",
    "docs/benchmarks/evaluation-protocol.md",
    "docs/benchmarks/probes.json",
    "docs/benchmarks/reasoning-suite.json",
]

CJK = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]")
SECRET_PATTERNS = [
    ("github_pat", re.compile(r"github_pat_[A-Za-z0-9_]{20,}")),
    ("openai_key", re.compile(r"\bsk-[A-Za-z0-9_-]{20,}")),
    ("aws_key", re.compile(r"\bAKIA[0-9A-Z]{16}\b")),
    ("private_key", re.compile(r"BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY")),
    ("bearer_literal", re.compile(r"Bearer\s+[A-Za-z0-9._-]{24,}")),
]
LINK = re.compile(r"\[[^\]]*\]\(([^)]+)\)")

errors: list[str] = []


def fail(msg: str) -> None:
    errors.append(msg)


def check_text(path: pathlib.Path) -> str:
    raw = path.read_bytes()
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError as exc:
        fail(f"{path}: not valid UTF-8 ({exc})")
        return ""
    if not text.strip():
        fail(f"{path}: empty")
    for label, pattern in SECRET_PATTERNS:
        if pattern.search(text):
            fail(f"{path}: possible secret ({label})")
    if path.suffix in {".md", ".json"} and CJK.search(text):
        fail(f"{path}: contains CJK characters; this repository is English-only")
    return text


for rel in REQUIRED:
    target = ROOT / rel
    if not target.is_file():
        fail(f"missing required file: {rel}")

IGNORED_DIRS = {".git", "node_modules", "dist", "coverage"}
md_files = sorted(
    p for p in ROOT.rglob("*.md") if not IGNORED_DIRS.intersection(p.relative_to(ROOT).parts)
)
for md in md_files:
    rel = md.relative_to(ROOT)
    text = check_text(md)
    if not text:
        continue
    lines = text.splitlines()
    in_fence = False
    h1 = []
    for line in lines:
        if line.strip().startswith("```"):
            in_fence = not in_fence
            continue
        if not in_fence and line.startswith("# "):
            h1.append(line)
    if len(h1) != 1:
        fail(f"{rel}: expected exactly one H1, found {len(h1)}")
    for idx, line in enumerate(lines, 1):
        if line != line.rstrip():
            fail(f"{rel}:{idx}: trailing whitespace")
    for match in LINK.finditer(text):
        target = match.group(1).strip()
        if target.startswith(("http://", "https://", "mailto:", "#")):
            continue
        path_part = target.split("#", 1)[0]
        if not path_part:
            continue
        resolved = (md.parent / path_part).resolve()
        if not resolved.exists():
            fail(f"{rel}: broken link -> {target}")
    # Code fences must be balanced.
    if text.count("```") % 2 != 0:
        fail(f"{rel}: unbalanced code fences")

json_files = sorted(
    p for p in ROOT.rglob("*.json") if not IGNORED_DIRS.intersection(p.relative_to(ROOT).parts)
)
for jf in json_files:
    rel = jf.relative_to(ROOT)
    text = check_text(jf)
    if not text:
        continue
    try:
        json.loads(text)
    except json.JSONDecodeError as exc:
        fail(f"{rel}: invalid JSON ({exc})")

def validate_suite(filename: str, match_modes: set[str]) -> None:
    suite_path = ROOT / "docs/benchmarks" / filename
    if not suite_path.is_file():
        return
    try:
        suite = json.loads(suite_path.read_text(encoding="utf-8"))
    except json.JSONDecodeError:
        suite = {}
    items = suite.get("items")
    if not isinstance(items, list) or not items:
        fail(f"{filename}: items must be a non-empty list")
        return
    seen: set[str] = set()
    for item in items:
        if not isinstance(item, dict):
            fail(f"{filename}: item must be an object: {item}")
            continue
        pid = item.get("id")
        if not isinstance(pid, str) or not pid:
            fail(f"{filename}: item missing id: {item}")
            continue
        if pid in seen:
            fail(f"{filename}: duplicate id {pid}")
        seen.add(pid)
        if item.get("match") not in match_modes:
            fail(f"{filename}: {pid}: invalid match mode")
        for key in ("category", "prompt", "expect"):
            if key not in item:
                fail(f"{filename}: {pid}: missing {key}")
        source = item.get("source")
        if source is not None and (not isinstance(source, str) or not source):
            fail(f"{filename}: {pid}: source must be a non-empty string")
        if item.get("match") in {"numeric", "numeric_last"}:
            expectation = item.get("expect")
            if isinstance(expectation, bool):
                fail(f"{filename}: {pid}: numeric expectation must be a number")
            elif isinstance(expectation, (int, float)):
                pass
            elif isinstance(expectation, str) and not re.fullmatch(r"-?\d+(?:\.\d+)?", expectation.strip()):
                fail(f"{filename}: {pid}: numeric expectation must be a number")
    sources = suite.get("sources")
    if sources is not None:
        if not isinstance(sources, list) or not sources:
            fail(f"{filename}: sources must be a non-empty list when present")
        else:
            for source in sources:
                if not isinstance(source, dict) or not isinstance(source.get("name"), str):
                    fail(f"{filename}: source entry must be an object with a name")


validate_suite("probes.json", {"numeric", "word", "json"})
validate_suite("reasoning-suite.json", {"numeric", "numeric_last", "word", "json"})

if errors:
    print(f"docs-gate: {len(errors)} violation(s)")
    for err in errors:
        print(f"  - {err}")
    sys.exit(1)

print(f"docs-gate: OK ({len(md_files)} markdown files, {len(json_files)} json files)")
