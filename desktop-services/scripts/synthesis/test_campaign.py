"""Campaign batch: order, statuses, fingerprints, trace evidence and independent reruns."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import campaign

SCRIPT = Path(__file__).resolve().parent / "campaign.py"
SCRATCH = Path(__file__).resolve().parents[3] / "_workspace" / "tmp" / "wp-03-tests"
TASK = {"start_mm": [-80, 0], "target_mm": [80, 0]}

PIVOT = {"task": TASK}
BLIND = {"task": TASK, "world": {"blind": True}}
EXHAUSTED = {"task": TASK, "resources": {"hinges": 1, "stroke_mm": 0, "grip_forces_n": [1]},
             "world": {"friction_scale": 0.22}}
RETRY = {"task": TASK, "resources": {"grip_forces_n": [1], "hinges": 2},
         "world": {"friction_scale": 0.334}}

# One batch covers normal, boundary and error rows: every later assertion reads this run.
LINES = [
    json.dumps({"key": "pivot", "input": PIVOT}),                      # 1
    json.dumps({"key": "blind", "input": BLIND}),                      # 2
    json.dumps({"key": "exhausted", "input": EXHAUSTED}),              # 3
    json.dumps({"key": "retry", "input": RETRY}),                      # 4
    json.dumps({"key": "pivot", "input": dict(PIVOT, stock={})}),      # 5 duplicate of line 1
    '{"key": "half", "input": {"task":',                               # 6 truncated JSON
    json.dumps({"key": "bad-number", "input": {"task": TASK, "resources": {"bar_mm": -1}}}),  # 7
    json.dumps({"key": "legacy", "input": dict(PIVOT, stock={})}),     # 8 refused envelope
    "[]",                                                              # 9 not an object
    "",                                                                # 10 blank
    json.dumps({"key": "no-input"}),                                   # 11
]
EXPECTED_LINES = [1, 2, 3, 4, 5, 6, 7, 8, 9, 11]


def case_file(directory, rows):
    path = Path(directory) / "cases.jsonl"
    path.write_text("\n".join(rows) + "\n", encoding="utf-8")
    return path


def setUpModule():
    SCRATCH.mkdir(parents=True, exist_ok=True)


def scratch():
    """Never delete another process's active campaign or evidence."""
    directory = tempfile.TemporaryDirectory(dir=SCRATCH)
    unittest.addModuleCleanup(directory.cleanup)
    return Path(directory.name)


def run_cli(*arguments):
    command = [sys.executable, "-I", "-B", str(SCRIPT)] + [str(item) for item in arguments]
    return subprocess.run(command, cwd=str(scratch()), capture_output=True, text=True)


class CampaignTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.emitted = []
        cls.records = campaign.run_cases(LINES, cls.emitted.append)

    def test_rows_run_in_order_and_bad_rows_do_not_stop_the_batch(self):
        self.assertEqual([record["line"] for record in self.records], EXPECTED_LINES)
        self.assertEqual([record["key"] for record in self.records],
                         ["pivot", "blind", "exhausted", "retry", "pivot", None, "bad-number",
                          "legacy", None, "no-input"])
        self.assertEqual([record["status"] for record in self.records],
                         ["ok", "ok", "ok", "ok", "invalid", "invalid", "invalid", "invalid",
                          "invalid", "invalid"])
        self.assertEqual(self.emitted, self.records)

    def test_domain_fail_and_unknown_are_ok(self):
        blind = self.records[1]["result"]
        self.assertEqual((blind["verdict"], blind["reason"]), ("unknown", "missing_observation"))
        self.assertEqual(blind["attempts"], [])
        self.assertIsNone(blind["selected_id"])

        exhausted = self.records[2]["result"]
        self.assertEqual((exhausted["verdict"], exhausted["reason"]), ("fail", "exhausted"))
        self.assertIsNone(exhausted["selected_id"])
        self.assertEqual(len(exhausted["attempts"]), 1)
        self.assertEqual(exhausted["attempts"][0]["verdict"], "fail")
        self.assertGreater(exhausted["attempts"][0]["metrics"]["samples"], 0)

    def test_every_attempt_keeps_its_identity_and_metrics(self):
        pivot = self.records[0]["result"]
        self.assertEqual((pivot["verdict"], pivot["reason"]), ("pass", "verified"))
        self.assertEqual(pivot["selected_id"], pivot["attempts"][-1]["id"])

        retry = self.records[3]["result"]
        self.assertEqual([item["reason"] for item in retry["attempts"]], ["slip", "verified"])
        self.assertEqual([item["choice"] for item in retry["attempts"]],
                         ["minimum_actuators", "change_chain"])
        self.assertEqual(len({item["id"] for item in retry["attempts"]}), 2)
        self.assertEqual(retry["selected_id"], retry["attempts"][-1]["id"])
        for attempt in retry["attempts"]:
            self.assertRegex(attempt["id"], r"^[0-9a-f]{20}$")
            self.assertGreater(attempt["metrics"]["samples"], 0)
            self.assertTrue(attempt["assembly"]["links_mm"])
            self.assertEqual(len(attempt["final_mm"]), 3)
            self.assertNotIn("frames", attempt)

    def test_summary_carries_fingerprint_and_environment(self):
        record = self.records[0]
        self.assertEqual(record["input_sha256"], campaign.fingerprint(PIVOT))
        self.assertEqual(record["environment"]["python"], ".".join(map(str, sys.version_info[:3])))
        self.assertEqual(record["environment"]["mujoco"], "3.3.7")
        self.assertEqual(record["environment"]["numpy"], "2.3.5")
        self.assertNotIn("traces", record)
        self.assertNotIn("last_model", record["result"])

    def test_duplicate_key_is_not_run_again(self):
        duplicate = self.records[4]
        self.assertEqual(duplicate["status"], "invalid")
        self.assertTrue(duplicate["error"].startswith("duplicate_key"))
        self.assertIn("line 1", duplicate["error"])
        # The same input under another key reaches the tool and is refused there; a run
        # would have said invalid_synthesis_request, so duplicate_key proves the row did not run.
        self.assertEqual(self.records[7]["status"], "invalid")
        self.assertIn("invalid_synthesis_request", self.records[7]["error"])
        self.assertEqual(duplicate["input_sha256"], self.records[7]["input_sha256"])

    def test_broken_line_reports_its_line_number(self):
        broken = self.records[5]
        self.assertEqual(broken["line"], 6)
        self.assertEqual(broken["status"], "invalid")
        self.assertTrue(broken["error"].startswith("invalid_json"))
        self.assertIsNone(broken["key"])
        self.assertIsNone(broken["input_sha256"])
        self.assertNotIn("result", broken)

    def test_bad_number_is_an_input_rejection(self):
        record = self.records[6]
        self.assertEqual(record["status"], "invalid")
        self.assertEqual(record["error"], "invalid_bar_mm")
        self.assertNotIn("result", record)

    def test_refused_envelope_is_invalid_not_error(self):
        record = self.records[7]
        self.assertEqual(record["status"], "invalid")
        self.assertEqual(record["error"], "invalid_synthesis_request")

    def test_line_that_is_not_an_object_and_missing_input(self):
        self.assertTrue(self.records[8]["error"].startswith("invalid_line"))
        self.assertEqual(self.records[9]["error"], "invalid_input: missing")

    def test_non_finite_input_is_invalid_json(self):
        records = campaign.run_cases(
            ['{"key": "nan", "input": {"task": {"start_mm": [NaN, 0]}}}'], lambda record: None)
        self.assertEqual(records[0]["status"], "invalid")
        self.assertTrue(records[0]["error"].startswith("invalid_json"))

    def test_out_of_range_number_keeps_the_batch(self):
        # json parses 1e400 as infinity, which cannot be fingerprinted; the next row still runs.
        records = campaign.run_cases(
            ['{"key": "huge", "input": {"task": {"start_mm": [1e400, 0]}}}',
             json.dumps({"key": "after", "input": EXHAUSTED})], lambda record: None)
        self.assertEqual([record["status"] for record in records], ["invalid", "ok"])
        self.assertTrue(records[0]["error"].startswith("invalid_json"))
        self.assertIsNone(records[0]["input_sha256"])
        self.assertEqual(records[1]["result"]["reason"], "exhausted")

    def test_repeated_member_makes_the_line_invalid(self):
        records = campaign.run_cases(
            ['{"key": "twin", "key": "twin", "input": {"task": {"start_mm": [-80, 0], "target_mm": [80, 0]}}}'],
            lambda record: None)
        self.assertEqual(records[0]["status"], "invalid")
        self.assertEqual(records[0]["line"], 1)
        self.assertTrue(records[0]["error"].startswith("invalid_json: duplicate member: key"))

    def test_fingerprint_is_canonical(self):
        self.assertEqual(campaign.fingerprint({"b": 1, "a": "\u00e9"}),
                         "aa58fba8483623bed37c1b02edfccbdd9a53123837c20bfa4cb4049993a2872e")
        self.assertEqual(campaign.fingerprint({"a": [1, 2.5, None, True]}),
                         "115eaa76896da406ea01a2042e1f82177d3eca0e7dcca32db640d9792743f92a")
        self.assertEqual(campaign.fingerprint({"a": 1, "b": 2}), campaign.fingerprint({"b": 2, "a": 1}))

    def test_bad_key_keeps_the_original_input_fingerprint(self):
        for key in (None, "", [], 1e10, "\ud800"):
            row = json.dumps({"key": key, "input": PIVOT})
            record = campaign.run_cases([row], lambda _: None)[0]
            self.assertEqual(record["status"], "invalid")
            self.assertEqual(record["input_sha256"], campaign.fingerprint(PIVOT))
            json.dumps(record, ensure_ascii=False, allow_nan=False).encode("utf-8")

    def test_mismatched_trace_evidence_is_reported_as_error(self):
        attempt = {"id": "a" * 20, "choice": "minimum_actuators", "verdict": "fail", "reason": "exhausted",
                   "metrics": {"samples": 3}, "assembly": {"links_mm": []}, "final_mm": [0, 0, 0]}
        envelope = {"result": {"scope": "simulation", "task": TASK, "attempts": [attempt],
                               "selected_id": None, "verdict": "fail", "reason": "exhausted"},
                    "traces": []}
        original = campaign._execute
        campaign._execute = lambda value: envelope
        try:
            directory = scratch()
            records = campaign.run_cases([json.dumps({"key": "stub", "input": PIVOT})],
                                         lambda record: None, trace_dir=directory / "traces")
        finally:
            campaign._execute = original
        self.assertEqual(records[0]["status"], "error")
        self.assertIn("trace_attempt_mismatch", records[0]["error"])

    def test_unexpected_failure_keeps_the_line_and_the_batch(self):
        original = campaign._execute

        def flaky(value):
            if value == PIVOT:
                raise RuntimeError("boom")
            return original(value)

        campaign._execute = flaky
        try:
            records = campaign.run_cases([json.dumps({"key": "boom", "input": PIVOT}),
                                          json.dumps({"key": "after", "input": EXHAUSTED})],
                                         lambda record: None)
        finally:
            campaign._execute = original
        self.assertEqual([record["line"] for record in records], [1, 2])
        self.assertEqual(records[0]["status"], "error")
        self.assertEqual(records[0]["error"], "RuntimeError: boom")
        self.assertEqual(records[1]["status"], "ok")
        self.assertEqual(records[1]["result"]["reason"], "exhausted")

    def test_mixed_evidence_is_rejected_before_writing_any_attempt(self):
        run = campaign._execute(RETRY)
        row = json.dumps({"key": "retry", "input": RETRY})
        traces = run["traces"]
        for bad in [traces[::-1], [traces[0], dict(traces[1], frames=traces[1]["frames"][:-1])]]:
            for directory in (None, scratch() / "traces"):
                with patch.object(campaign, "_execute", return_value=dict(run, traces=bad)):
                    result = campaign.run_cases([row], lambda record: None, directory)[0]
                self.assertEqual(result["status"], "error")
                self.assertIn("trace_attempt_mismatch", result["error"])
                if directory:
                    self.assertFalse(directory.exists())

    def test_bad_utf8_and_broken_worker_payload_do_not_swallow_later_rows(self):
        source = scratch() / "mixed.jsonl"
        source.write_bytes(b'\xff\n' + LINES[1].encode())
        output = scratch()
        command = run_cli("--input", source, "--out", output)
        self.assertEqual(command.returncode, 1)
        rows = (output / "summary.jsonl").read_text(encoding="utf-8").splitlines()
        self.assertEqual([json.loads(line)["status"] for line in rows], ["invalid", "ok"])
        with patch.object(campaign, "_execute", side_effect=[
                {"result": {}, "traces": []}, campaign._execute(BLIND)]):
            records = campaign.run_cases(LINES[:2], lambda _: None)
        self.assertEqual([r["status"] for r in records], ["error", "ok"])

    def test_cli_writes_summary_and_optional_traces(self):
        directory = scratch()
        source = case_file(directory, LINES)
        plain = Path(directory) / "plain"
        traced = Path(directory) / "traced"

        first = run_cli("--input", source, "--out", plain)
        self.assertEqual(first.returncode, 1, first.stderr)
        self.assertFalse((plain / "traces").exists())
        summary = [json.loads(row) for row in (plain / "summary.jsonl").read_text(encoding="utf-8").splitlines()]
        self.assertEqual(summary, self.records)

        second = run_cli("--input", source, "--out", traced, "--traces")
        self.assertEqual(second.returncode, 1, second.stderr)
        self.assertEqual((traced / "summary.jsonl").read_bytes(), (plain / "summary.jsonl").read_bytes())

        names = sorted(path.name for path in (traced / "traces").iterdir())
        self.assertEqual(len(names), 4)  # pivot 1 + blind 0 + exhausted 1 + retry 2
        for name in names:
            self.assertNotIn("pivot", name)
            self.assertNotIn("retry", name)
        for record in summary:
            if record["status"] != "ok":
                continue
            for index, attempt in enumerate(record["result"]["attempts"], 1):
                name = "line_%04d_attempt_%02d_%s.json" % (record["line"], index, attempt["id"])
                self.assertIn(name, names)
                trace = json.loads((traced / "traces" / name).read_text(encoding="utf-8"))
                self.assertEqual(trace["key"], record["key"])
                self.assertEqual(trace["line"], record["line"])
                self.assertEqual(trace["attempt"], index)
                self.assertEqual(trace["id"], attempt["id"])
                self.assertEqual(len(trace["frames"]), attempt["metrics"]["samples"])

    def test_independent_runs_are_byte_identical(self):
        directory = scratch()
        source = case_file(directory, LINES[:1])
        first, second = Path(directory) / "a", Path(directory) / "b"
        self.assertEqual(run_cli("--input", source, "--out", first, "--traces").returncode, 0)
        self.assertEqual(run_cli("--input", source, "--out", second, "--traces").returncode, 0)
        self.assertEqual((first / "summary.jsonl").read_bytes(), (second / "summary.jsonl").read_bytes())
        left = sorted(path.name for path in (first / "traces").iterdir())
        right = sorted(path.name for path in (second / "traces").iterdir())
        self.assertEqual(left, right)
        for name in left:
            self.assertEqual((first / "traces" / name).read_bytes(), (second / "traces" / name).read_bytes())

    def test_exit_codes(self):
        directory = scratch()
        good = case_file(directory, LINES[:1])
        fresh = Path(directory) / "fresh"
        self.assertEqual(run_cli("--input", good, "--out", fresh).returncode, 0)
        self.assertEqual(run_cli("--input", good, "--out", fresh).returncode, 2)
        self.assertEqual(run_cli("--input", Path(directory) / "missing.jsonl").returncode, 2)
        self.assertEqual(run_cli("--input", good, "--traces").returncode, 2)
        empty = case_file(directory, [""])
        self.assertEqual(run_cli("--input", empty).returncode, 1)


if __name__ == "__main__":
    unittest.main()
