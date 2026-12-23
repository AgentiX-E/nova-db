"""Unit tests for the deterministic retry, backoff and pacing policy."""

from __future__ import annotations

import io
import unittest
import urllib.error
import urllib.request
from email.message import Message

from retry_policy import (
    ProviderFailure,
    RequestPacer,
    RetryPolicy,
    backoff_seconds,
    parse_retry_after,
    request_with_retry,
)


class FakeResponse:
    def __init__(self, body: bytes = b"{}") -> None:
        self._body = body

    def read(self) -> bytes:
        return self._body

    def __enter__(self) -> "FakeResponse":
        return self

    def __exit__(self, *args: object) -> bool:
        return False


def http_error(status: int, body: bytes = b"slow down", headers: dict[str, str] | None = None) -> urllib.error.HTTPError:
    message = Message()
    for key, value in (headers or {}).items():
        message[key] = value
    return urllib.error.HTTPError("http://provider.test", status, "err", message, io.BytesIO(body))


def request_factory() -> urllib.request.Request:
    return urllib.request.Request("http://provider.test/chat", data=b"{}", method="POST")


class RetryPolicyValidationTests(unittest.TestCase):
    def test_rejects_invalid_configuration(self) -> None:
        for kwargs in (
            {"max_attempts": 0},
            {"base_seconds": 0},
            {"cap_seconds": 0},
            {"timeout_seconds": 0},
            {"budget_seconds": -1},
            {"min_interval_seconds": -0.1},
        ):
            with self.assertRaises(ValueError):
                RetryPolicy(**kwargs)


class RetryAfterTests(unittest.TestCase):
    def test_parses_seconds_and_dates(self) -> None:
        self.assertIsNone(parse_retry_after(None))
        self.assertIsNone(parse_retry_after("   "))
        self.assertIsNone(parse_retry_after("not-a-date"))
        self.assertIsNone(parse_retry_after("nan"))
        self.assertIsNone(parse_retry_after("inf"))
        self.assertEqual(parse_retry_after("2.5"), 2.5)
        self.assertEqual(parse_retry_after("-3"), 0.0)
        self.assertEqual(parse_retry_after("Wed, 21 Oct 2015 07:28:00 GMT", now=1445412480.0), 0.0)
        self.assertGreater(parse_retry_after("Wed, 21 Oct 2015 07:29:00 GMT", now=1445412480.0), 0.0)


class BackoffTests(unittest.TestCase):
    def test_honors_retry_after_and_bounds_jitter(self) -> None:
        policy = RetryPolicy(base_seconds=1.0, cap_seconds=5.0)
        self.assertEqual(backoff_seconds(0, policy, retry_after_seconds=7.0, rng=lambda: 0.0), 7.0)
        self.assertEqual(backoff_seconds(0, policy, rng=lambda: 0.0), 0.5)
        self.assertEqual(backoff_seconds(0, policy, rng=lambda: 1.0), 1.0)
        self.assertEqual(backoff_seconds(10, policy, rng=lambda: 1.0), 5.0)
        self.assertEqual(backoff_seconds(1, policy, rng=lambda: -5.0), 1.0)


class PacerTests(unittest.TestCase):
    def test_spaces_calls_using_injected_clock(self) -> None:
        now = [0.0]
        sleeps: list[float] = []

        def sleep(seconds: float) -> None:
            sleeps.append(seconds)
            now[0] += seconds

        pacer = RequestPacer(1.5, clock=lambda: now[0], sleep=sleep)
        pacer.wait()
        self.assertEqual(sleeps, [])
        now[0] += 0.5
        pacer.wait()
        self.assertEqual(sleeps, [1.0])
        now[0] += 2.0
        pacer.wait()
        self.assertEqual(sleeps, [1.0])

    def test_zero_interval_never_sleeps(self) -> None:
        sleeps: list[float] = []
        pacer = RequestPacer(0.0, clock=lambda: 0.0, sleep=sleeps.append)
        pacer.wait()
        pacer.wait()
        self.assertEqual(sleeps, [])


class RequestWithRetryTests(unittest.TestCase):
    def test_success_first_attempt_and_pacing(self) -> None:
        waits: list[float] = []
        pacer = RequestPacer(0.0, clock=lambda: 1.0)
        pacer.wait = lambda: waits.append(1.0)  # type: ignore[method-assign]
        calls = 0

        def opener(req: urllib.request.Request, timeout: float) -> FakeResponse:
            nonlocal calls
            calls += 1
            self.assertEqual(timeout, 3.0)
            return FakeResponse(b'{"ok":true}')

        body, attempts = request_with_retry(
            request_factory,
            RetryPolicy(timeout_seconds=3.0),
            opener=opener,
            pacer=pacer,
        )
        self.assertEqual(body, b'{"ok":true}')
        self.assertEqual(attempts, 1)
        self.assertEqual(calls, 1)
        self.assertEqual(waits, [1.0])

    def test_retries_429_with_retry_after_and_500_then_succeeds(self) -> None:
        responses: list[object] = [
            http_error(429, b"rate limit", {"Retry-After": "2"}),
            http_error(500, b"boom"),
            FakeResponse(b'{"ok":true}'),
        ]
        sleeps: list[float] = []
        now = [0.0]

        def opener(req: urllib.request.Request, timeout: float) -> FakeResponse:
            item = responses.pop(0)
            if isinstance(item, Exception):
                raise item
            return item  # type: ignore[return-value]

        def clock() -> float:
            return now[0]

        def sleep(seconds: float) -> None:
            sleeps.append(seconds)
            now[0] += seconds

        body, attempts = request_with_retry(
            request_factory,
            RetryPolicy(max_attempts=4, base_seconds=0.5, cap_seconds=1.0, budget_seconds=10.0),
            opener=opener,
            sleep=sleep,
            clock=clock,
            rng=lambda: 1.0,
        )
        self.assertEqual(body, b'{"ok":true}')
        self.assertEqual(attempts, 3)
        self.assertEqual(sleeps, [2.0, 1.0])

    def test_persistent_429_reports_rate_limited(self) -> None:
        sleeps: list[float] = []
        now = [0.0]

        def opener(req: urllib.request.Request, timeout: float) -> FakeResponse:
            raise http_error(429, b"too many", {"Retry-After": "0.5"})

        def sleep(seconds: float) -> None:
            sleeps.append(seconds)
            now[0] += seconds

        with self.assertRaises(ProviderFailure) as caught:
            request_with_retry(
                request_factory,
                RetryPolicy(max_attempts=2, budget_seconds=10.0),
                opener=opener,
                sleep=sleep,
                clock=lambda: now[0],
            )
        failure = caught.exception
        self.assertTrue(failure.rate_limited)
        self.assertEqual(failure.status, 429)
        self.assertEqual(failure.attempts, 2)
        self.assertEqual(failure.retry_after_seconds, 0.5)
        self.assertEqual(sleeps, [0.5])
        self.assertIn("HTTP 429", str(failure))

    def test_non_retriable_4xx_fails_without_sleeping(self) -> None:
        sleeps: list[float] = []

        def opener(req: urllib.request.Request, timeout: float) -> FakeResponse:
            raise http_error(400, b"bad request")

        with self.assertRaises(ProviderFailure) as caught:
            request_with_retry(
                request_factory,
                RetryPolicy(max_attempts=3),
                opener=opener,
                sleep=sleeps.append,
                clock=lambda: 0.0,
            )
        self.assertFalse(caught.exception.rate_limited)
        self.assertEqual(caught.exception.attempts, 1)
        self.assertEqual(sleeps, [])

    def test_retry_budget_stops_before_sleeping(self) -> None:
        sleeps: list[float] = []
        now = [0.0]

        def opener(req: urllib.request.Request, timeout: float) -> FakeResponse:
            raise http_error(503, b"busy")

        with self.assertRaises(ProviderFailure) as caught:
            request_with_retry(
                request_factory,
                RetryPolicy(max_attempts=5, base_seconds=5.0, cap_seconds=5.0, budget_seconds=1.0),
                opener=opener,
                sleep=sleeps.append,
                clock=lambda: now[0],
                rng=lambda: 1.0,
            )
        self.assertEqual(caught.exception.status, 503)
        self.assertEqual(caught.exception.attempts, 1)
        self.assertEqual(sleeps, [])

    def test_transport_failures_retry_then_fail(self) -> None:
        sleeps: list[float] = []
        now = [0.0]

        def sleep(seconds: float) -> None:
            sleeps.append(seconds)
            now[0] += seconds

        attempts = 0

        def opener(req: urllib.request.Request, timeout: float) -> FakeResponse:
            nonlocal attempts
            attempts += 1
            if attempts == 1:
                raise urllib.error.URLError("offline")
            return FakeResponse(b"ok")

        body, used = request_with_retry(
            request_factory,
            RetryPolicy(max_attempts=2, base_seconds=0.25, cap_seconds=0.25, budget_seconds=5.0),
            opener=opener,
            sleep=sleep,
            clock=lambda: now[0],
            rng=lambda: 1.0,
        )
        self.assertEqual(body, b"ok")
        self.assertEqual(used, 2)
        self.assertEqual(sleeps, [0.25])

        def broken(req: urllib.request.Request, timeout: float) -> FakeResponse:
            raise TimeoutError("timed out")

        with self.assertRaises(ProviderFailure) as caught:
            request_with_retry(
                request_factory,
                RetryPolicy(max_attempts=2, base_seconds=0.25, cap_seconds=0.25, budget_seconds=5.0),
                opener=broken,
                sleep=lambda seconds: None,
                clock=lambda: 0.0,
                rng=lambda: 1.0,
            )
        self.assertFalse(caught.exception.rate_limited)
        self.assertEqual(caught.exception.attempts, 2)


if __name__ == "__main__":
    unittest.main()
