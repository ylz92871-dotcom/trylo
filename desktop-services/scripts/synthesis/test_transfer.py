"""Transfer comparison: locked retest versus fresh redesign, no learned memory."""
from copy import deepcopy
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

import body_learn
import campaign
import transfer
from transfer import compare

SCRIPT = HERE / "transfer.py"
SCRATCH = HERE.parents[2] / "_workspace" / "tmp" / "wp-20-tests"
TASK = {"start_mm": [-80, 0], "target_mm": [80, 0]}
PIVOT = {"task": TASK}
LIGHT = {"task": dict(TASK, mass_g=20)}
HEAVY = {"task": dict(TASK, mass_g=200)}
POLAR = {"task": TASK, "world": {"offset_mm": [4, -3, 2], "friction_scale": .22}}
BLIND = {"task": TASK, "world": {"blind": True}}
EXHAUSTED = {"task": TASK, "resources": {"hinges": 1, "stroke_mm": 0, "grip_forces_n": [1]},
             "world": {"friction_scale": .22}}
EMPTY_GRIP = {"task": TASK, "resources": {"grip_forces_n": []}}
DEFAULT_RESOURCES = {"base_mm": [0, -150], "bar_mm": 420, "max_link_mm": 240,
                     "hinges": 3, "stroke_mm": 100, "opening_mm": 42,
                     "pad_friction": 1.1, "grip_forces_n": [1, 6, 14]}

FAKE_ASSEMBLY = {"base_mm": [0, -150], "links_mm": [170.0], "stroke_mm": 0.0,
                 "grip_force_n": 1.0, "pad_friction": 1.1, "opening_mm": 42}


def setUpModule():
    SCRATCH.mkdir(parents=True, exist_ok=True)


def _cleanup(directory):
    # Other invocations may be using SCRATCH. Only remove this invocation's
    # own directory, retrying transient Windows file locks.  A scratch
    # directory that the OS still holds must not turn a passing test into an
    # error; the directory stays under this module's own scratch root.
    for _ in range(20):
        try:
            shutil.rmtree(directory)
            return
        except FileNotFoundError:
            return
        except OSError:
            time.sleep(.25)
    shutil.rmtree(directory, ignore_errors=True)


def scratch():
    """A unique directory under this module's scratch root."""
    directory = Path(tempfile.mkdtemp(dir=SCRATCH))
    unittest.addModuleCleanup(_cleanup, directory)
    return directory


def run_cli(*arguments):
    command = [sys.executable, "-I", "-B", str(SCRIPT)] + [str(item) for item in arguments]
    return subprocess.run(command, cwd=str(scratch()), capture_output=True, text=True)


def case_file(directory, rows):
    path = Path(directory) / "pairs.jsonl"
    path.write_text("\n".join(rows) + "\n", encoding="utf-8")
    return path


class FakeFrozen:
    """The fields compare() reads from a real fixed_trial.FrozenTrial."""

    attempt_id = "0" * 20
    plan_sha256 = "1" * 64
    assembly_sha256 = "2" * 64
    metrics = {}
    assembly = FAKE_ASSEMBLY
    task = dict(TASK, mass_g=65)
    world = {"offset_mm": [0, 0, 0], "friction_scale": 1.0, "blind": False}


def locked_result(verdict, reason):
    return {"verdict": verdict, "reason": reason, "metrics": {},
            "plan_sha256": FakeFrozen.plan_sha256,
            "assembly_sha256": FakeFrozen.assembly_sha256}


def fresh_result(verdict, reason):
    return {"scope": "simulation", "task": dict(TASK, mass_g=20), "attempts": [],
            "selected_id": None, "verdict": verdict, "reason": reason}


class CompareShapeTests(unittest.TestCase):
    """Real simulations for the four decision branches on one endpoint pair."""

    @classmethod
    def setUpClass(cls):
        cls.compatible = compare(PIVOT, LIGHT)
        cls.heavy = compare(PIVOT, HEAVY)
        cls.withdraw = compare(PIVOT, POLAR)
        cls.defer = compare(PIVOT, BLIND)

    def test_result_has_exactly_the_contract_fields(self):
        self.assertEqual(set(self.compatible),
                         {"eligibility", "locked", "fresh", "decision", "evidence"})

    def test_both_passing_routes_are_only_case_compatible(self):
        result = self.compatible
        self.assertEqual(result["eligibility"], {"status": "eligible", "reason": None})
        self.assertEqual((result["locked"]["verdict"], result["locked"]["reason"]),
                         ("pass", "verified"))
        self.assertEqual((result["fresh"]["verdict"], result["fresh"]["reason"]),
                         ("pass", "verified"))
        self.assertEqual(result["decision"], "compatible")

        evidence = result["evidence"]
        self.assertEqual(evidence["comparison"], "locked_pass_fresh_pass")
        self.assertEqual(evidence["claim"], "compatible_for_this_case")
        self.assertIn("not a general transfer", evidence["note"])
        self.assertTrue(evidence["comparable"])
        self.assertEqual(evidence["learning"], "not_written")
        self.assertEqual(evidence["failures"], [])
        self.assertEqual(evidence["unknowns"], [])
        self.assertEqual(evidence["differences"],
                         {"task": {"mass_g": {"source": 65, "target": 20}}})
        # The fresh design picked the same one-link, 1 N body.
        self.assertEqual(result["fresh"]["assembly"], result["evidence"]["source"]["assembly"])

    def test_changed_mass_withdraws_a_failing_locked_plan(self):
        result = self.heavy
        self.assertEqual(result["decision"], "withdraw")
        self.assertEqual((result["locked"]["verdict"], result["locked"]["reason"]),
                         ("fail", "no_grasp"))
        self.assertEqual((result["fresh"]["verdict"], result["fresh"]["reason"]),
                         ("pass", "verified"))
        self.assertEqual(result["evidence"]["comparison"], "locked_fail_fresh_pass")
        self.assertEqual(result["evidence"]["claim"], "reuse_withdrawn")
        self.assertEqual(result["evidence"]["failures"],
                         [{"route": "locked", "verdict": "fail", "reason": "no_grasp"}])
        self.assertEqual(result["evidence"]["differences"],
                         {"task": {"mass_g": {"source": 65, "target": 200}}})
        # The locked route kept the original plan; only the fresh solve added grip.
        self.assertEqual(result["locked"]["plan_sha256"],
                         result["evidence"]["source"]["plan_sha256"])
        self.assertEqual(result["locked"]["assembly_sha256"],
                         result["evidence"]["source"]["assembly_sha256"])
        self.assertEqual(result["evidence"]["source"]["assembly"]["grip_force_n"], 1.0)
        self.assertEqual(result["fresh"]["assembly"]["grip_force_n"], 6.0)
        self.assertEqual([item["choice"] for item in result["fresh"]["attempts"]],
                         ["minimum_actuators"])

    def test_changed_world_withdraws_without_hidden_force(self):
        result = self.withdraw
        self.assertEqual(result["decision"], "withdraw")
        self.assertEqual((result["locked"]["verdict"], result["locked"]["reason"]),
                         ("fail", "no_grasp"))
        self.assertEqual(result["fresh"]["verdict"], "pass")
        self.assertEqual([item["reason"] for item in result["fresh"]["attempts"]],
                         ["no_grasp", "verified"])
        self.assertEqual([item["choice"] for item in result["fresh"]["attempts"]],
                         ["minimum_actuators", "increase_grip"])
        self.assertEqual(result["fresh"]["assembly"]["grip_force_n"], 6.0)
        self.assertEqual(result["evidence"]["differences"]["world"]["friction_scale"],
                         {"source": 1.0, "target": .22})
        self.assertEqual(result["evidence"]["differences"]["world"]["offset_mm"],
                         {"source": [0, 0, 0], "target": [4, -3, 2]})

    def test_missing_observation_defers_the_decision(self):
        result = self.defer
        self.assertEqual(result["decision"], "defer")
        self.assertEqual((result["locked"]["verdict"], result["locked"]["reason"]),
                         ("unknown", "missing_observation"))
        self.assertEqual((result["fresh"]["verdict"], result["fresh"]["reason"]),
                         ("unknown", "missing_observation"))
        self.assertEqual(result["evidence"]["comparison"], "locked_unknown_fresh_unknown")
        self.assertEqual(result["evidence"]["claim"], "deferred")
        self.assertEqual(result["evidence"]["failures"], [])
        self.assertEqual([item["route"] for item in result["evidence"]["unknowns"]],
                         ["locked", "fresh"])
        self.assertEqual(result["evidence"]["differences"],
                         {"world": {"blind": {"source": False, "target": True}}})

    def test_evidence_snapshots_do_not_alias_the_caller(self):
        result = deepcopy(self.compatible)
        result["evidence"]["target"]["task"]["start_mm"][0] = 999
        result["evidence"]["source"]["world"]["offset_mm"][2] = 9
        self.assertEqual(LIGHT["task"]["start_mm"], [-80, 0])
        self.assertEqual(PIVOT["task"]["start_mm"], [-80, 0])
        self.assertEqual(result["evidence"]["target"]["task"]["mass_g"], 20)
        self.assertEqual(result["locked"]["attempt_id"],
                         result["evidence"]["source"]["selected_id"])


class EligibilityTests(unittest.TestCase):
    def test_new_endpoint_is_incomparable_without_running_anything(self):
        target = {"task": {"start_mm": [-70, 0], "target_mm": [80, 0]}}
        with patch.object(transfer, "freeze", side_effect=AssertionError("ran")), \
                patch.object(transfer, "repeat", side_effect=AssertionError("ran")), \
                patch.object(transfer, "synthesize_body", side_effect=AssertionError("ran")):
            result = compare(PIVOT, target)
        self.assertEqual(result["eligibility"],
                         {"status": "ineligible", "reason": "endpoint_changed"})
        self.assertEqual(result["decision"], "incomparable")
        self.assertIsNone(result["locked"])
        self.assertIsNone(result["fresh"])
        self.assertFalse(result["evidence"]["comparable"])
        self.assertEqual(result["evidence"]["comparison"], "not_run")

    def test_endpoint_change_precedes_an_inventory_change(self):
        target = {"task": {"start_mm": [-70, 0], "target_mm": [80, 0]},
                  "resources": {"grip_forces_n": [6]}}
        result = compare(PIVOT, target)
        self.assertEqual(result["eligibility"]["reason"], "endpoint_changed")

    def test_stock_change_is_incomparable_without_running(self):
        target = {"task": TASK, "resources": {"grip_forces_n": [6]}}
        result = compare(PIVOT, target)
        self.assertEqual(result["eligibility"]["reason"], "stock_changed")
        self.assertEqual(result["decision"], "incomparable")
        self.assertEqual(result["evidence"]["differences"]["resources"],
                         {"grip_forces_n": {"source": [1.0, 6.0, 14.0], "target": [6.0]}})

    def test_other_task_fields_are_incomparable(self):
        result = compare(PIVOT, {"task": dict(TASK, size_mm=40)})
        self.assertEqual(result["eligibility"]["reason"], "task_changed")

    def test_omitted_and_explicit_default_resources_remain_comparable(self):
        result = compare(PIVOT, {"task": TASK, "resources": DEFAULT_RESOURCES})
        self.assertEqual(result["eligibility"], {"status": "eligible", "reason": None})
        self.assertEqual(result["decision"], "compatible")
        self.assertEqual(result["evidence"]["differences"], {})

    def test_failed_source_reports_its_own_failure_without_a_comparison(self):
        # Keep the inventory identical so the pair reaches the source verdict.
        target = {"task": TASK, "resources": deepcopy(EXHAUSTED["resources"])}
        result = compare(EXHAUSTED, target)
        self.assertEqual(result["eligibility"],
                         {"status": "ineligible", "reason": "source_not_passed"})
        self.assertEqual(result["decision"], "incomparable")
        self.assertIsNone(result["locked"])
        self.assertIsNone(result["fresh"])
        self.assertEqual(result["evidence"]["source"]["verdict"], "fail")
        self.assertEqual(result["evidence"]["source"]["reason"], "exhausted")
        self.assertEqual(result["evidence"]["failures"],
                         [{"route": "source", "verdict": "fail", "reason": "exhausted"}])

    def test_unknown_source_is_ineligible_without_a_comparison(self):
        result = compare(BLIND, PIVOT)
        self.assertEqual(result["eligibility"]["reason"], "source_not_passed")
        self.assertEqual(result["decision"], "incomparable")
        self.assertEqual(result["evidence"]["source"]["verdict"], "unknown")
        self.assertEqual(result["evidence"]["source"]["reason"], "missing_observation")
        self.assertEqual(result["evidence"]["unknowns"],
                         [{"route": "source", "verdict": "unknown",
                           "reason": "missing_observation"}])

    def test_empty_grip_inventory_is_a_legal_source_failure(self):
        target = {"task": TASK, "resources": {"grip_forces_n": []}}
        result = compare(EMPTY_GRIP, target)
        self.assertEqual(result["eligibility"]["reason"], "source_not_passed")
        self.assertEqual(result["evidence"]["source"]["reason"], "missing_grip_forces_n")

    def test_invalid_inputs_are_refused_at_the_boundary(self):
        cases = [
            (dict(PIVOT, xml="model"), PIVOT),
            (PIVOT, {"task": TASK, "resources": {"bar_mm": -1}}),
            ("pivot", PIVOT),
            (PIVOT, {"task": dict(TASK, mass_g=19.9)}),
            (PIVOT, {"task": TASK, "world": {"reverse_x": True}}),
        ]
        for source, target in cases:
            with self.subTest(source=str(source)[:40], target=str(target)[:40]):
                with self.assertRaises(ValueError):
                    compare(source, target)


class DecisionTests(unittest.TestCase):
    """Decision labels and evidence separation, with the three routes stubbed."""

    def _compare(self, locked, fresh):
        with patch.object(transfer, "freeze", return_value=FakeFrozen()), \
                patch.object(transfer, "repeat", return_value=locked), \
                patch.object(transfer, "synthesize_body", return_value=fresh):
            return compare(PIVOT, LIGHT)

    def test_locked_pass_with_a_failed_redesign_keeps_reuse_standing(self):
        result = self._compare(locked_result("pass", "verified"),
                               fresh_result("fail", "slip"))
        self.assertEqual(result["decision"], "reuse_held")
        self.assertEqual(result["evidence"]["claim"], "reuse_held")
        self.assertEqual(result["evidence"]["comparison"], "locked_pass_fresh_fail")
        self.assertEqual(result["evidence"]["failures"],
                         [{"route": "fresh", "verdict": "fail", "reason": "slip"}])
        self.assertEqual(result["evidence"]["unknowns"], [])

    def test_both_failures_are_reported_separately(self):
        result = self._compare(locked_result("fail", "no_grasp"),
                               fresh_result("fail", "slip"))
        self.assertEqual(result["decision"], "withdraw")
        self.assertEqual([item["route"] for item in result["evidence"]["failures"]],
                         ["locked", "fresh"])
        self.assertEqual(result["evidence"]["comparison"], "locked_fail_fresh_fail")

    def test_locked_unknown_defers_and_never_becomes_failure_evidence(self):
        result = self._compare(locked_result("unknown", "missing_observation"),
                               fresh_result("pass", "verified"))
        self.assertEqual(result["decision"], "defer")
        self.assertEqual(result["evidence"]["failures"], [])
        self.assertEqual(result["evidence"]["unknowns"],
                         [{"route": "locked", "verdict": "unknown",
                           "reason": "missing_observation"}])

    def test_fresh_unknown_defers_even_when_the_locked_plan_passed(self):
        result = self._compare(locked_result("pass", "verified"),
                               fresh_result("unknown", "missing_observation"))
        self.assertEqual(result["decision"], "defer")
        self.assertEqual(result["evidence"]["unknowns"],
                         [{"route": "fresh", "verdict": "unknown",
                           "reason": "missing_observation"}])

    def test_both_passing_routes_are_compatible_for_this_case_only(self):
        result = self._compare(locked_result("pass", "verified"),
                               fresh_result("pass", "verified"))
        self.assertEqual(result["decision"], "compatible")
        self.assertEqual(result["evidence"]["claim"], "compatible_for_this_case")
        self.assertIn("not a general transfer", result["evidence"]["note"])

    def test_unexpected_verdicts_are_rejected(self):
        with self.assertRaisesRegex(ValueError, "invalid_locked_verdict"):
            self._compare(locked_result("maybe", "verified"),
                          fresh_result("pass", "verified"))
        with self.assertRaisesRegex(ValueError, "invalid_fresh_verdict"):
            self._compare(locked_result("pass", "verified"),
                          fresh_result("maybe", "verified"))

    def test_comparison_never_consults_learned_rules(self):
        with patch.object(body_learn, "summarize", side_effect=AssertionError("learning")):
            result = self._compare(locked_result("pass", "verified"),
                                   fresh_result("pass", "verified"))
        self.assertEqual(result["evidence"]["learning"], "not_written")


class NoCacheTests(unittest.TestCase):
    def test_every_route_reruns_and_swapped_order_keeps_its_own_source(self):
        with patch.object(transfer, "freeze", wraps=transfer.freeze) as frozen, \
                patch.object(transfer, "repeat", wraps=transfer.repeat) as repeated, \
                patch.object(transfer, "synthesize_body", wraps=transfer.synthesize_body) as solved:
            first = compare(PIVOT, LIGHT)
            second = compare(PIVOT, LIGHT)
            swapped = compare(LIGHT, PIVOT)

        self.assertEqual(first, second)
        self.assertEqual((frozen.call_count, repeated.call_count, solved.call_count), (3, 3, 3))
        self.assertEqual(first["evidence"]["source"]["task"]["mass_g"], 65)
        self.assertEqual(first["evidence"]["target"]["task"]["mass_g"], 20)
        self.assertEqual(swapped["evidence"]["source"]["task"]["mass_g"], 20)
        self.assertEqual(swapped["evidence"]["target"]["task"]["mass_g"], 65)
        self.assertNotEqual(first["evidence"]["source"], swapped["evidence"]["source"])
        self.assertEqual(len({first["locked"]["attempt_id"],
                              swapped["locked"]["attempt_id"]}), 2)


class BatchTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.rows = [
            json.dumps({"key": "pair", "source": PIVOT, "target": LIGHT}),              # 1
            json.dumps({"key": "pair", "source": PIVOT, "target": HEAVY}),              # 2
            '{"key": "half", "source": {"task":',                                        # 3
            json.dumps({"key": "endpoint", "source": PIVOT,
                        "target": {"task": {"start_mm": [-70, 0], "target_mm": [80, 0]}}}),  # 4
            json.dumps({"key": "bad", "source": PIVOT,
                        "target": {"task": TASK, "resources": {"bar_mm": -1}}}),        # 5
            json.dumps({"key": "extra", "source": PIVOT, "target": LIGHT, "expect": {}}),  # 6
            json.dumps({"key": "missing", "source": PIVOT}),                             # 7
            "",                                                                          # 8 blank
            json.dumps({"key": "stock", "source": PIVOT,
                        "target": {"task": TASK, "resources": {"grip_forces_n": [6]}}}),  # 9
        ]
        cls.emitted = []
        cls.calls = []
        original = transfer.compare

        def counting(source, target):
            cls.calls.append((deepcopy(source), deepcopy(target)))
            return original(source, target)

        with patch.object(transfer, "compare", side_effect=counting):
            cls.records = transfer.run_pairs(cls.rows, cls.emitted.append)

    def test_rows_keep_order_and_bad_rows_do_not_stop_the_batch(self):
        self.assertEqual([record["line"] for record in self.records], [1, 2, 3, 4, 5, 6, 7, 9])
        self.assertEqual([record["status"] for record in self.records],
                         ["ok", "invalid", "invalid", "ok", "invalid", "invalid", "invalid", "ok"])
        self.assertEqual(self.emitted, self.records)

    def test_duplicate_key_is_not_run_again(self):
        duplicate = self.records[1]
        self.assertEqual(duplicate["status"], "invalid")
        self.assertTrue(duplicate["error"].startswith("duplicate_key"))
        self.assertIn("line 1", duplicate["error"])
        # Only line 1, the endpoint pair, the refused stock pair and the
        # genuine stock pair reached compare(); the duplicate did not.
        self.assertEqual(len(self.calls), 4)
        self.assertNotIn(HEAVY, [target for _, target in self.calls])

    def test_fingerprints_identify_the_pair_and_each_original_input(self):
        record = self.records[0]
        self.assertEqual(record["input_sha256"],
                         campaign.fingerprint({"source": PIVOT, "target": LIGHT}))
        self.assertEqual(record["source_sha256"], campaign.fingerprint(PIVOT))
        self.assertEqual(record["target_sha256"], campaign.fingerprint(LIGHT))
        self.assertTrue(record["environment"]["mujoco"])
        self.assertEqual(record["result"]["decision"], "compatible")

    def test_broken_json_has_no_identity_and_keeps_its_line(self):
        broken = self.records[2]
        self.assertEqual(broken["line"], 3)
        self.assertEqual(broken["status"], "invalid")
        self.assertTrue(broken["error"].startswith("invalid_json"))
        self.assertIsNone(broken["key"])
        self.assertIsNone(broken["source_sha256"])
        self.assertIsNone(broken["target_sha256"])

    def test_domain_ineligibility_is_ok_not_invalid(self):
        endpoint = self.records[3]
        self.assertEqual(endpoint["status"], "ok")
        self.assertEqual(endpoint["result"]["eligibility"]["reason"], "endpoint_changed")
        stock = self.records[7]
        self.assertEqual(stock["status"], "ok")
        self.assertEqual(stock["result"]["eligibility"]["reason"], "stock_changed")

    def test_refused_and_broken_inputs_keep_their_own_errors(self):
        bad = self.records[4]
        self.assertEqual(bad["status"], "invalid")
        self.assertEqual(bad["error"], "invalid_bar_mm")
        extra = self.records[5]
        self.assertTrue(extra["error"].startswith("invalid_line: unknown fields"))
        self.assertIn("expect", extra["error"])
        missing = self.records[6]
        self.assertEqual(missing["error"], "invalid_target: missing")

    def test_reversed_batch_order_keeps_each_source_identity(self):
        rows = [json.dumps({"key": "ab", "source": PIVOT, "target": LIGHT}),
                json.dumps({"key": "ba", "source": LIGHT, "target": PIVOT})]
        records = transfer.run_pairs(rows, lambda record: None)
        self.assertEqual([record["status"] for record in records], ["ok", "ok"])
        self.assertEqual(records[0]["result"]["evidence"]["source"]["task"]["mass_g"], 65)
        self.assertEqual(records[0]["result"]["evidence"]["target"]["task"]["mass_g"], 20)
        self.assertEqual(records[1]["result"]["evidence"]["source"]["task"]["mass_g"], 20)
        self.assertEqual(records[1]["result"]["evidence"]["target"]["task"]["mass_g"], 65)
        self.assertEqual([record["result"]["decision"] for record in records],
                         ["compatible", "compatible"])


class CliTests(unittest.TestCase):
    def test_cli_writes_transfer_jsonl_and_two_runs_are_byte_identical(self):
        directory = scratch()
        source = case_file(directory, [json.dumps({"key": "pair", "source": PIVOT,
                                                   "target": LIGHT})])
        first, second = Path(directory) / "a", Path(directory) / "b"
        left = run_cli("--input", source, "--out", first)
        right = run_cli("--input", source, "--out", second)
        self.assertEqual(left.returncode, 0, left.stderr)
        self.assertEqual(right.returncode, 0, right.stderr)
        self.assertEqual((first / "transfer.jsonl").read_bytes(),
                         (second / "transfer.jsonl").read_bytes())
        self.assertIn("1 pairs: 1 ok, 0 invalid, 0 error", left.stdout)
        self.assertIn("compatible", left.stdout)

        record = json.loads((first / "transfer.jsonl").read_text(encoding="utf-8"))
        self.assertEqual(record["key"], "pair")
        self.assertEqual(record["status"], "ok")
        self.assertEqual(record["result"]["decision"], "compatible")
        self.assertEqual(record["source_sha256"], campaign.fingerprint(PIVOT))
        self.assertEqual(record["target_sha256"], campaign.fingerprint(LIGHT))

        self.assertEqual(run_cli("--input", source, "--out", first).returncode, 2)

    def test_exit_codes_and_refused_rows(self):
        directory = scratch()
        self.assertEqual(run_cli("--input", Path(directory) / "missing.jsonl").returncode, 2)

        bad = case_file(directory, [json.dumps({"key": "bad", "source": PIVOT})])
        refused = run_cli("--input", bad)
        self.assertEqual(refused.returncode, 1)
        self.assertIn("invalid_target: missing", refused.stdout)

        empty = case_file(directory, [""])
        self.assertEqual(run_cli("--input", empty).returncode, 1)


if __name__ == "__main__":
    unittest.main()
