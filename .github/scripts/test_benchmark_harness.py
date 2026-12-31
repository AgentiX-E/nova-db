"""Real-HTTP tests for the reasoning-aware benchmark harness and paired comparison."""

from __future__ import annotations

import json
import os
import pathlib
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

SCRIPTS = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPTS))

from compare_models import (  # noqa: E402
    ArmConfig,
    compare_reports,
    mcnemar_exact_p,
    pair_outcomes,
)
from retry_policy import RequestPacer, RetryPolicy  # noqa: E402
from run_benchmark import (  # noqa: E402
    PriceTable,
    ProviderClient,
    ReasoningConfig,
    build_payload,
    compute_cost,
    normalize,
    parse_provider_response,
    run_arm,
    score,
)

ITEMS = [
    {"id": "q1", "category": "arith", "prompt": "Q1", "expect": 1, "match": "numeric"},
    {"id": "q2", "category": "logic", "prompt": "Q2", "expect": 2, "match": "numeric"},
    {"id": "q3", "category": "logic", "prompt": "Q3", "expect": 3, "match": "numeric"},
]


def make_handler():
    state = {"requests": []}

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):  # silence test output
            return

        def do_POST(self):
            length = int(self.headers.get("Content-Length", "0"))
            body = json.loads(self.rfile.read(length).decode("utf-8"))
            state["requests"].append(body)
            if body.get("model") == "fail-model":
                payload = {"error": {"message": "bad model"}}
                self.send_response(400)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps(payload).encode())
                return
            prompt = body["messages"][0]["content"]
            strong = "reasoning_effort" in body or body.get("thinking", {}).get("type") == "enabled"
            answers = {"Q1": "1", "Q2": "2", "Q3": "3"} if strong else {"Q1": "1", "Q2": "wrong", "Q3": "3"}
            usage = {
                "prompt_tokens": 10,
                "completion_tokens": 30 if strong else 20,
            }
            if strong:
                usage["completion_tokens_details"] = {"reasoning_tokens": 15}
            message = {"role": "assistant", "content": answers.get(prompt, "")}
            if strong:
                message["reasoning_content"] = "thinking about it"
            payload = {
                "choices": [{"message": message, "finish_reason": "stop"}],
                "usage": usage,
            }
            raw = json.dumps(payload).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

    return Handler, state


class StubProvider:
    def __enter__(self):
        handler, state = make_handler()
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        host, port = self.server.server_address[:2]
        self.url = f"http://{host}:{port}"
        self.requests = state["requests"]
        return self

    def __exit__(self, *exc):
        self.server.shutdown()
        self.server.server_close()
        return False


def client_for(url: str, api_key: str = "test-key") -> ProviderClient:
    policy = RetryPolicy(max_attempts=1, base_seconds=0.01, cap_seconds=0.02, budget_seconds=1.0, timeout_seconds=5.0)
    return ProviderClient(url, api_key, policy, RequestPacer(0.0))


class PayloadContractTests(unittest.TestCase):
    def test_deepseek_weak_disables_thinking_and_keeps_temperature(self):
        payload = build_payload("deepseek-flash", "hi", 0.0, 64, ReasoningConfig("deepseek", False, None))
        self.assertEqual(payload["thinking"], {"type": "disabled"})
        self.assertEqual(payload["temperature"], 0.0)
        self.assertNotIn("reasoning_effort", payload)
        self.assertEqual(payload["max_tokens"], 64)
        self.assertFalse(payload["stream"])

    def test_deepseek_strong_enables_thinking_effort_and_omits_temperature(self):
        payload = build_payload(
            "deepseek-flash", "hi", 0.0, 2048, ReasoningConfig("deepseek", True, "high")
        )
        self.assertEqual(payload["thinking"], {"type": "enabled"})
        self.assertEqual(payload["reasoning_effort"], "high")
        self.assertNotIn("temperature", payload)
        self.assertEqual(payload["max_tokens"], 2048)

    def test_generic_and_none_styles(self):
        generic = build_payload("m", "hi", 0.3, 128, ReasoningConfig("generic", True, "max"))
        self.assertEqual(generic["reasoning_effort"], "max")
        self.assertNotIn("temperature", generic)
        self.assertNotIn("thinking", generic)
        plain = build_payload("m", "hi", 0.7, 64, ReasoningConfig("none", False, None))
        self.assertEqual(plain["temperature"], 0.7)
        self.assertNotIn("thinking", plain)
        self.assertNotIn("reasoning_effort", plain)

    def test_rejects_invalid_configuration(self):
        with self.assertRaises(ValueError):
            ReasoningConfig("unknown", False, None)
        with self.assertRaises(ValueError):
            ReasoningConfig("deepseek", True, None)
        with self.assertRaises(ValueError):
            ReasoningConfig("deepseek", True, "medium")
        with self.assertRaises(ValueError):
            ReasoningConfig("none", True, "high")
        with self.assertRaises(ValueError):
            build_payload("m", "hi", 0.0, 0, ReasoningConfig())


class ResponseParsingTests(unittest.TestCase):
    def test_parses_reasoning_tokens_and_content(self):
        parsed = parse_provider_response(
            {
                "choices": [
                    {
                        "message": {"content": "42", "reasoning_content": "chain"},
                        "finish_reason": "stop",
                    }
                ],
                "usage": {
                    "prompt_tokens": 11,
                    "completion_tokens": 23,
                    "completion_tokens_details": {"reasoning_tokens": 9},
                },
            }
        )
        self.assertEqual(parsed["content"], "42")
        self.assertEqual(parsed["reasoning_chars"], 5)
        self.assertEqual(parsed["prompt_tokens"], 11)
        self.assertEqual(parsed["completion_tokens"], 23)
        self.assertEqual(parsed["reasoning_tokens"], 9)
        self.assertEqual(parsed["finish_reason"], "stop")

    def test_null_content_normalizes_and_missing_details_default_to_zero(self):
        parsed = parse_provider_response(
            {"choices": [{"message": {"content": None}, "finish_reason": None}], "usage": {}}
        )
        self.assertEqual(parsed["content"], "")
        self.assertEqual(parsed["reasoning_chars"], 0)
        self.assertEqual(parsed["reasoning_tokens"], 0)
        self.assertIsNone(parsed["finish_reason"])

    def test_rejects_malformed_payloads(self):
        for payload in (
            [],
            {"choices": []},
            {"choices": ["x"]},
            {"choices": [{"message": "x"}]},
            {"choices": [{"message": {"content": 5}}]},
            {"choices": [{"message": {"content": "x", "reasoning_content": 7}}]},
            {"choices": [{"message": {"content": "x"}}], "usage": "bad"},
        ):
            with self.assertRaises((TypeError, ValueError)):
                parse_provider_response(payload)


class ScoringTests(unittest.TestCase):
    def test_numeric_first_and_last_with_thousands_separators(self):
        item = {"expect": 70000, "match": "numeric_last"}
        self.assertTrue(score(item, "The answer is $70,000."))
        self.assertTrue(score({"expect": 37, "match": "numeric_last"}, "37 stickers remain"))
        first = {"expect": 12, "match": "numeric"}
        self.assertTrue(score(first, "12"))
        self.assertFalse(score(first, "1 then 12"))
        self.assertFalse(score(item, "no number here"))
        self.assertFalse(score({"expect": 70000, "match": "numeric_last"}, "12"))
        self.assertTrue(score({"expect": 7, "match": "numeric_last"}, "values 3 and 7"))

    def test_word_json_and_normalization(self):
        self.assertTrue(score({"expect": "yes", "match": "word"}, "Yes."))
        self.assertTrue(score({"expect": "avon", "match": "word"}, '"avon"'))
        self.assertTrue(score({"expect": {"a": 1}, "match": "json"}, '```json\n{"a": 1}\n```'))
        self.assertFalse(score({"expect": {"a": 1}, "match": "json"}, "{bad"))
        self.assertEqual(normalize("  ```json\n[]\n```  "), "[]")
        with self.assertRaises(ValueError):
            score({"expect": 1, "match": "regex"}, "1")


class ClientAndArmTests(unittest.TestCase):
    def test_client_posts_contract_and_parses_response(self):
        with StubProvider() as stub:
            client = client_for(stub.url)
            result, attempts = client.chat(
                "deepseek-flash", "Q2", 0.0, 2048, ReasoningConfig("deepseek", True, "high")
            )
            self.assertEqual(attempts, 1)
            self.assertEqual(result["content"], "2")
            self.assertEqual(result["reasoning_tokens"], 15)
            self.assertEqual(result["reasoning_chars"], len("thinking about it"))
            self.assertGreaterEqual(result["latency_ms"], 0)
            sent = stub.requests[0]
            self.assertEqual(sent["thinking"], {"type": "enabled"})
            self.assertEqual(sent["reasoning_effort"], "high")
            self.assertNotIn("temperature", sent)

    def test_arm_scores_cost_budget_and_provider_error(self):
        price = PriceTable(input_cny_per_mtok=2.0, output_cny_per_mtok=8.0)
        with StubProvider() as stub:
            client = client_for(stub.url)
            arm = run_arm(
                client,
                ITEMS,
                model="deepseek-flash",
                temperature=0.0,
                max_tokens=64,
                reasoning=ReasoningConfig("deepseek", False, None),
                price=price,
                budget_cny=5.0,
            )
            self.assertEqual(arm["total"], 3)
            self.assertEqual(arm["passed"], 2)
            self.assertAlmostEqual(arm["accuracy"], 0.6667, places=4)
            self.assertEqual(arm["prompt_tokens"], 30)
            self.assertEqual(arm["completion_tokens"], 60)
            expected_cost = compute_cost(30, 60, price)
            self.assertEqual(arm["cost_cny"], expected_cost)
            self.assertEqual(arm["request_attempts"], 3)
            self.assertIsNone(arm["stopped"])
            limited = run_arm(
                client,
                ITEMS,
                model="deepseek-flash",
                temperature=0.0,
                max_tokens=64,
                reasoning=ReasoningConfig("deepseek", False, None),
                price=price,
                budget_cny=0.00001,
            )
            self.assertEqual(limited["stopped"], "budget_exceeded")
            self.assertEqual(limited["total"], 1)
            failed = run_arm(
                client,
                ITEMS,
                model="fail-model",
                temperature=0.0,
                max_tokens=64,
                reasoning=ReasoningConfig("deepseek", False, None),
                price=price,
                budget_cny=5.0,
            )
            self.assertEqual(failed["stopped"], "provider_error")
            self.assertEqual(failed["total"], 0)
            self.assertIn("error", failed)


class CompareTests(unittest.TestCase):
    def test_mcnemar_exact_and_pair_outcomes(self):
        self.assertEqual(mcnemar_exact_p(0, 0), 1.0)
        self.assertAlmostEqual(mcnemar_exact_p(0, 5), 0.0625, places=6)
        self.assertAlmostEqual(mcnemar_exact_p(1, 1), 1.0, places=6)
        self.assertAlmostEqual(mcnemar_exact_p(2, 6), 0.289062, places=5)
        with self.assertRaises(ValueError):
            mcnemar_exact_p(-1, 2)
        weak = {"results": [{"id": "a", "passed": True}, {"id": "b", "passed": False}, {"id": "c", "passed": True}, {"id": "d", "passed": False}]}
        strong = {"results": [{"id": "a", "passed": True}, {"id": "b", "passed": True}, {"id": "c", "passed": False}, {"id": "d", "passed": False}]}
        paired = pair_outcomes(weak, strong)
        self.assertEqual(
            (paired["both_pass"], paired["weak_only"], paired["strong_only"], paired["both_fail"]),
            (1, 1, 1, 1),
        )
        self.assertEqual(paired["accuracy_delta"], 0.0)
        self.assertEqual(paired["mcnemar_exact_p_two_sided"], 1.0)

    def test_compare_reports_end_to_end(self):
        price = PriceTable(input_cny_per_mtok=2.0, output_cny_per_mtok=8.0)
        with StubProvider() as stub:
            client = client_for(stub.url)
            weak_cfg = ArmConfig(
                "weak",
                "deepseek-flash",
                ReasoningConfig("deepseek", False, None),
                0.0,
                64,
                price,
            )
            strong_cfg = ArmConfig(
                "strong",
                "deepseek-flash",
                ReasoningConfig("deepseek", True, "high"),
                None,
                2048,
                price,
            )
            weak = run_arm(
                client,
                ITEMS,
                model=weak_cfg.model,
                temperature=weak_cfg.temperature,
                max_tokens=weak_cfg.max_tokens,
                reasoning=weak_cfg.reasoning,
                price=weak_cfg.price,
                budget_cny=5.0,
            )
            strong = run_arm(
                client,
                ITEMS,
                model=strong_cfg.model,
                temperature=strong_cfg.temperature,
                max_tokens=strong_cfg.max_tokens,
                reasoning=strong_cfg.reasoning,
                price=strong_cfg.price,
                budget_cny=5.0,
            )
            report = compare_reports(
                weak,
                strong,
                suite_meta={"suite": "test", "sources": [{"name": "x"}]},
                weak_cfg=weak_cfg,
                strong_cfg=strong_cfg,
                budget_cny=5.0,
                stopped=None,
            )
        self.assertEqual(report["weak"]["passed"], 2)
        self.assertEqual(report["strong"]["passed"], 3)
        self.assertEqual(report["paired"]["strong_only"], 1)
        self.assertEqual(report["paired"]["weak_only"], 0)
        self.assertEqual(report["paired"]["accuracy_delta"], 0.3333)
        self.assertEqual(report["strong"]["reasoning_tokens"], 45)
        self.assertEqual(report["weak"]["categories"]["logic"], {"total": 2, "passed": 1, "accuracy": 0.5})
        self.assertAlmostEqual(
            report["cost_summary"]["total_cost_cny"],
            round(report["weak"]["cost_cny"] + report["strong"]["cost_cny"], 6),
            places=6,
        )
        self.assertGreater(report["cost_summary"]["cost_ratio_strong_over_weak"], 1.0)

    def test_compare_cli_writes_report_and_summary(self):
        with StubProvider() as stub, tempfile.TemporaryDirectory() as tmp:
            suite = pathlib.Path(tmp) / "suite.json"
            suite.write_text(json.dumps({"suite": "unit", "items": ITEMS}), encoding="utf-8")
            report_path = pathlib.Path(tmp) / "compare.json"
            summary_path = pathlib.Path(tmp) / "summary.md"
            env = {
                **os.environ,
                "DEEPSEEK_API_KEY": "test-key",
                "DEEPSEEK_BASE_URL": stub.url,
                "GITHUB_STEP_SUMMARY": str(summary_path),
            }
            run = subprocess.run(
                [
                    sys.executable,
                    str(SCRIPTS / "compare_models.py"),
                    "--suite",
                    str(suite),
                    "--report",
                    str(report_path),
                    "--min-interval-ms",
                    "0",
                ],
                env=env,
                capture_output=True,
                text=True,
                timeout=30,
            )
            self.assertEqual(run.returncode, 0, run.stderr)
            report = json.loads(report_path.read_text(encoding="utf-8"))
            self.assertEqual(report["paired"]["strong_only"], 1)
            self.assertIn("Paired weak/strong comparison", summary_path.read_text(encoding="utf-8"))
            self.assertIn("delta +33.33%", run.stdout)
            missing = subprocess.run(
                [sys.executable, str(SCRIPTS / "compare_models.py"), "--suite", str(suite)],
                env={key: value for key, value in env.items() if key != "DEEPSEEK_API_KEY"},
                capture_output=True,
                text=True,
                timeout=30,
            )
            self.assertEqual(missing.returncode, 2)

    def test_run_benchmark_cli_path(self):
        with StubProvider() as stub, tempfile.TemporaryDirectory() as tmp:
            suite = pathlib.Path(tmp) / "suite.json"
            suite.write_text(json.dumps({"suite": "unit", "items": ITEMS}), encoding="utf-8")
            report_path = pathlib.Path(tmp) / "report.json"
            summary_path = pathlib.Path(tmp) / "summary.md"
            env = {
                **os.environ,
                "DEEPSEEK_API_KEY": "test-key",
                "DEEPSEEK_BASE_URL": stub.url,
                "GITHUB_STEP_SUMMARY": str(summary_path),
                "GITHUB_SHA": "deadbeef",
            }
            run = subprocess.run(
                [
                    sys.executable,
                    str(SCRIPTS / "run_benchmark.py"),
                    "--suite",
                    str(suite),
                    "--model",
                    "deepseek-flash",
                    "--reasoning-style",
                    "deepseek",
                    "--reasoning",
                    "--reasoning-effort",
                    "high",
                    "--max-tokens",
                    "512",
                    "--max-items",
                    "2",
                    "--min-interval-ms",
                    "0",
                    "--report",
                    str(report_path),
                ],
                env=env,
                capture_output=True,
                text=True,
                timeout=30,
            )
            self.assertEqual(run.returncode, 0, run.stderr)
            report = json.loads(report_path.read_text(encoding="utf-8"))
            self.assertEqual(report["suite"], "unit")
            self.assertEqual(report["model"], "deepseek-flash")
            self.assertEqual(report["total"], 2)
            self.assertEqual(report["passed"], 2)
            self.assertEqual(report["commit"], "deadbeef")
            self.assertEqual(report["reasoning"], {"style": "deepseek", "enabled": True, "effort": "high"})
            self.assertEqual(report["max_tokens"], 512)
            self.assertEqual(report["reasoning_tokens"], 30)
            self.assertEqual(report["price_table"]["input_cny_per_mtok"], 2.0)
            self.assertIn("accuracy 2/2", run.stdout)
            self.assertIn("NovaDB benchmark suite run", summary_path.read_text(encoding="utf-8"))


if __name__ == "__main__":
    unittest.main()
