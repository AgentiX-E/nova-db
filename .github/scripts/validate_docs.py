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

IGNORED_DIRS = {".git", ".upstream", "node_modules", "dist", "coverage"}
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

probe_path = ROOT / "docs/benchmarks/probes.json"
if probe_path.is_file():
    try:
        probes = json.loads(probe_path.read_text(encoding="utf-8"))
    except json.JSONDecodeError:
        probes = {}
    items = probes.get("items")
    if not isinstance(items, list) or not items:
        fail("probes.json: items must be a non-empty list")
    else:
        seen: set[str] = set()
        for item in items:
            pid = item.get("id")
            if not isinstance(pid, str) or not pid:
                fail(f"probes.json: item missing id: {item}")
                continue
            if pid in seen:
                fail(f"probes.json: duplicate id {pid}")
            seen.add(pid)
            if item.get("match") not in {"numeric", "word", "json"}:
                fail(f"probes.json: {pid}: invalid match mode")
            for key in ("category", "prompt", "expect"):
                if key not in item:
                    fail(f"probes.json: {pid}: missing {key}")
            if item.get("match") == "numeric" and not str(item.get("expect", "")).lstrip("-").isdigit():
                fail(f"probes.json: {pid}: numeric expectation must be an integer")

if errors:
    print(f"docs-gate: {len(errors)} violation(s)")
    for err in errors:
        print(f"  - {err}")
    sys.exit(1)

print(f"docs-gate: OK ({len(md_files)} markdown files, {len(json_files)} json files)")
