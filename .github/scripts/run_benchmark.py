#!/usr/bin/env python3
"""Deterministic benchmark runner for NovaDB evaluation suites.

Reads a JSON suite, calls an OpenAI-compatible chat completions endpoint, scores
each answer against its fixed reference, records token usage (including reasoning
tokens when reported), latency and estimated cost, and writes a JSON report plus a
Markdown summary. The wire contract mirrors the NovaDB AI extension: reasoning
style `deepseek` sends `thinking` and `reasoning_effort` and omits `temperature`
while reasoning is enabled; `generic` sends only `reasoning_effort` when enabled;
`none` sends the plain chat payload used by the harness smoke suite.

Provider HTTP 429 rate limits are retried with bounded backoff and `Retry-After`
support, and a pacer spaces consecutive calls so a burst does not trigger the
limiter.
"""

from __future__ import annotations

import argparse
import json
import os
import pathlib
import re
import sys
import time
import urllib.request
from dataclasses import dataclass

from retry_policy import ProviderFailure, RequestPacer, RetryPolicy, request_with_retry

# Pinned CNY price table per million tokens. Update together with the provider
# price list; overridable per run through environment variables or CLI flags.
# The defaults 2.0 / 8.0 are the DeepSeek deepseek-flash peak-hour rates; off-peak
# rates are half (1.0 / 4.0), so the default figure is a conservative upper bound.
PINNED_PRICE_DATE = "2026-12"
DEFAULT_INPUT_PRICE_CNY_PER_MTOK = 2.0
DEFAULT_OUTPUT_PRICE_CNY_PER_MTOK = 8.0
REASONING_STYLES = ("none", "generic", "deepseek")
REASONING_EFFORTS = ("low", "high", "max")
MATCH_MODES = ("numeric", "numeric_last", "word", "json")
NUMBER = re.compile(r"-?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?")


@dataclass(frozen=True)
class ReasoningConfig:
    """Reasoning request shape mirroring the NovaDB AI extension contract."""

    style: str = "none"
    enabled: bool = False
    effort: str | None = None

    def __post_init__(self) -> None:
        if self.style not in REASONING_STYLES:
            raise ValueError(f"unknown reasoning style: {self.style}")
        if self.style == "none" and self.enabled:
            raise ValueError("reasoning style none cannot enable reasoning")
        if self.enabled and self.effort is None:
            raise ValueError("reasoning effort is required when reasoning is enabled")
        if self.effort is not None and self.effort not in REASONING_EFFORTS:
            raise ValueError(f"unknown reasoning effort: {self.effort}")


@dataclass(frozen=True)
class PriceTable:
    input_cny_per_mtok: float
    output_cny_per_mtok: float
    date: str = PINNED_PRICE_DATE
    basis: str = "peak upper bound"

    def as_dict(self) -> dict:
        return {
            "date": self.date,
            "input_cny_per_mtok": self.input_cny_per_mtok,
            "output_cny_per_mtok": self.output_cny_per_mtok,
            "basis": self.basis,
        }


def build_payload(
    model: str,
    prompt: str,
    temperature: float | None,
    max_tokens: int,
    reasoning: ReasoningConfig,
) -> dict:
    """Translate a chat request into the provider wire body."""
    if max_tokens < 1:
        raise ValueError("max_tokens must be positive")
    body: dict = {
        "model": model,
        "messages": [{"role": "user", "content": prompt}],
        "max_tokens": max_tokens,
        "stream": False,
    }
    if reasoning.style == "deepseek":
        body["thinking"] = {"type": "enabled" if reasoning.enabled else "disabled"}
        if reasoning.enabled and reasoning.effort is not None:
            body["reasoning_effort"] = reasoning.effort
    elif reasoning.style == "generic":
        if reasoning.enabled and reasoning.effort is not None:
            body["reasoning_effort"] = reasoning.effort
    if not reasoning.enabled and reasoning.style != "none" and temperature is not None:
        body["temperature"] = temperature
    elif reasoning.style == "none" and temperature is not None:
        body["temperature"] = temperature
    return body


def parse_provider_response(data: object) -> dict:
    """Validate and extract content, reasoning metadata and usage from a response."""
    if not isinstance(data, dict):
        raise TypeError("response must be a JSON object")
    choices = data.get("choices")
    if not isinstance(choices, list) or not choices:
        raise ValueError("response choices must be a non-empty list")
    first = choices[0]
    if not isinstance(first, dict):
        raise ValueError("response choice must be an object")
    message = first.get("message")
    if not isinstance(message, dict):
        raise ValueError("response choice message must be an object")
    content = message.get("content")
    if content is None:
        content = ""
    if not isinstance(content, str):
        raise TypeError("message.content must be a string")
    reasoning_content = message.get("reasoning_content")
    if reasoning_content is not None and not isinstance(reasoning_content, str):
        raise TypeError("message.reasoning_content must be a string")
    usage = data.get("usage", {})
    if not isinstance(usage, dict):
        raise TypeError("usage must be an object")
    details = usage.get("completion_tokens_details")
    reasoning_tokens = 0
    if isinstance(details, dict):
        raw_reasoning_tokens = details.get("reasoning_tokens", 0)
        if isinstance(raw_reasoning_tokens, int) and not isinstance(raw_reasoning_tokens, bool):
            reasoning_tokens = raw_reasoning_tokens
    finish_reason = first.get("finish_reason")
    return {
        "content": content,
        "finish_reason": finish_reason if isinstance(finish_reason, str) else None,
        "reasoning_chars": 0 if reasoning_content is None else len(reasoning_content),
        "prompt_tokens": int(usage.get("prompt_tokens", 0)),
        "completion_tokens": int(usage.get("completion_tokens", 0)),
        "reasoning_tokens": reasoning_tokens,
    }


def normalize(text: str) -> str:
    out = text.strip()
    out = re.sub(r"^```[A-Za-z0-9_-]*\s*", "", out)
    out = re.sub(r"\s*```$", "", out)
    return out.strip().strip("\"'`.").strip(".").strip()


def numbers_in(text: str) -> list[float]:
    return [float(match.replace(",", "")) for match in NUMBER.findall(text)]


def score(item: dict, content: str) -> bool:
    mode = item["match"]
    cleaned = normalize(content)
    if mode == "numeric":
        found = numbers_in(cleaned)
        return bool(found) and found[0] == float(item["expect"])
    if mode == "numeric_last":
        found = numbers_in(cleaned)
        return bool(found) and found[-1] == float(item["expect"])
    if mode == "word":
        return cleaned.lower() == str(item["expect"]).strip().lower()
    if mode == "json":
        try:
            return json.loads(cleaned) == item["expect"]
        except json.JSONDecodeError:
            return False
    raise ValueError(f"unknown match mode: {mode}")


def compute_cost(prompt_tokens: int, completion_tokens: int, price: PriceTable) -> float:
    return round(
        prompt_tokens / 1_000_000 * price.input_cny_per_mtok
        + completion_tokens / 1_000_000 * price.output_cny_per_mtok,
        6,
    )


class ProviderClient:
    """OpenAI-compatible chat client with bounded retry and pacing."""

    def __init__(
        self,
        base_url: str,
        api_key: str,
        policy: RetryPolicy,
        pacer: RequestPacer,
    ) -> None:
        self.base_url = base_url
        self.api_key = api_key
        self.policy = policy
        self.pacer = pacer

    def chat(
        self,
        model: str,
        prompt: str,
        temperature: float | None,
        max_tokens: int,
        reasoning: ReasoningConfig,
    ) -> tuple[dict, int]:
        payload = build_payload(model, prompt, temperature, max_tokens, reasoning)
        body = json.dumps(payload).encode("utf-8")
        url = self.base_url.rstrip("/") + "/chat/completions"

        def build_request() -> urllib.request.Request:
            req = urllib.request.Request(url, data=body, method="POST")
            req.add_header("Content-Type", "application/json")
            req.add_header("Authorization", f"Bearer {self.api_key}")
            return req

        started = time.perf_counter()
        raw, attempts = request_with_retry(build_request, self.policy, pacer=self.pacer)
        latency_ms = round((time.perf_counter() - started) * 1000, 3)
        try:
            data = json.loads(raw.decode("utf-8"))
            parsed = parse_provider_response(data)
        except (ValueError, KeyError, IndexError, TypeError) as exc:
            raise ProviderFailure(f"malformed provider response: {exc}", attempts=attempts) from exc
        parsed["latency_ms"] = latency_ms
        return parsed, attempts


def resolve_reasoning(args: argparse.Namespace) -> ReasoningConfig:
    style = args.reasoning_style
    enabled = bool(args.reasoning)
    effort = args.reasoning_effort if enabled else None
    return ReasoningConfig(style=style, enabled=enabled, effort=effort)


def run_arm(
    client: ProviderClient,
    items: list[dict],
    *,
    model: str,
    temperature: float | None,
    max_tokens: int,
    reasoning: ReasoningConfig,
    price: PriceTable,
    budget_cny: float,
    planned_total: int | None = None,
) -> dict:
    """Run one model/configuration arm over the suite and return its report."""
    planned = len(items) if planned_total is None else planned_total
    results = []
    input_tokens = 0
    output_tokens = 0
    reasoning_tokens = 0
    reasoning_chars = 0
    passed = 0
    request_attempts = 0
    total_latency_ms = 0.0
    stopped: str | None = None
    failure_detail: str | None = None
    for item in items:
        try:
            parsed, attempts = client.chat(
                model,
                item["prompt"],
                temperature,
                max_tokens,
                reasoning,
            )
        except ProviderFailure as exc:
            request_attempts += exc.attempts
            stopped = "rate_limited" if exc.rate_limited else "provider_error"
            failure_detail = str(exc)
            print(f"ERROR: {failure_detail}", file=sys.stderr)
            break
        request_attempts += attempts
        ok = score(item, parsed["content"])
        passed += int(ok)
        input_tokens += parsed["prompt_tokens"]
        output_tokens += parsed["completion_tokens"]
        reasoning_tokens += parsed["reasoning_tokens"]
        reasoning_chars += parsed["reasoning_chars"]
        total_latency_ms += parsed["latency_ms"]
        results.append(
            {
                "id": item["id"],
                "category": item["category"],
                "passed": ok,
                "raw_answer": parsed["content"][:1000],
                "answer_chars": len(parsed["content"]),
                "expected": item["expect"],
                "finish_reason": parsed["finish_reason"],
                "reasoning_chars": parsed["reasoning_chars"],
                "reasoning_tokens": parsed["reasoning_tokens"],
                "latency_ms": parsed["latency_ms"],
            }
        )
        print(f"{item['id']}: {'PASS' if ok else 'FAIL'}")
        running_cost = compute_cost(input_tokens, output_tokens, price)
        if budget_cny > 0 and running_cost > budget_cny:
            stopped = "budget_exceeded"
            break

    total = len(results)
    accuracy = (passed / total) if total else 0.0
    cost_cny = compute_cost(input_tokens, output_tokens, price)
    report = {
        "model": model,
        "temperature": temperature,
        "max_tokens": max_tokens,
        "reasoning": {
            "style": reasoning.style,
            "enabled": reasoning.enabled,
            "effort": reasoning.effort,
        },
        "total": total,
        "planned_total": planned,
        "passed": passed,
        "accuracy": round(accuracy, 4),
        "prompt_tokens": input_tokens,
        "completion_tokens": output_tokens,
        "reasoning_tokens": reasoning_tokens,
        "reasoning_chars": reasoning_chars,
        "cost_cny": cost_cny,
        "budget_cny": budget_cny,
        "stopped": stopped,
        "request_attempts": request_attempts,
        "mean_latency_ms": (
            round(total_latency_ms / total, 3) if total else 0.0
        ),
        "price_table": price.as_dict(),
        "results": results,
    }
    if failure_detail is not None:
        report["error"] = failure_detail
    return report


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--suite", default="docs/benchmarks/probes.json")
    parser.add_argument("--model", default="deepseek-flash")
    parser.add_argument("--temperature", type=float, default=0.0)
    parser.add_argument("--max-items", type=int, default=0)
    parser.add_argument("--max-tokens", type=int, default=int(os.environ.get("BENCH_MAX_TOKENS", "64")))
    parser.add_argument("--reasoning-style", choices=REASONING_STYLES, default="none")
    parser.add_argument("--reasoning", action="store_true")
    parser.add_argument("--reasoning-effort", choices=REASONING_EFFORTS, default="high")
    parser.add_argument(
        "--input-price",
        type=float,
        default=float(os.environ.get("BENCH_INPUT_PRICE_CNY_PER_MTOK", str(DEFAULT_INPUT_PRICE_CNY_PER_MTOK))),
    )
    parser.add_argument(
        "--output-price",
        type=float,
        default=float(os.environ.get("BENCH_OUTPUT_PRICE_CNY_PER_MTOK", str(DEFAULT_OUTPUT_PRICE_CNY_PER_MTOK))),
    )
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
    reasoning = resolve_reasoning(args)
    price = PriceTable(input_cny_per_mtok=args.input_price, output_cny_per_mtok=args.output_price)
    policy = RetryPolicy(
        max_attempts=args.max_attempts,
        base_seconds=float(os.environ.get("BENCH_RETRY_BASE_SECONDS", "0.5")),
        cap_seconds=float(os.environ.get("BENCH_RETRY_CAP_SECONDS", "8")),
        budget_seconds=args.retry_budget_seconds,
        timeout_seconds=float(os.environ.get("BENCH_TIMEOUT_SECONDS", "90")),
        min_interval_seconds=args.min_interval_ms / 1000.0,
    )
    pacer = RequestPacer(policy.min_interval_seconds)
    client = ProviderClient(base_url, api_key, policy, pacer)

    suite_path = pathlib.Path(args.suite)
    suite = json.loads(suite_path.read_text(encoding="utf-8"))
    items = suite["items"]
    if args.max_items > 0:
        items = items[: args.max_items]
    planned_total = len(items)

    arm = run_arm(
        client,
        items,
        model=args.model,
        temperature=args.temperature,
        max_tokens=args.max_tokens,
        reasoning=reasoning,
        price=price,
        budget_cny=args.budget_cny,
        planned_total=planned_total,
    )
    report = {
        "suite": suite.get("suite", str(suite_path)),
        "model": arm["model"],
        "temperature": arm["temperature"],
        "commit": os.environ.get("GITHUB_SHA", "local"),
        **{key: value for key, value in arm.items() if key not in ("model", "temperature")},
        "retry_policy": {
            "max_attempts": policy.max_attempts,
            "base_seconds": policy.base_seconds,
            "cap_seconds": policy.cap_seconds,
            "budget_seconds": policy.budget_seconds,
            "min_interval_ms": args.min_interval_ms,
        },
    }
    pathlib.Path(args.report).write_text(
        json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
    )

    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary:
        lines = [
            "## NovaDB benchmark suite run",
            "",
            f"- suite: `{report['suite']}`",
            f"- model: `{report['model']}` (temperature {report['temperature']}, "
            f"reasoning `{report['reasoning']['style']}` enabled={report['reasoning']['enabled']} "
            f"effort={report['reasoning']['effort']}, max_tokens {report['max_tokens']})",
            f"- accuracy: **{report['passed']}/{report['total']} ({report['accuracy']:.1%})**",
            f"- tokens: {report['prompt_tokens']} in / {report['completion_tokens']} out "
            f"(reasoning tokens {report['reasoning_tokens']}, reasoning chars {report['reasoning_chars']})",
            f"- provider attempts: {report['request_attempts']}",
            f"- estimated cost: CNY {report['cost_cny']:.6f} "
            f"(price table {report['price_table']['date']}, budget CNY {args.budget_cny:.2f})",
            *([f"- stopped: {report['stopped']}"] if report["stopped"] is not None else []),
            *([f"- error: {report['error']}"] if "error" in report else []),
            "",
            "| id | category | result |",
            "|---|---|---|",
        ]
        for row in report["results"]:
            lines.append(f"| {row['id']} | {row['category']} | {'PASS' if row['passed'] else 'FAIL'} |")
        pathlib.Path(summary).write_text("\n".join(lines) + "\n", encoding="utf-8")

    print(
        f"accuracy {report['passed']}/{report['total']} ({report['accuracy']:.1%}), "
        f"cost CNY {report['cost_cny']:.6f}, provider attempts {report['request_attempts']}, "
        f"reasoning tokens {report['reasoning_tokens']}"
    )
    if report["stopped"] == "budget_exceeded":
        print(
            f"ERROR: cost CNY {report['cost_cny']:.6f} exceeded budget CNY {args.budget_cny:.6f}",
            file=sys.stderr,
        )
        return 3
    if report["stopped"] in ("rate_limited", "provider_error"):
        return 4
    return 0 if report["total"] > 0 else 1


if __name__ == "__main__":
    sys.exit(main())
