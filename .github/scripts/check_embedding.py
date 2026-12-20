#!/usr/bin/env python3
"""Single-call embedding provider check for the NovaDB benchmark workflow.

Records the returned vector dimension. A quota response (HTTP 429) is
reported as a degraded status with a warning annotation rather than disguised
as success or as an infrastructure failure.
"""

from __future__ import annotations

import json
import os
import pathlib
import sys
import urllib.error
import urllib.request

BASE_URL = os.environ.get("ZHIPU_BASE_URL", "https://open.bigmodel.cn/api/paas/v4")
MODEL = os.environ.get("ZHIPU_EMBEDDING_MODEL", "embedding-3")
REPORT = "embedding-report.json"


def write_report(status: str, **extra: object) -> None:
    report = {"model": MODEL, "status": status, **extra}
    pathlib.Path(REPORT).write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")


def main() -> int:
    api_key = os.environ.get("ZHIPU_API_KEY", "").strip()
    if not api_key:
        print("ZHIPU_API_KEY is not configured; embedding check skipped")
        write_report("not_configured")
        return 0

    payload = {"model": MODEL, "input": ["nova-db embedding health probe"]}
    req = urllib.request.Request(
        BASE_URL.rstrip("/") + "/embeddings",
        data=json.dumps(payload).encode("utf-8"),
        method="POST",
    )
    req.add_header("Content-Type", "application/json")
    req.add_header("Authorization", f"Bearer {api_key}")
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            data = json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", errors="replace")[:300]
        if exc.code == 429:
            print("::warning::embedding provider quota exhausted (HTTP 429); recorded as degraded")
            write_report("quota_exhausted", http_status=429, detail=detail)
            return 0
        print(f"ERROR: embedding provider returned HTTP {exc.code}: {detail}", file=sys.stderr)
        write_report("error", http_status=exc.code, detail=detail)
        return 1
    except (urllib.error.URLError, TimeoutError, json.JSONDecodeError) as exc:
        print(f"ERROR: embedding provider call failed: {exc}", file=sys.stderr)
        write_report("error", detail=str(exc))
        return 1

    try:
        vector = data["data"][0]["embedding"]
        dimension = len(vector)
    except (KeyError, IndexError, TypeError) as exc:
        print(f"ERROR: unexpected embedding response: {exc}", file=sys.stderr)
        write_report("error", detail="malformed response")
        return 1
    if dimension <= 0:
        print("ERROR: empty embedding vector", file=sys.stderr)
        write_report("error", detail="empty vector")
        return 1
    write_report("ok", dimension=dimension)
    print(f"embedding ok: model={MODEL} dimension={dimension}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
