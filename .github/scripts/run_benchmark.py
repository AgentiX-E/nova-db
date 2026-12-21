#!/usr/bin/env python3
"""Deterministic probe-suite runner for the NovaDB benchmark harness smoke test.

Reads docs/benchmarks/probes.json, calls an OpenAI-compatible chat completions
endpoint, scores each answer against its fixed reference, records token usage
and cost, and writes a JSON report plus a Markdown summary.
"""

from __future__ import annotations

import argparse
import json
import os
import pathlib
import re
import sys
import time
import urllib.error
import urllib.request

# Pinned CNY price table per million tokens. Update together with the provider
# price list; overridable per run through environment variables. The defaults
# 2.0 / 8.0 are the DeepSeek deepseek-flash peak-hour rates; off-peak rates are
# half (1.0 / 4.0), so the default cost figure is a conservative upper bound.
PINNED_PRICE_CNY_PER_MTOK = {
    "input": float(os.environ.get("BENCH_INPUT_PRICE_CNY_PER_MTOK", "2.0")),
    "output": float(os.environ.get("BENCH_OUTPUT_PRICE_CNY_PER_MTOK", "8.0")),
}
PINNED_PRICE_DATE = "2026-12"
NUMBER = re.compile(r"-?\d+(?:\.\d+)?")


def normalize(text: str) -> str:
    out = text.strip()
    out = re.sub(r"^```(?:json)?\s*|\s*```$", "", out, flags=re.IGNORECASE)
    return out.strip().strip("\"'`. ").strip()


def score(item: dict, content: str) -> bool:
    mode = item["match"]
    cleaned = normalize(content)
    if mode == "numeric":
        found = NUMBER.search(cleaned)
        if not found:
            return False
        return float(found.group(0)) == float(item["expect"])
    if mode == "word":
        return cleaned.lower() == str(item["expect"]).strip().lower()
    if mode == "json":
        try:
            return json.loads(cleaned) == item["expect"]
        except json.JSONDecodeError:
            return False
    raise ValueError(f"unknown match mode: {mode}")


def call_model(base_url: str, api_key: str, model: str, prompt: str, temperature: float) -> tuple[str, dict]:
    payload = {
        "model": model,
        "messages": [{"role": "user", "content": prompt}],
        "temperature": temperature,
        "max_tokens": 64,
        "stream": False,
    }
    body = json.dumps(payload).encode("utf-8")
    url = base_url.rstrip("/") + "/chat/completions"
    last_error: Exception | None = None
    for attempt in range(4):
        req = urllib.request.Request(url, data=body, method="POST")
        req.add_header("Content-Type", "application/json")
        req.add_header("Authorization", f"Bearer {api_key}")
        try:
            with urllib.request.urlopen(req, timeout=90) as resp:
                data = json.loads(resp.read().decode("utf-8"))
            content = data["choices"][0]["message"]["content"]
            usage = data.get("usage", {})
            return content, usage
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode("utf-8", errors="replace")[:300]
            last_error = RuntimeError(f"HTTP {exc.code}: {detail}")
            if exc.code in (429, 500, 502, 503, 504) and attempt < 3:
                time.sleep(2 * (attempt + 1))
                continue
            raise last_error
        except (urllib.error.URLError, TimeoutError, KeyError, IndexError, json.JSONDecodeError) as exc:
            last_error = exc
            if attempt < 3:
                time.sleep(2 * (attempt + 1))
                continue
            raise
    raise RuntimeError(f"request failed: {last_error}")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--suite", default="docs/benchmarks/probes.json")
    parser.add_argument("--model", default="deepseek-flash")
    parser.add_argument("--temperature", type=float, default=0.0)
    parser.add_argument("--max-items", type=int, default=0)
    parser.add_argument("--budget-cny", type=float, default=float(os.environ.get("BENCH_BUDGET_CNY", "5.0")))
    parser.add_argument("--report", default="benchmark-report.json")
    args = parser.parse_args()

    api_key = os.environ.get("DEEPSEEK_API_KEY", "").strip()
    if not api_key:
        print("ERROR: DEEPSEEK_API_KEY is not configured", file=sys.stderr)
        return 2
    base_url = os.environ.get("DEEPSEEK_BASE_URL", "https://api.deepseek.com")

    suite_path = pathlib.Path(args.suite)
    suite = json.loads(suite_path.read_text(encoding="utf-8"))
    items = suite["items"]
    if args.max_items > 0:
        items = items[: args.max_items]

    planned_total = len(items)
    results = []
    input_tokens = 0
    output_tokens = 0
    passed = 0
    stopped: str | None = None
    for item in items:
        content, usage = call_model(base_url, api_key, args.model, item["prompt"], args.temperature)
        ok = score(item, content)
        passed += int(ok)
        input_tokens += int(usage.get("prompt_tokens", 0))
        output_tokens += int(usage.get("completion_tokens", 0))
        results.append(
            {
                "id": item["id"],
                "category": item["category"],
                "passed": ok,
                "raw_answer": content[:200],
                "expected": item["expect"],
            }
        )
        print(f"{item['id']}: {'PASS' if ok else 'FAIL'}")
        running_cost = (
            input_tokens / 1_000_000 * PINNED_PRICE_CNY_PER_MTOK["input"]
            + output_tokens / 1_000_000 * PINNED_PRICE_CNY_PER_MTOK["output"]
        )
        if args.budget_cny > 0 and running_cost > args.budget_cny:
            stopped = "budget_exceeded"
            break

    total = len(results)
    accuracy = (passed / total) if total else 0.0
    cost_cny = (
        input_tokens / 1_000_000 * PINNED_PRICE_CNY_PER_MTOK["input"]
        + output_tokens / 1_000_000 * PINNED_PRICE_CNY_PER_MTOK["output"]
    )
    report = {
        "suite": suite.get("suite", str(suite_path)),
        "model": args.model,
        "temperature": args.temperature,
        "commit": os.environ.get("GITHUB_SHA", "local"),
        "total": total,
        "planned_total": planned_total,
        "passed": passed,
        "accuracy": round(accuracy, 4),
        "prompt_tokens": input_tokens,
        "completion_tokens": output_tokens,
        "cost_cny": round(cost_cny, 6),
        "budget_cny": args.budget_cny,
        "stopped": stopped,
        "price_table": {
            "date": PINNED_PRICE_DATE,
            "input_cny_per_mtok": PINNED_PRICE_CNY_PER_MTOK["input"],
            "output_cny_per_mtok": PINNED_PRICE_CNY_PER_MTOK["output"],
        },
        "results": results,
    }
    pathlib.Path(args.report).write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary:
        lines = [
            "## NovaDB benchmark harness smoke suite",
            "",
            f"- suite: `{report['suite']}`",
            f"- model: `{report['model']}` (temperature {report['temperature']})",
            f"- accuracy: **{passed}/{total} ({accuracy:.1%})**",
            f"- tokens: {input_tokens} in / {output_tokens} out",
            f"- estimated cost: CNY {cost_cny:.6f} (price table {PINNED_PRICE_DATE}, budget CNY {args.budget_cny:.2f})",
            *([f"- stopped: {stopped}"] if stopped is not None else []),
            "",
            "| id | category | result |",
            "|---|---|---|",
        ]
        for row in results:
            lines.append(f"| {row['id']} | {row['category']} | {'PASS' if row['passed'] else 'FAIL'} |")
        pathlib.Path(summary).write_text("\n".join(lines) + "\n", encoding="utf-8")

    print(f"accuracy {passed}/{total} ({accuracy:.1%}), cost CNY {cost_cny:.6f}")
    if stopped == "budget_exceeded":
        print(f"ERROR: cost CNY {cost_cny:.6f} exceeded budget CNY {args.budget_cny:.6f}", file=sys.stderr)
        return 3
    return 0 if total > 0 else 1


if __name__ == "__main__":
    sys.exit(main())
