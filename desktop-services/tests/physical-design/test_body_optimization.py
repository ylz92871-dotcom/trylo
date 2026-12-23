"""The adopted design must be the only source of playback, model and verification."""
from pathlib import Path
import sys
import unittest
from types import SimpleNamespace
from unittest.mock import patch
from xml.etree import ElementTree

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "toolchain" / "physical-design"))
from body_execute import simulate
from body_loop import simulate_body, simulate_for_view
from body_observation import Bench

TASK = dict(start_mm=[-80, 0], target_mm=[80, 0])
WORLD = dict(offset_mm=[4, -3, 2], friction_scale=.22)
STOCK = dict(axes=["xz"], spans_mm=[220], openings_mm=[42],
             grip_forces_n=[6, 14], pad_frictions=[1.1])
REQUEST = dict(task=TASK, stock=STOCK, world=WORLD)


class OptimizationTests(unittest.TestCase):
    def test_switches_are_strict_and_never_override_an_unsolved_task(self):
        for invalid in (1, "true", None):
            with self.assertRaises(ValueError):
                simulate_body(TASK, optimize=invalid)
            with self.assertRaises(ValueError):
                simulate_for_view(REQUEST, optimize=invalid)
        with self.assertRaises(ValueError):
            simulate_for_view(dict(REQUEST, optimize=True))
        with self.assertRaises(ValueError):
            simulate_body(TASK, optimize=True, verify=1)
        blocked = dict(task=TASK, stock={"axes": []})
        result = simulate_body(**blocked, optimize=True)
        self.assertEqual(result, simulate_body(**blocked))
        view = simulate_for_view(blocked, optimize=True)
        self.assertEqual(view, dict(result=result, traces=[]))

    def test_failed_nominal_is_not_a_search_baseline(self):
        weak = dict(STOCK, grip_forces_n=[1])
        result = simulate_body(TASK, stock=weak, world=WORLD, optimize=True)
        self.assertEqual(result["verdict"], "fail")
        self.assertNotIn("resilience", result)
        self.assertNotIn("robustness", result)
        self.assertIn("solid", result)

    def test_legacy_frames_are_not_given_synthetic_jaw_positions(self):
        execute = Bench.execute

        def legacy(bench, *args):
            frames, observed, electrical = execute(bench, *args)
            for row in frames:
                row.pop("finger_offsets_mm", None)
            return frames, observed, electrical

        with patch.object(Bench, "execute", legacy):
            view = simulate_for_view(REQUEST, optimize=False)
        self.assertEqual(view["result"]["verdict"], "pass")
        self.assertNotIn("resilience", view)
        self.assertNotIn("robustness", view)
        trace, = view["traces"]
        self.assertTrue(trace["frames"])
        self.assertTrue(all("finger_offsets_mm" not in row for row in trace["frames"]))

    def test_recovered_model_and_manual_frames_replay_only_the_new_design(self):
        result = simulate_body(**REQUEST, optimize=True, verify=False, output="model")
        report = result["resilience"]
        self.assertEqual(report["status"], "recovered")
        self.assertEqual(report["baseline"]["body"]["grip_force_n"], 6)
        self.assertEqual(report["baseline"]["verdict"], "fail")
        attempt, = result["attempts"]
        self.assertEqual(attempt["verdict"], "pass")
        self.assertEqual(attempt["choice"], "robust_recovery")
        self.assertNotEqual(attempt["id"], report["baseline_id"])
        self.assertEqual(attempt["body"], report["selected"])
        self.assertEqual(attempt["body"]["grip_force_n"], 14)
        self.assertEqual(result["robustness"]["body"], attempt["body"])
        self.assertEqual(result["robustness"]["verdict"], "pass")
        model = result["last_model"]
        self.assertEqual(model["attempt_id"], attempt["id"])
        self.assertEqual(model["assembly"]["grip_force_n"], 14)
        left = ElementTree.fromstring(model["xml"]).find("./actuator/position[@name='left']")
        self.assertEqual(float(left.attrib["forcerange"].split()[1]), 14)
        view = simulate_for_view(REQUEST, optimize=True)
        self.assertEqual(view["robustness"], result["robustness"])
        self.assertEqual(view["resilience"], report)
        self.assertEqual(view["result"], {k: v for k, v in result.items()
                                         if k not in ("solid", "last_model", "robustness", "resilience")})
        trace, = view["traces"]
        self.assertEqual(trace["id"], attempt["id"])
        self.assertEqual(trace["solid"], result["solid"])
        for row, replay in zip(trace["frames"], simulate(model["xml"], model["plan"]), strict=True):
            self.assertEqual(row, {k: replay[k] for k in row})
            if "finger_offsets_mm" in replay:
                self.assertEqual(row["finger_offsets_mm"], replay["finger_offsets_mm"])

    def test_unavailable_search_preserves_nominal_verification(self):
        with patch.dict(sys.modules, {"body_resilience": None}):
            result = simulate_body(**REQUEST, output="model", optimize=True)
        self.assertEqual(result["verdict"], "pass")
        self.assertEqual(result["resilience"]["status"], "unknown")
        self.assertIsNone(result["resilience"]["selected"])
        self.assertEqual(result["robustness"], result["resilience"]["baseline"])
        self.assertEqual(result["last_model"]["attempt_id"], result["resilience"]["baseline_id"])

    def test_no_replacement_keeps_the_original_attempt_and_retest(self):
        for force, status in ((6, "unresolved"), (14, "already_robust")):
            with self.subTest(force=force):
                stock = dict(STOCK, grip_forces_n=[force])
                result = simulate_body(TASK, stock=stock, world=WORLD, optimize=True)
                attempt, = result["attempts"]
                report = result["resilience"]
                self.assertEqual(report["status"], status)
                self.assertEqual(report["selected"], attempt["body"] if force == 14 else None)
                self.assertNotEqual(attempt["choice"], "robust_recovery")
                self.assertEqual(attempt["id"], report["baseline_id"])
                self.assertEqual(result["robustness"], report["baseline"])

    def test_search_cannot_relabel_a_failed_baseline_as_verified(self):
        def misleading(task, stock, world, nominal, baseline):
            return dict(status="already_robust", selected=nominal, candidates=[], reason="claim")

        with patch.dict(sys.modules, {"body_resilience": SimpleNamespace(search_resilient=misleading)}):
            result = simulate_body(**REQUEST, optimize=True)
        self.assertEqual(result["robustness"]["verdict"], "fail")
        self.assertEqual(result["resilience"]["status"], "unknown")
        self.assertIsNone(result["resilience"]["selected"])

    def test_unsupported_rail_claim_does_not_replace_measured_design(self):
        def misleading(task, stock, world, nominal, baseline):
            bad = dict(nominal, grip_force_n=14., rail_y_mm=nominal["rail_y_mm"] + 1)
            fake = dict(baseline, body=bad, verdict="pass", passed=3,
                        trials=[dict(row, verdict="pass", reason="verified") for row in baseline["trials"]])
            candidate = dict(body=bad, nominal=dict(verdict="pass", reason="verified"), robustness=fake)
            return dict(status="recovered", selected=bad, candidates=[candidate], reason="claim")

        with patch.dict(sys.modules, {"body_resilience": SimpleNamespace(search_resilient=misleading)}):
            view = simulate_for_view(REQUEST, optimize=True)
        report = view["resilience"]
        self.assertEqual(report["status"], "unknown")
        self.assertIsNone(report["selected"])
        self.assertEqual(view["robustness"], report["baseline"])
        self.assertEqual(view["result"]["attempts"][-1]["id"], report["baseline_id"])
        self.assertEqual(view["traces"][-1]["id"], report["baseline_id"])
        self.assertEqual(view["result"]["attempts"][-1]["body"]["grip_force_n"], 6)
