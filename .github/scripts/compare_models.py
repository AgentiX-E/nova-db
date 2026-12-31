#!/usr/bin/env python3
"""Paired weak/strong model comparison over one deterministic suite.

Runs two configurations (for example a non-reasoning weak model and the same or a
stronger model with reasoning enabled) over identical items, scores both against
the same references, and writes a comparison report: per-arm accuracy, tokens
(including reported reasoning tokens), latency and CNY cost, a per-category
breakdown, the paired outcome table and an exact McNemar two-sided p-value on
discordant pairs. A shared budget ceiling stops the comparison when exceeded and
keeps the partial report.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import pathlib
import sys
from dataclasses import dataclass

from retry_policy import RequestPacer, RetryPolicy
from run_benchmark import (
    DEFAULT_INPUT_PRICE_CNY_PER_MTOK,
    DEFAULT_OUTPUT_PRICE_CNY_PER_MTOK,
    ProviderClient,
    PriceTable,
    ReasoningConfig,
    run_arm,
)


@dataclass(frozen=True)
class ArmConfig:
    name: str
    model: str
    reasoning: ReasoningConfig
    temperature: float | None
    max_tokens: int
    price: PriceTable

    def as_dict(self) -> dict:
        return {
            "name": self.name,
            "model": self.model,
            "reasoning": {
                "style": self.reasoning.style,
                "enabled": self.reasoning.enabled,
                "effort": self.reasoning.effort,
            },
            "temperature": self.temperature,
            "max_tokens": self.max_tokens,
            "price_table": self.price.as_dict(),
        }


def mcnemar_exact_p(weak_only: int, strong_only: int) -> float:
    """Two-sided exact McNemar p-value from the two discordant pair counts."""
    if weak_only < 0 or strong_only < 0:
        raise ValueError("discordant counts must be non-negative")
    total = weak_only + strong_only
    if total == 0:
        return 1.0
    tail = sum(math.comb(total, k) for k in range(0, min(weak_only, strong_only) + 1))
    return min(1.0, 2 * tail / (2**total))


def pair_outcomes(weak: dict, strong: dict) -> dict:
    """Compare paired per-item outcomes by item id."""
    weak_by_id = {row["id"]: row for row in weak["results"]}
    strong_by_id = {row["id"]: row for row in strong["results"]}
    shared = [item for item in weak["results"] if item["id"] in strong_by_id]
    both_pass = weak_only = strong_only = both_fail = 0
    for row in shared:
        weak_ok = bool(weak_by_id[row["id"]]["passed"])
        strong_ok = bool(strong_by_id[row["id"]]["passed"])
        if weak_ok and strong_ok:
            both_pass += 1
        elif weak_ok and not strong_ok:
            weak_only += 1
        elif strong_ok and not weak_ok:
            strong_only += 1
        else:
            both_fail += 1
    paired_total = len(shared)
    return {
        "total": paired_total,
        "both_pass": both_pass,
        "weak_only": weak_only,
        "strong_only": strong_only,
        "both_fail": both_fail,
        "weak_accuracy": round((both_pass + weak_only) / paired_total, 4) if paired_total else 0.0,
        "strong_accuracy": round((both_pass + strong_only) / paired_total, 4) if paired_total else 0.0,
        "accuracy_delta": round((strong_only - weak_only) / paired_total, 4) if paired_total else 0.0,
        "mcnemar_b": weak_only,
        "mcnemar_c": strong_only,
        "mcnemar_exact_p_two_sided": round(mcnemar_exact_p(weak_only, strong_only), 6),
    }


def category_breakdown(arm: dict) -> dict:
    categories: dict[str, dict] = {}
    for row in arm["results"]:
        bucket = categories.setdefault(row["category"], {"total": 0, "passed": 0})
        bucket["total"] += 1
        bucket["passed"] += int(bool(row["passed"]))
    return {
        name: {
            "total": counts["total"],
            "passed": counts["passed"],
            "accuracy": round(counts["passed"] / counts["total"], 4)
            if counts["total"]
            else 0.0,
        }
        for name, counts in sorted(categories.items())
    }


def arm_cost_metrics(arm: dict) -> dict:
    cost = arm["cost_cny"]
    passed = arm["passed"]
    return {
        "passed": passed,
        "accuracy": arm["accuracy"],
        "cost_cny": cost,
        "cost_per_correct_cny": round(cost / passed, 6) if passed else None,
    }


def compare_reports(weak: dict, strong: dict, *, suite_meta: dict, weak_cfg: ArmConfig, strong_cfg: ArmConfig, budget_cny: float, stopped: str | None) -> dict:
    weak_metrics = arm_cost_metrics(weak)
    strong_metrics = arm_cost_metrics(strong)
    cost_ratio = (
        round(strong["cost_cny"] / weak["cost_cny"], 4) if weak["cost_cny"] > 0 else None
    )
    cost_per_correct_ratio = None
    if weak_metrics["cost_per_correct_cny"] and strong_metrics["cost_per_correct_cny"]:
        cost_per_correct_ratio = round(
            strong_metrics["cost_per_correct_cny"] / weak_metrics["cost_per_correct_cny"], 4
        )
    return {
        "suite": suite_meta.get("suite"),
        "suite_sources": suite_meta.get("sources", []),
        "commit": os.environ.get("GITHUB_SHA", "local"),
        "config": {
            "weak": weak_cfg.as_dict(),
            "strong": strong_cfg.as_dict(),
            "budget_cny": budget_cny,
        },
        "weak": {
            **weak,
            **weak_metrics,
            "categories": category_breakdown(weak),
        },
        "strong": {
            **strong,
            **strong_metrics,
            "categories": category_breakdown(strong),
        },
        "paired": pair_outcomes(weak, strong),
        "cost_summary": {
            "weak_cost_cny": weak["cost_cny"],
            "strong_cost_cny": strong["cost_cny"],
            "total_cost_cny": round(weak["cost_cny"] + strong["cost_cny"], 6),
            "cost_ratio_strong_over_weak": cost_ratio,
            "cost_per_correct_ratio_strong_over_weak": cost_per_correct_ratio,
        },
        "stopped": stopped,
    }


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser()
    parser.add_argument("--suite", default="docs/benchmarks/reasoning-suite.json")
    parser.add_argument("--max-items", type=int, default=0)
    parser.add_argument("--budget-cny", type=float, default=float(os.environ.get("BENCH_BUDGET_CNY", "5.0")))
    parser.add_argument("--report", default="compare-report.json")

    parser.add_argument("--weak-model", default="deepseek-flash")
    parser.add_argument("--weak-reasoning-style", choices=("none", "generic", "deepseek"), default="deepseek")
    parser.add_argument("--weak-reasoning", action="store_true")
    parser.add_argument("--weak-reasoning-effort", choices=("low", "high", "max"), default="high")
    parser.add_argument("--weak-temperature", type=float, default=0.0)
    parser.add_argument("--weak-max-tokens", type=int, default=2048)
    parser.add_argument("--weak-input-price", type=float, default=DEFAULT_INPUT_PRICE_CNY_PER_MTOK)
    parser.add_argument("--weak-output-price", type=float, default=DEFAULT_OUTPUT_PRICE_CNY_PER_MTOK)

    parser.add_argument("--strong-model", default="deepseek-flash")
    parser.add_argument("--strong-reasoning-style", choices=("none", "generic", "deepseek"), default="deepseek")
    parser.add_argument("--strong-reasoning", action="store_true", default=True)
    parser.add_argument("--strong-reasoning-effort", choices=("low", "high", "max"), default="high")
    parser.add_argument("--strong-max-tokens", type=int, default=2048)
    parser.add_argument("--strong-input-price", type=float, default=DEFAULT_INPUT_PRICE_CNY_PER_MTOK)
    parser.add_argument("--strong-output-price", type=float, default=DEFAULT_OUTPUT_PRICE_CNY_PER_MTOK)

    parser.add_argument("--max-attempts", type=int, default=int(os.environ.get("BENCH_MAX_ATTEMPTS", "5")))
    parser.add_argument("--min-interval-ms", type=float, default=float(os.environ.get("BENCH_MIN_INTERVAL_MS", "250")))
    parser.add_argument(
        "--retry-budget-seconds",
        type=float,
        default=float(os.environ.get("BENCH_RETRY_BUDGET_SECONDS", "60")),
    )
    return parser


def write_summary(report: dict) -> None:
    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if not summary:
        return
    weak = report["weak"]
    strong = report["strong"]
    paired = report["paired"]
    lines = [
        "## Paired weak/strong comparison",
        "",
        f"- suite: `{report['suite']}`",
        f"- weak: `{weak['model']}` reasoning=`{weak['reasoning']['style']}` enabled={weak['reasoning']['enabled']} "
        f"effort={weak['reasoning']['effort']} max_tokens={weak['max_tokens']}",
        f"- strong: `{strong['model']}` reasoning=`{strong['reasoning']['style']}` enabled={strong['reasoning']['enabled']} "
        f"effort={strong['reasoning']['effort']} max_tokens={strong['max_tokens']}",
        "",
        "| arm | accuracy | passed/total | prompt tokens | completion tokens | reasoning tokens | cost CNY | cost per correct CNY | mean latency ms |",
        "|---|---|---|---|---|---|---|---|---|",
        f"| weak | {weak['accuracy']:.1%} | {weak['passed']}/{weak['total']} | {weak['prompt_tokens']} | "
        f"{weak['completion_tokens']} | {weak['reasoning_tokens']} | {weak['cost_cny']:.6f} | "
        f"{weak['cost_per_correct_cny']} | {weak['mean_latency_ms']} |",
        f"| strong | {strong['accuracy']:.1%} | {strong['passed']}/{strong['total']} | {strong['prompt_tokens']} | "
        f"{strong['completion_tokens']} | {strong['reasoning_tokens']} | {strong['cost_cny']:.6f} | "
        f"{strong['cost_per_correct_cny']} | {strong['mean_latency_ms']} |",
        "",
        f"- paired: both_pass={paired['both_pass']}, weak_only={paired['weak_only']}, "
        f"strong_only={paired['strong_only']}, both_fail={paired['both_fail']}, "
        f"accuracy_delta={paired['accuracy_delta']:+.2%}, exact McNemar p={paired['mcnemar_exact_p_two_sided']}",
        f"- cost: total CNY {report['cost_summary']['total_cost_cny']:.6f}, "
        f"strong/weak ratio {report['cost_summary']['cost_ratio_strong_over_weak']}",
        *([f"- stopped: {report['stopped']}"] if report["stopped"] else []),
    ]
    pathlib.Path(summary).write_text("\n".join(lines) + "\n", encoding="utf-8")


def main() -> int:
    parser = build_parser()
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
    if not items:
        print("ERROR: suite has no items", file=sys.stderr)
        return 1

    weak_cfg = ArmConfig(
        name="weak",
        model=args.weak_model,
        reasoning=ReasoningConfig(
            style=args.weak_reasoning_style,
            enabled=bool(args.weak_reasoning),
            effort=args.weak_reasoning_effort if args.weak_reasoning else None,
        ),
        temperature=args.weak_temperature,
        max_tokens=args.weak_max_tokens,
        price=PriceTable(
            input_cny_per_mtok=args.weak_input_price,
            output_cny_per_mtok=args.weak_output_price,
        ),
    )
    strong_cfg = ArmConfig(
        name="strong",
        model=args.strong_model,
        reasoning=ReasoningConfig(
            style=args.strong_reasoning_style,
            enabled=bool(args.strong_reasoning),
            effort=args.strong_reasoning_effort if args.strong_reasoning else None,
        ),
        temperature=None,
        max_tokens=args.strong_max_tokens,
        price=PriceTable(
            input_cny_per_mtok=args.strong_input_price,
            output_cny_per_mtok=args.strong_output_price,
        ),
    )
    policy = RetryPolicy(
        max_attempts=args.max_attempts,
        base_seconds=float(os.environ.get("BENCH_RETRY_BASE_SECONDS", "0.5")),
        cap_seconds=float(os.environ.get("BENCH_RETRY_CAP_SECONDS", "8")),
        budget_seconds=args.retry_budget_seconds,
        timeout_seconds=float(os.environ.get("BENCH_TIMEOUT_SECONDS", "120")),
        min_interval_seconds=args.min_interval_ms / 1000.0,
    )
    pacer = RequestPacer(policy.min_interval_seconds)
    client = ProviderClient(base_url, api_key, policy, pacer)

    budget = args.budget_cny
    weak = run_arm(
        client,
        items,
        model=weak_cfg.model,
        temperature=weak_cfg.temperature,
        max_tokens=weak_cfg.max_tokens,
        reasoning=weak_cfg.reasoning,
        price=weak_cfg.price,
        budget_cny=budget,
        planned_total=len(items),
    )
    stopped = weak["stopped"]
    remaining = budget - weak["cost_cny"] if budget > 0 else 0.0
    if stopped is None:
        strong = run_arm(
            client,
            items,
            model=strong_cfg.model,
            temperature=strong_cfg.temperature,
            max_tokens=strong_cfg.max_tokens,
            reasoning=strong_cfg.reasoning,
            price=strong_cfg.price,
            budget_cny=remaining,
            planned_total=len(items),
        )
        stopped = strong["stopped"]
    else:
        strong = run_arm(
            client,
            [],
            model=strong_cfg.model,
            temperature=strong_cfg.temperature,
            max_tokens=strong_cfg.max_tokens,
            reasoning=strong_cfg.reasoning,
            price=strong_cfg.price,
            budget_cny=remaining,
            planned_total=len(items),
        )
        strong["stopped"] = "skipped_after_weak_stop"

    report = compare_reports(
        weak,
        strong,
        suite_meta=suite,
        weak_cfg=weak_cfg,
        strong_cfg=strong_cfg,
        budget_cny=budget,
        stopped=stopped,
    )
    pathlib.Path(args.report).write_text(
        json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
    )
    write_summary(report)
    print(
        f"weak {weak['passed']}/{weak['total']} ({weak['accuracy']:.1%}) CNY {weak['cost_cny']:.6f} | "
        f"strong {strong['passed']}/{strong['total']} ({strong['accuracy']:.1%}) CNY {strong['cost_cny']:.6f} | "
        f"delta {report['paired']['accuracy_delta']:+.2%} p={report['paired']['mcnemar_exact_p_two_sided']}"
    )
    if stopped == "budget_exceeded":
        print("ERROR: comparison budget exceeded", file=sys.stderr)
        return 3
    if stopped in ("rate_limited", "provider_error"):
        return 4
    return 0


if __name__ == "__main__":
    sys.exit(main())
