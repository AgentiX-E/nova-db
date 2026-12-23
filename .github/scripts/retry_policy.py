"""Shared HTTP retry, backoff and pacing policy for NovaDB benchmark scripts.

Provider rate limits (HTTP 429) are transient throttling signals, not proof of an
exhausted balance. The policy retries rate-limited and server-error responses with
exponential backoff plus bounded jitter, honors `Retry-After` (delta-seconds or an
HTTP date), and keeps every call inside a bounded retry budget. Optional pacing
space successive provider calls apart to avoid triggering the limiter in the first
place. Tests use deterministic clocks, sleepers and random sources.
"""

from __future__ import annotations

import email.utils
import random
import time
import urllib.error
import urllib.request
from dataclasses import dataclass
from typing import Callable

RETRIABLE_STATUSES = frozenset({429, 500, 502, 503, 504})


class ProviderFailure(RuntimeError):
    """A provider call that failed after exhausting retries or hit a fatal status."""

    def __init__(
        self,
        message: str,
        *,
        attempts: int,
        status: int | None = None,
        retry_after_seconds: float | None = None,
        rate_limited: bool = False,
        detail: str = "",
    ) -> None:
        super().__init__(message)
        self.attempts = attempts
        self.status = status
        self.retry_after_seconds = retry_after_seconds
        self.rate_limited = rate_limited
        self.detail = detail


@dataclass(frozen=True)
class RetryPolicy:
    """Bounded retry and pacing configuration for provider HTTP requests."""

    max_attempts: int = 5
    base_seconds: float = 0.5
    cap_seconds: float = 8.0
    budget_seconds: float = 60.0
    timeout_seconds: float = 90.0
    min_interval_seconds: float = 0.0

    def __post_init__(self) -> None:
        if self.max_attempts < 1:
            raise ValueError("max_attempts must be at least 1")
        if self.base_seconds <= 0 or self.cap_seconds <= 0:
            raise ValueError("backoff base and cap must be positive")
        if self.budget_seconds < 0 or self.timeout_seconds <= 0 or self.min_interval_seconds < 0:
            raise ValueError("timeout must be positive and budget/interval non-negative")


def parse_retry_after(value: str | None, now: float | None = None) -> float | None:
    """Parse an HTTP `Retry-After` header into a non-negative delay in seconds."""
    if value is None:
        return None
    trimmed = value.strip()
    if not trimmed:
        return None
    try:
        seconds = float(trimmed)
    except ValueError:
        try:
            parsed = email.utils.parsedate_to_datetime(trimmed)
        except (TypeError, ValueError, OverflowError):
            return None
        if parsed is None:
            return None
        reference = time.time() if now is None else now
        return max(0.0, parsed.timestamp() - reference)
    if seconds != seconds or seconds in (float("inf"), float("-inf")):
        return None
    return max(0.0, seconds)


def backoff_seconds(
    attempt: int,
    policy: RetryPolicy,
    *,
    retry_after_seconds: float | None = None,
    rng: Callable[[], float] = random.random,
) -> float:
    """Delay before retry `attempt` (0-based): honor `Retry-After`, else capped jittered backoff."""
    if retry_after_seconds is not None:
        return max(0.0, retry_after_seconds)
    raw = min(policy.cap_seconds, policy.base_seconds * (2**attempt))
    # Decorrelated full jitter in [raw/2, raw] avoids synchronized retries while bounding delay.
    return raw / 2 + raw / 2 * max(0.0, min(1.0, rng()))


class RequestPacer:
    """Enforce a minimum interval between successive provider requests."""

    def __init__(
        self,
        min_interval_seconds: float,
        *,
        clock: Callable[[], float] = time.monotonic,
        sleep: Callable[[float], None] = time.sleep,
    ) -> None:
        self.min_interval_seconds = max(0.0, min_interval_seconds)
        self._clock = clock
        self._sleep = sleep
        self._last: float | None = None

    def wait(self) -> None:
        if self.min_interval_seconds <= 0:
            self._last = self._clock()
            return
        now = self._clock()
        if self._last is not None:
            remaining = self.min_interval_seconds - (now - self._last)
            if remaining > 0:
                self._sleep(remaining)
                now = self._clock()
        self._last = now


def request_with_retry(
    build_request: Callable[[], urllib.request.Request],
    policy: RetryPolicy,
    *,
    opener: Callable[[urllib.request.Request, float], object] | None = None,
    sleep: Callable[[float], None] = time.sleep,
    clock: Callable[[], float] = time.monotonic,
    rng: Callable[[], float] = random.random,
    pacer: RequestPacer | None = None,
) -> tuple[bytes, int]:
    """Perform one HTTP request with bounded retries. Returns `(body, attempts)`."""
    started = clock()
    attempts = 0
    while True:
        attempts += 1
        if pacer is not None:
            pacer.wait()
        request = build_request()
        try:
            if opener is None:
                response = urllib.request.urlopen(request, timeout=policy.timeout_seconds)
            else:
                response = opener(request, policy.timeout_seconds)  # type: ignore[assignment]
            with response as stream:  # type: ignore[attr-defined]
                body = stream.read()
            return body, attempts
        except urllib.error.HTTPError as exc:
            status = int(exc.code)
            try:
                detail = exc.read().decode("utf-8", errors="replace")[:300]
            except Exception:  # pragma: no cover - defensive read of a broken stream
                detail = ""
            retry_after = parse_retry_after(exc.headers.get("Retry-After") if exc.headers else None)
            failure = ProviderFailure(
                f"provider returned HTTP {status}" + (f": {detail}" if detail else ""),
                attempts=attempts,
                status=status,
                retry_after_seconds=retry_after,
                rate_limited=status == 429,
                detail=detail,
            )
            if status not in RETRIABLE_STATUSES or attempts >= policy.max_attempts:
                raise failure from exc
            delay = backoff_seconds(attempts - 1, policy, retry_after_seconds=retry_after, rng=rng)
            if clock() - started + delay > policy.budget_seconds:
                raise failure from exc
            sleep(delay)
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            failure = ProviderFailure(
                f"provider transport failure: {exc}",
                attempts=attempts,
                detail=str(exc),
            )
            if attempts >= policy.max_attempts:
                raise failure from exc
            delay = backoff_seconds(attempts - 1, policy, rng=rng)
            if clock() - started + delay > policy.budget_seconds:
                raise failure from exc
            sleep(delay)
