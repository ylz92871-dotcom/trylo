"""Stress matrix: one-factor changes, invalid rows, hash identity and CLI evidence."""
from hashlib import sha256
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parents[1] / "toolchain" / "physical-design"))

import body_synthesis
import fixed_trial
import stress as stress_module
from stress import stress

SCRIPT = HERE / "stress.py"
SCRATCH = HERE.parents[2] / "_workspace" / "tmp" / "wp-19-tests"
TASK = {"start_mm": [-80, 0], "target_mm": [80, 0]}
RETRY = {"task": TASK, "resources": {"grip_forces_n": [1], "hinges": 2},
         "world": {"friction_scale": .334}}
PIVOT = {"task": TASK}
BLIND = {"task": TASK, "world": {"blind": True}}
EXHAUSTED = {"task": TASK, "resources": {"hinges": 1, "stroke_mm": 0, "grip_forces_n": [1]},
             "world": {"friction_scale": .22}}

MATRIX = [
    {"key": "heavy", "mass_g": 100},
    {"key": "slip", "mass_g": 66},
    {"key": "light", "mass_g": 20},
    {"key": "low-friction", "world": {"friction_scale": .05}},
    {"key": "offset", "world": {"offset_mm": [8, 8, 8]}},
    {"key": "blind", "world": {"blind": True}},
]
KEYS = [item["key"] for item in MATRIX]
INVALID_VALUES = [
    {"key": "tiny", "mass_g": 19.9},
    {"key": "huge", "mass_g": 200.1},
    {"key": "dry", "world": {"friction_scale": .005}},
    {"key": "sticky", "world": {"friction_scale": 2.01}},
    {"key": "far", "world": {"offset_mm": [9, 0, 0]}},
    {"key": "sight", "world": {"blind": 0}},
    {"key": "boolean", "mass_g": True},
    {"key": "null-mass", "mass_g": None},
]
MALFORMED = [
    [{"key": "twice", "mass_g": 100, "world": {"friction_scale": .2}}],
    [{"key": "twice", "world": {"friction_scale": .2, "blind": True}}],
    [{"key": "empty", "world": {}}],
    [{"key": "legacy", "world": {"reverse_x": True}}],
    [{"mass_g": 100}],
    [{"key": "", "mass_g": 100}],
    [{"key": "none"}],
    [{"key": "twin", "mass_g": 100}, {"key": "twin", "mass_g": 20}],
    ["not-an-object"],
    [{"key": "extra", "mass_g": 100, "note": "x"}],
]


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False,
                      allow_nan=False).encode("utf-8")


def case_file(directory, rows):
    path = Path(directory) / "cases.jsonl"
    path.write_text("\n".join(rows) + "\n", encoding="utf-8")
    return path


def setUpModule():
    SCRATCH.mkdir(parents=True, exist_ok=True)


def _remove(directory):
    """Windows can hold a just-closed file briefly; retry this task's own scratch.

    A persistent external handle leaves the delete-pending name behind; that is
    not a test failure, and task closeout removes the remaining scratch.
    """
    for attempt in range(5):
        try:
            shutil.rmtree(directory)
            return
        except FileNotFoundError:
            return
        except OSError:
            if attempt == 4:
                return
            time.sleep(.2)


def scratch():
    """Never delete another process's active matrix or evidence."""
    directory = Path(tempfile.mkdtemp(dir=SCRATCH))
    unittest.addModuleCleanup(_remove, directory)
    return directory


def run_cli(*arguments):
    command = [sys.executable, "-I", "-B", str(SCRIPT)] + [str(item) for item in arguments]
    return subprocess.run(command, cwd=str(scratch()), capture_output=True, text=True)


class StressTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.frozen = fixed_trial.freeze(RETRY)
        cls.result = stress(RETRY, MATRIX)
        cls.baseline = cls.result["baseline"]
        cls.rows = {item["key"]: item for item in cls.result["variants"]}

    def test_nominal_replay_precedes_and_matches_the_frozen_trial(self):
        self.assertEqual((self.baseline["verdict"], self.baseline["reason"]),
                         ("pass", "verified"))
        self.assertEqual(self.baseline["metrics"], self.frozen.metrics)
        self.assertEqual(self.baseline["plan_sha256"], self.frozen.plan_sha256)
        self.assertEqual(self.baseline["assembly_sha256"], self.frozen.assembly_sha256)
        self.assertEqual(self.baseline["attempt_id"], self.frozen.attempt_id)
        self.assertEqual([item["key"] for item in self.result["variants"]], KEYS)

    def test_each_row_changes_exactly_one_named_factor(self):
        expected = {
            "heavy": ("mass_g", 65, 100, "fail"),
            "slip": ("mass_g", 65, 66, "fail"),
            "light": ("mass_g", 65, 20, "pass"),
            "low-friction": ("friction_scale", .334, .05, "fail"),
            "offset": ("offset_mm", [0, 0, 0], [8, 8, 8], "fail"),
            "blind": ("blind", False, True, "unknown"),
        }
        for key, (factor, before, after, verdict) in expected.items():
            with self.subTest(key=key):
                row = self.rows[key]
                self.assertEqual(row["status"], "ok")
                self.assertEqual(row["factor"], factor)
                self.assertEqual(row["before"], before)
                self.assertEqual(row["after"], after)
                self.assertEqual(row["verdict"], verdict)

        self.assertEqual(self.rows["slip"]["reason"], "slip")
        self.assertEqual(self.rows["blind"]["reason"], "missing_observation")
        self.assertEqual(self.rows["light"]["reason"], "verified")

    def test_totals_keep_blind_unknown_out_of_fail(self):
        self.assertEqual(self.result["totals"],
                         {"pass": 1, "fail": 4, "unknown": 1, "invalid": 0, "error": 0,
                          "measured": 6})

    def test_every_measured_row_carries_the_baseline_hashes(self):
        for row in self.result["variants"]:
            with self.subTest(key=row["key"]):
                self.assertEqual(row["plan_sha256"], self.baseline["plan_sha256"])
                self.assertEqual(row["assembly_sha256"], self.baseline["assembly_sha256"])

    def test_grip_force_does_not_follow_friction(self):
        self.assertEqual(self.frozen.assembly["grip_force_n"], 1.0)
        for row in self.result["variants"]:
            with self.subTest(key=row["key"]):
                self.assertEqual(row["grip_force_n"], 1.0)
        self.assertEqual(self.rows["low-friction"]["grip_force_n"], 1.0)

    def test_failure_time_is_an_observed_event(self):
        slip = self.rows["slip"]
        self.assertEqual((slip["failure_ms"], slip["failure_basis"]), (3980, "unloaded"))
        blind = self.rows["blind"]
        self.assertEqual((blind["failure_ms"], blind["failure_basis"]),
                         (0, "missing_observation"))
        for key in ("heavy", "low-friction", "offset"):
            with self.subTest(key=key):
                self.assertEqual(self.rows[key]["failure_basis"], "last_touch")
                self.assertGreater(self.rows[key]["failure_ms"], 0)
                self.assertLess(self.rows[key]["failure_ms"], 7210)
        self.assertIsNone(self.rows["light"]["failure_ms"])
        self.assertNotIn("failure_ms", self.baseline)

    def test_out_of_range_values_are_invalid_rows_not_failures(self):
        result = stress(RETRY, INVALID_VALUES)
        self.assertEqual(result["totals"],
                         {"pass": 0, "fail": 0, "unknown": 0, "invalid": 8, "error": 0,
                          "measured": 0})
        for row in result["variants"]:
            with self.subTest(key=row["key"]):
                self.assertEqual(row["status"], "invalid")
                self.assertTrue(row["reason"].startswith("invalid_"))
                self.assertNotIn("verdict", row)
                self.assertNotIn("plan_sha256", row)
                self.assertNotIn("failure_ms", row)

    def test_non_finite_values_are_invalid_and_still_serializable(self):
        result = stress(RETRY, [
            {"key": "overflow", "mass_g": float("inf")},
            {"key": "negative-overflow", "world": {"offset_mm": [float("-inf"), 0, 0]}},
        ])
        overflow, offset = result["variants"]
        self.assertEqual((overflow["status"], overflow["reason"]), ("invalid", "invalid_mass_g"))
        self.assertEqual(overflow["after"], "inf")
        self.assertEqual((offset["status"], offset["reason"]), ("invalid", "invalid_offset_mm"))
        self.assertEqual(offset["after"], ["-inf", 0, 0])
        json.dumps(result, ensure_ascii=False, allow_nan=False)

    def test_malformed_matrix_rejects_the_case_before_running(self):
        for variants in MALFORMED:
            with self.subTest(variants=str(variants)[:60]):
                with self.assertRaises(ValueError):
                    stress(RETRY, variants)

    def test_repeat_uses_the_frozen_search_and_probe_once(self):
        with patch.object(stress_module.fixed_trial, "synthesize_body",
                          wraps=fixed_trial.synthesize_body) as synthesized, \
                patch.object(body_synthesis, "probe", wraps=body_synthesis.probe) as probed:
            result = stress(PIVOT, [{"key": "heavy", "mass_g": 100}])
        self.assertEqual(result["baseline"]["verdict"], "pass")
        self.assertEqual(synthesized.call_count, 1)
        self.assertEqual(probed.call_count, 1)

    def test_baseline_is_replayed_before_variants_in_input_order(self):
        calls = []
        original = fixed_trial.repeat

        def record(frozen, **kwargs):
            calls.append(dict(kwargs))
            return original(frozen, **kwargs)

        with patch.object(stress_module.fixed_trial, "repeat", side_effect=record):
            stress(PIVOT, [{"key": "heavy", "mass_g": 100},
                           {"key": "blind", "world": {"blind": True}}])
        self.assertEqual(calls, [{}, {"mass_g": 100}, {"world": {"blind": True}}])

    def test_failed_or_blind_baseline_cannot_start_a_matrix(self):
        with self.assertRaisesRegex(ValueError, "trial_not_verified"):
            stress(EXHAUSTED, [])
        with self.assertRaisesRegex(ValueError, "trial_unknown"):
            stress(BLIND, [])

    def test_baseline_inconsistency_and_hash_mismatch_are_errors(self):
        failed = dict(verdict="fail", reason="slip", metrics={},
                      plan_sha256=self.frozen.plan_sha256,
                      assembly_sha256=self.frozen.assembly_sha256)
        with patch.object(stress_module.fixed_trial, "repeat", return_value=failed):
            with self.assertRaisesRegex(RuntimeError, "baseline_not_reproduced"):
                stress(RETRY, [])

        changed = dict(failed, verdict="pass", reason="verified", plan_sha256="0" * 64)
        with patch.object(stress_module.fixed_trial, "repeat", return_value=changed):
            with self.assertRaisesRegex(RuntimeError, "plan_sha256_mismatch"):
                stress(RETRY, [])

    def test_a_broken_variant_keeps_the_other_rows(self):
        original = fixed_trial.repeat

        def flaky(frozen, **kwargs):
            if kwargs.get("mass_g") == 100:
                raise RuntimeError("boom")
            return original(frozen, **kwargs)

        with patch.object(stress_module.fixed_trial, "repeat", side_effect=flaky):
            result = stress(RETRY, [{"key": "bad", "mass_g": 100},
                                    {"key": "ok", "mass_g": 20}])
        broken, ok = result["variants"]
        self.assertEqual((broken["status"], broken["reason"]), ("error", "RuntimeError: boom"))
        self.assertEqual((ok["status"], ok["verdict"]), ("ok", "pass"))
        self.assertEqual(result["totals"]["error"], 1)
        self.assertEqual(result["totals"]["pass"], 1)

    def test_input_fingerprint_is_the_contract_hash(self):
        row = json.dumps({"key": "pivot", "input": PIVOT,
                          "variants": [{"key": "light", "mass_g": 20}]})
        record = stress_module.run_cases([row], lambda _: None)[0]
        self.assertEqual(record["status"], "ok")
        self.assertEqual(record["input_sha256"], sha256(canonical(PIVOT)).hexdigest())

    def test_bad_lines_report_and_continue(self):
        rows = [
            json.dumps({"key": "pivot", "input": PIVOT,
                        "variants": [{"key": "light", "mass_g": 20}]}),   # 1 ok
            json.dumps({"key": "pivot", "input": PIVOT, "variants": []}),  # 2 duplicate
            '{"key": "half", "input": {"task":',                            # 3 broken JSON
            json.dumps({"key": "none", "input": PIVOT}),                    # 4 no variants
            json.dumps({"key": "shape", "input": PIVOT, "variants": {}}),   # 5 not an array
            json.dumps({"key": "field", "input": PIVOT, "variants": [],
                        "expect": {}}),                                     # 6 unknown field
            "[]",                                                           # 7 not an object
            "",                                                             # 8 blank
            json.dumps({"key": "blind", "input": BLIND, "variants": []}),   # 9 not verified
            json.dumps({"key": "no-input", "variants": []}),                # 10 missing input
        ]
        records = stress_module.run_cases(rows, lambda _: None)
        self.assertEqual([record["line"] for record in records], [1, 2, 3, 4, 5, 6, 7, 9, 10])
        self.assertEqual([record["status"] for record in records],
                         ["ok", "invalid", "invalid", "invalid", "invalid", "invalid",
                          "invalid", "invalid", "invalid"])
        self.assertTrue(records[1]["error"].startswith("duplicate_key"))
        self.assertIn("line 1", records[1]["error"])
        self.assertTrue(records[2]["error"].startswith("invalid_json"))
        self.assertEqual(records[3]["error"], "invalid_variants: missing")
        self.assertTrue(records[4]["error"].startswith("invalid_variants"))
        self.assertTrue(records[5]["error"].startswith("invalid_line"))
        self.assertEqual(records[7]["error"], "trial_unknown")

    def test_cli_writes_deterministic_stress_jsonl(self):
        directory = scratch()
        source = case_file(directory, [
            json.dumps({"key": "pivot", "input": PIVOT,
                        "variants": [{"key": "light", "mass_g": 20}]})])
        first, second = Path(directory) / "a", Path(directory) / "b"
        self.assertEqual(run_cli("--input", source, "--out", first).returncode, 0)
        self.assertEqual(run_cli("--input", source, "--out", second).returncode, 0)
        self.assertEqual((first / "stress.jsonl").read_bytes(),
                         (second / "stress.jsonl").read_bytes())
        record = json.loads((first / "stress.jsonl").read_text(encoding="utf-8"))
        self.assertEqual(record["status"], "ok")
        self.assertEqual(record["result"]["baseline"]["verdict"], "pass")
        self.assertEqual(record["result"]["totals"]["pass"], 1)

        self.assertEqual(run_cli("--input", source, "--out", first).returncode, 2)
        self.assertEqual(run_cli("--input", Path(directory) / "missing.jsonl").returncode, 2)

    def test_cli_reports_invalid_rows_without_stopping(self):
        directory = scratch()
        source = case_file(directory, [
            json.dumps({"key": "pivot", "input": PIVOT, "variants": []}),
            '{"key": "half", "input":',
            json.dumps({"key": "blind", "input": BLIND, "variants": []})])
        output = Path(directory) / "out"
        command = run_cli("--input", source, "--out", output)
        self.assertEqual(command.returncode, 1, command.stderr)
        rows = [json.loads(line) for line in
                (output / "stress.jsonl").read_text(encoding="utf-8").splitlines()]
        self.assertEqual([row["status"] for row in rows], ["ok", "invalid", "invalid"])
        self.assertIn("variants:", command.stdout)


if __name__ == "__main__":
    unittest.main()
