#!/usr/bin/env python3
"""Deterministic probe-suite runner for the NovaDB benchmark harness smoke test.

Reads docs/benchmarks/probes.json, calls an OpenAI-compatible chat completions
endpoint, scores each answer against its fixed reference, records token usage
and cost, and writes a JSON report plus a Markdown summary. Provider HTTP 429
rate limits are retried with bounded backoff and `Retry-After` support, and a
pacer spaces consecutive calls so a burst does not trigger the limiter.
"""

from __future__ import annotations

import argparse
import json
import os
import pathlib
import re
import sys
import urllib.request

from retry_policy import ProviderFailure, RequestPacer, RetryPolicy, request_with_retry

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


def call_model(
    base_url: str,
    api_key: str,
    model: str,
    prompt: str,
    temperature: float,
    policy: RetryPolicy,
    pacer: RequestPacer,
) -> tuple[str, dict, int]:
    payload = {
        "model": model,
        "messages": [{"role": "user", "content": prompt}],
        "temperature": temperature,
        "max_tokens": 64,
        "stream": False,
    }
    body = json.dumps(payload).encode("utf-8")
    url = base_url.rstrip("/") + "/chat/completions"

    def build_request() -> urllib.request.Request:
        req = urllib.request.Request(url, data=body, method="POST")
        req.add_header("Content-Type", "application/json")
        req.add_header("Authorization", f"Bearer {api_key}")
        return req

    raw, attempts = request_with_retry(build_request, policy, pacer=pacer)
    try:
        data = json.loads(raw.decode("utf-8"))
        content = data["choices"][0]["message"]["content"]
        usage = data.get("usage", {})
        if not isinstance(content, str) or not isinstance(usage, dict):
            raise TypeError("content must be a string and usage an object")
    except (ValueError, KeyError, IndexError, TypeError) as exc:
        raise ProviderFailure(f"malformed provider response: {exc}", attempts=attempts) from exc
    return content, usage, attempts


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--suite", default="docs/benchmarks/probes.json")
    parser.add_argument("--model", default="deepseek-flash")
    parser.add_argument("--temperature", type=float, default=0.0)
    parser.add_argument("--max-items", type=int, default=0)
    parser.add_argument("--budget-cny", type=float, default=float(os.environ.get("BENCH_BUDGET_CNY", "5.0")))
    parser.add_argument("--report", default="benchmark-report.json")
    parser.add_argument("--max-attempts", type=int, default=int(os.environ.get("BENCH_MAX_ATTEMPTS", "5")))
    parser.add_argument(
        "--min-interval-ms",
        type=float,
        default=float(os.environ.get("BENCH_MIN_INTERVAL_MS", "200")),
    )
    parser.add_argument(
        "--retry-budget-seconds",
        type=float,
        default=float(os.environ.get("BENCH_RETRY_BUDGET_SECONDS", "60")),
    )
    args = parser.parse_args()

    api_key = os.environ.get("DEEPSEEK_API_KEY", "").strip()
    if not api_key:
        print("ERROR: DEEPSEEK_API_KEY is not configured", file=sys.stderr)
        return 2
    base_url = os.environ.get("DEEPSEEK_BASE_URL", "https://api.deepseek.com")

    policy = RetryPolicy(
        max_attempts=args.max_attempts,
        base_seconds=float(os.environ.get("BENCH_RETRY_BASE_SECONDS", "0.5")),
        cap_seconds=float(os.environ.get("BENCH_RETRY_CAP_SECONDS", "8")),
        budget_seconds=args.retry_budget_seconds,
        timeout_seconds=float(os.environ.get("BENCH_TIMEOUT_SECONDS", "90")),
        min_interval_seconds=args.min_interval_ms / 1000.0,
    )
    pacer = RequestPacer(policy.min_interval_seconds)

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
    request_attempts = 0
    stopped: str | None = None
    failure_detail: str | None = None
    for item in items:
        try:
            content, usage, attempts = call_model(
                base_url, api_key, args.model, item["prompt"], args.temperature, policy, pacer
            )
        except ProviderFailure as exc:
            request_attempts += exc.attempts
            stopped = "rate_limited" if exc.rate_limited else "provider_error"
            failure_detail = str(exc)
            print(f"ERROR: {failure_detail}", file=sys.stderr)
            break
        request_attempts += attempts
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
        "request_attempts": request_attempts,
        "retry_policy": {
            "max_attempts": policy.max_attempts,
            "base_seconds": policy.base_seconds,
            "cap_seconds": policy.cap_seconds,
            "budget_seconds": policy.budget_seconds,
            "min_interval_ms": args.min_interval_ms,
        },
        "price_table": {
            "date": PINNED_PRICE_DATE,
            "input_cny_per_mtok": PINNED_PRICE_CNY_PER_MTOK["input"],
            "output_cny_per_mtok": PINNED_PRICE_CNY_PER_MTOK["output"],
        },
        "results": results,
    }
    if failure_detail is not None:
        report["error"] = failure_detail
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
            f"- provider attempts: {request_attempts}",
            f"- estimated cost: CNY {cost_cny:.6f} (price table {PINNED_PRICE_DATE}, budget CNY {args.budget_cny:.2f})",
            *([f"- stopped: {stopped}"] if stopped is not None else []),
            *([f"- error: {failure_detail}"] if failure_detail is not None else []),
            "",
            "| id | category | result |",
            "|---|---|---|",
        ]
        for row in results:
            lines.append(f"| {row['id']} | {row['category']} | {'PASS' if row['passed'] else 'FAIL'} |")
        pathlib.Path(summary).write_text("\n".join(lines) + "\n", encoding="utf-8")

    print(
        f"accuracy {passed}/{total} ({accuracy:.1%}), cost CNY {cost_cny:.6f}, "
        f"provider attempts {request_attempts}"
    )
    if stopped == "budget_exceeded":
        print(f"ERROR: cost CNY {cost_cny:.6f} exceeded budget CNY {args.budget_cny:.6f}", file=sys.stderr)
        return 3
    if stopped in ("rate_limited", "provider_error"):
        return 4
    return 0 if total > 0 else 1


if __name__ == "__main__":
    sys.exit(main())
