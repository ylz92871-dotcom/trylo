"""End-to-end inventory search using real fixture assembly, sensing and acceptance."""
from copy import deepcopy
import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "toolchain" / "physical-design"))
from body_inputs import normalize
from body_loop import run_episode, simulate_body
from body_resilience import search_resilient
from body_robustness import check_design


def baseline(request):
    task, stock, world = normalize(request)
    attempt = run_episode(request, [])["attempts"][-1]
    if attempt["verdict"] != "pass":
        raise AssertionError(attempt["reason"])
    body = attempt["body"]
    return task, stock, world, body, check_design(task, body, world)


class ResilienceTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.case = baseline(dict(task=dict(start_mm=[-80, 0], target_mm=[80, 0]),
                                 world=dict(offset_mm=[4, -3, 2], friction_scale=.22)))

    def test_contact_failure_recovers_on_first_distinct_assembly(self):
        original = deepcopy(self.case)
        task, stock, world, body, before = self.case
        self.assertEqual((body["grip_force_n"], body["rail_y_mm"]), (6, 3))
        self.assertEqual((before["verdict"], before["passed"]), ("fail", 2))
        self.assertEqual(before["trials"][1]["verdict"], "fail")

        result = search_resilient(*self.case)
        self.assertEqual(self.case, original)
        self.assertEqual(result["status"], "recovered")
        self.assertEqual(result["selected"], dict(body, grip_force_n=14.))
        self.assertEqual(len(result["candidates"]), 1)
        candidate = result["candidates"][0]
        self.assertEqual(candidate["nominal"], dict(verdict="pass", reason="verified"))
        self.assertEqual(candidate["body"], result["selected"])
        after = candidate["robustness"]
        self.assertEqual(after["body"], candidate["body"])
        self.assertEqual((after["verdict"], after["passed"]), ("pass", 3))
        self.assertEqual([t["metrics"]["axis_sign_x"] for t in after["trials"]], [1, 1, -1])
        for trial in after["trials"]:
            self.assertGreater(trial["metrics"]["samples"], 0)
            self.assertGreater(trial["metrics"]["min_carry_finger_n"], 0)
            self.assertGreaterEqual(trial["metrics"]["hold_ms"], task["hold_ms"])
        json.dumps(result, allow_nan=False)

        unchanged = search_resilient(task, stock, world, candidate["body"], after)
        self.assertEqual(unchanged["status"], "already_robust")
        self.assertEqual(unchanged["selected"], candidate["body"])
        self.assertEqual(unchanged["candidates"], [])

    def test_inventory_without_a_grip_upgrade_cannot_claim_recovery(self):
        task, stock, world, body, before = self.case
        limited = dict(stock, grip_forces_n=[1., 6.])
        result = search_resilient(task, limited, world, body, before)
        self.assertEqual(result["status"], "unresolved")
        self.assertIsNone(result["selected"])
        self.assertTrue(result["reason"])
        self.assertEqual(result["candidates"], [])

    def test_missing_observations_never_imply_a_design_change(self):
        task, stock, world, body, original = self.case
        blind = dict(world, blind=True)
        for before in (original, check_design(task, body, blind)):
            with self.subTest(verdict=before["verdict"]):
                result = search_resilient(task, stock, blind, body, before)
                self.assertEqual(result["status"], "unknown")
                self.assertIsNone(result["selected"])
                self.assertEqual(result["candidates"], [])
                self.assertIn("missing_observation", result["reason"])

    def test_new_pad_stock_recovers_with_the_original_actuator(self):
        task, stock, world, body, before = self.case
        restocked = dict(stock, grip_forces_n=[6.], pad_frictions=[1.1, 2.])
        result = search_resilient(task, restocked, world, body, before)
        self.assertEqual(result["status"], "recovered")
        self.assertEqual(result["selected"], dict(body, pad_friction=2.))
        candidate, = result["candidates"]
        self.assertEqual(candidate["nominal"]["verdict"], "pass")
        self.assertEqual(candidate["robustness"]["passed"], 3)

    def test_five_distinct_failed_forces_survive_inventory_deduplication(self):
        task, stock, world, body, before = self.case
        _, limited, _ = normalize(dict(task=task, stock=dict(
            axes=["xz"], spans_mm=[220, 240, 260], openings_mm=[42, 60],
            grip_forces_n=[6.2, 6.05, 6.1, 6.15, 6.25, 6.1, 6.0], pad_frictions=[1.1])))
        result = search_resilient(task, limited, world, body, before)
        self.assertEqual(result["status"], "unresolved")
        self.assertIsNone(result["selected"])
        rows = result["candidates"]
        self.assertEqual([row["body"]["grip_force_n"] for row in rows],
                         [6.25, 6.2, 6.15, 6.1, 6.05])
        for row in rows:
            self.assertEqual(row["nominal"]["verdict"], "pass")
            self.assertEqual(row["robustness"]["body"], row["body"])
            self.assertEqual(row["robustness"]["passed"], 2)
            self.assertEqual(row["robustness"]["trials"][1]["reason"], "no_grasp")

    def test_new_parts_failing_the_original_task_get_no_perturbation_credit(self):
        task, stock, world, body, before = self.case
        restocked = dict(stock, grip_forces_n=[7.], pad_frictions=[.1])
        result = search_resilient(task, restocked, world, body, before)
        self.assertEqual(result["status"], "unresolved")
        self.assertIsNone(result["selected"])
        candidate, = result["candidates"]
        self.assertEqual(candidate["nominal"], dict(verdict="fail", reason="no_grasp"))
        self.assertIsNone(candidate["robustness"])

    def test_lift_during_a_failed_upgrade_guides_the_next_mount(self):
        task, stock, world, body, before = self.case
        limited = dict(stock, grip_forces_n=[6., 7.5], pad_frictions=[1.1])
        result = search_resilient(task, limited, world, body, before)
        self.assertEqual(result["status"], "recovered")
        improved, recovered = result["candidates"]
        self.assertEqual(improved["body"], dict(body, grip_force_n=7.5))
        self.assertEqual(improved["robustness"]["trials"][1]["reason"], "slip")
        self.assertEqual(recovered["body"], dict(improved["body"], axes="xyz", rail_y_mm=0))
        self.assertEqual(result["selected"], recovered["body"])
        self.assertEqual(recovered["robustness"]["passed"], 3)

    def test_marginal_aperture_is_unknown_with_no_substitute(self):
        task, stock, world, body, before = self.case
        limited = dict(stock, axes=["xz"], openings_mm=[30.4], grip_forces_n=[14.],
                       pad_frictions=[1.1])
        result = search_resilient(task, limited, world, body, before)
        self.assertEqual((result["status"], result["reason"]), ("unknown", "ambiguous"))
        self.assertIsNone(result["selected"])
        candidate, = result["candidates"]
        self.assertEqual(candidate["nominal"], dict(verdict="unknown", reason="ambiguous"))
        self.assertIsNone(candidate["robustness"])

    def test_failed_friction_plus_untestable_mass_cannot_certify_recovery(self):
        inputs = baseline(dict(task=dict(start_mm=[-80, 0], target_mm=[80, 0], mass_g=200),
                               stock=dict(grip_forces_n=[6, 14, 30]),
                               world=dict(offset_mm=[4, -3, 2], friction_scale=.22)))
        self.assertEqual(inputs[-1]["verdict"], "fail")
        result = search_resilient(*inputs)
        self.assertEqual((result["status"], result["reason"]), ("unknown", "at_domain_limit"))
        self.assertIsNone(result["selected"])
        self.assertEqual(result["candidates"], [])

    def test_off_axis_reversed_long_gantry_preserves_kinematics(self):
        inputs = baseline(dict(task=dict(start_mm=[-80, 10], target_mm=[120, -34]),
                               world=dict(offset_mm=[4, -3, 2], friction_scale=.22,
                                          reverse_x=True, reverse_y=True)))
        result = search_resilient(*inputs)
        self.assertEqual(result["status"], "recovered")
        self.assertEqual(result["selected"], dict(axes="xyz", span_mm=320, opening_mm=42,
                                                  grip_force_n=14., pad_friction=1.1, rail_y_mm=0))
        candidate, = result["candidates"]
        self.assertEqual([t["metrics"]["axis_sign_x"] for t in candidate["robustness"]["trials"]],
                         [-1, -1, 1])


class SlipRecoveryTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        # At this transition a sideways slip occurs after a measured lift.
        # Both actuator effort and the mass of the moving slides matter.
        cls.task, cls.stock, cls.world = normalize(dict(
            task=dict(start_mm=[-80, 0], target_mm=[80, 0]),
            world=dict(offset_mm=[4, -3, 2], friction_scale=.22),
            stock=dict(axes=["xz", "xyz"], spans_mm=[220, 320], openings_mm=[42],
                       grip_forces_n=[7.5], pad_frictions=[1.1])))
        cls.result = simulate_body(cls.task, cls.stock, cls.world, optimize=True)

    def test_slide_topology_alone_can_recover_a_lifted_load(self):
        report = self.result["resilience"]
        before = report["baseline"]
        self.assertEqual(before["body"]["axes"], "xz")
        slip = before["trials"][1]
        self.assertEqual(slip["reason"], "slip")
        self.assertGreater(slip["metrics"]["peak_bottom_mm"], self.task["rim_mm"])
        self.assertEqual(report["status"], "recovered")
        candidate, = report["candidates"]
        self.assertEqual(report["selected"], dict(before["body"], axes="xyz", rail_y_mm=0))
        self.assertEqual(candidate["nominal"]["verdict"], "pass")
        self.assertEqual(candidate["robustness"]["passed"], 3)
        self.assertEqual(self.result["robustness"], candidate["robustness"])
        self.assertEqual(self.result["attempts"][-1]["body"], candidate["body"])

    def test_near_slip_boundary_a_lower_force_can_be_more_reliable(self):
        before = self.result["resilience"]["baseline"]
        stock = dict(self.stock, axes=["xz"], grip_forces_n=[7.4, 7.5])
        result = search_resilient(self.task, stock, self.world, before["body"], before)
        self.assertEqual(result["status"], "recovered")
        self.assertEqual(result["selected"], dict(before["body"], grip_force_n=7.4))
        candidate, = result["candidates"]
        self.assertEqual(candidate["nominal"]["verdict"], "pass")
        self.assertEqual(candidate["robustness"]["passed"], 3)
