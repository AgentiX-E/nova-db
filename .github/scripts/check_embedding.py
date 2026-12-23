#!/usr/bin/env python3
"""Single-call embedding provider check for the NovaDB benchmark workflow.

Records the returned vector dimension. HTTP 429 responses are treated as provider
rate limiting: the call is retried with bounded backoff and `Retry-After` support,
and only a persistently rate-limited or malformed call is reported as a failure.
"""

from __future__ import annotations

import json
import os
import pathlib
import sys
import urllib.request

from retry_policy import ProviderFailure, RequestPacer, RetryPolicy, request_with_retry

BASE_URL = os.environ.get("ZHIPU_BASE_URL", "https://open.bigmodel.cn/api/paas/v4")
MODEL = os.environ.get("ZHIPU_EMBEDDING_MODEL", "embedding-3")
PRICE_CNY_PER_MTOK = float(os.environ.get("ZHIPU_EMBEDDING_PRICE_CNY_PER_MTOK", "0.5"))
PRICE_TABLE_DATE = "2026-12"
REPORT = "embedding-report.json"


def env_float(name: str, default: float) -> float:
    raw = os.environ.get(name)
    return default if raw is None or not raw.strip() else float(raw)


def env_int(name: str, default: int) -> int:
    raw = os.environ.get(name)
    return default if raw is None or not raw.strip() else int(raw)


def build_policy() -> RetryPolicy:
    return RetryPolicy(
        max_attempts=env_int("ZHIPU_MAX_ATTEMPTS", 5),
        base_seconds=env_float("ZHIPU_RETRY_BASE_SECONDS", 0.5),
        cap_seconds=env_float("ZHIPU_RETRY_CAP_SECONDS", 8.0),
        budget_seconds=env_float("ZHIPU_RETRY_BUDGET_SECONDS", 60.0),
        timeout_seconds=env_float("ZHIPU_TIMEOUT_SECONDS", 60.0),
        min_interval_seconds=env_float("ZHIPU_MIN_INTERVAL_MS", 0.0) / 1000.0,
    )


def write_report(status: str, **extra: object) -> None:
    report = {"model": MODEL, "status": status, **extra}
    pathlib.Path(REPORT).write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")


def main() -> int:
    api_key = os.environ.get("ZHIPU_API_KEY", "").strip()
    if not api_key:
        print("ZHIPU_API_KEY is not configured; embedding check skipped")
        write_report("not_configured")
        return 0

    payload = json.dumps({"model": MODEL, "input": ["nova-db embedding health probe"]}).encode("utf-8")

    def build_request() -> urllib.request.Request:
        request = urllib.request.Request(
            BASE_URL.rstrip("/") + "/embeddings",
            data=payload,
            method="POST",
        )
        request.add_header("Content-Type", "application/json")
        request.add_header("Authorization", f"Bearer {api_key}")
        return request

    policy = build_policy()
    pacer = RequestPacer(policy.min_interval_seconds)
    try:
        raw, attempts = request_with_retry(build_request, policy, pacer=pacer)
        data = json.loads(raw.decode("utf-8"))
    except ProviderFailure as exc:
        if exc.rate_limited:
            retry_after = None if exc.retry_after_seconds is None else round(exc.retry_after_seconds, 3)
            print(
                f"::error::embedding provider rate limited after {exc.attempts} attempt(s) "
                f"(HTTP {exc.status}): {exc.detail}",
                file=sys.stderr,
            )
            extra = {
                "http_status": exc.status,
                "attempts": exc.attempts,
                "detail": exc.detail,
            }
            if retry_after is not None:
                extra["retry_after_seconds"] = retry_after
            write_report("rate_limited", **extra)
            return 1
        print(f"ERROR: {exc}", file=sys.stderr)
        extra = {"attempts": exc.attempts, "detail": exc.detail or str(exc)}
        if exc.status is not None:
            extra["http_status"] = exc.status
        write_report("error", **extra)
        return 1
    except (json.JSONDecodeError, UnicodeDecodeError) as exc:
        print(f"ERROR: unexpected embedding response: {exc}", file=sys.stderr)
        write_report("error", detail="malformed response")
        return 1

    try:
        vector = data["data"][0]["embedding"]
        dimension = len(vector)
    except (KeyError, IndexError, TypeError) as exc:
        print(f"ERROR: unexpected embedding response: {exc}", file=sys.stderr)
        write_report("error", detail="malformed response", attempts=attempts)
        return 1
    if dimension <= 0:
        print("ERROR: empty embedding vector", file=sys.stderr)
        write_report("error", detail="empty vector", attempts=attempts)
        return 1
    usage = data.get("usage") if isinstance(data, dict) else None
    raw_tokens = usage.get("total_tokens") if isinstance(usage, dict) else None
    tokens = raw_tokens if isinstance(raw_tokens, int) else None
    cost_cny = round(tokens / 1_000_000 * PRICE_CNY_PER_MTOK, 6) if tokens is not None else None
    write_report(
        "ok",
        dimension=dimension,
        total_tokens=tokens,
        cost_cny=cost_cny,
        attempts=attempts,
        price_table={"date": PRICE_TABLE_DATE, "cny_per_mtok": PRICE_CNY_PER_MTOK},
    )
    print(
        f"embedding ok: model={MODEL} dimension={dimension} tokens={tokens} "
        f"attempts={attempts} cost CNY {cost_cny}"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
