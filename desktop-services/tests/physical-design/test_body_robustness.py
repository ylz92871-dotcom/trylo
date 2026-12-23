"""Independent MuJoCo perturbations keep the chosen mechanism and its mounting."""
from copy import deepcopy
import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "toolchain" / "physical-design"))
from body_inputs import normalize
from body_robustness import check_design


def fixture():
    task, _, world = normalize(dict(task=dict(start_mm=[-80, 0], target_mm=[80, 0]),
                                   world=dict(offset_mm=[4, -3, 2], friction_scale=.22)))
    body = dict(axes="xz", span_mm=220, rail_y_mm=3, opening_mm=42,
                grip_force_n=6., pad_friction=1.1)
    return task, body, world


class RobustnessTests(unittest.TestCase):
    def test_real_slippery_trial_fails_without_auto_upgrade(self):
        inputs = fixture()
        before = deepcopy(inputs)
        result = check_design(*inputs)
        self.assertEqual(inputs, before)
        self.assertEqual(result["body"], before[1])
        self.assertEqual((result["verdict"], result["passed"]), ("fail", 2))
        mass, slip, flip = result["trials"]
        self.assertEqual([x["kind"] for x in result["trials"]], ["mass_g", "friction_scale", "reverse_x"])
        self.assertEqual((mass["before"], mass["after"]), (65, 81.25))
        self.assertEqual(mass["metrics"]["axis_sign_x"], 1)
        self.assertGreater(mass["metrics"]["min_carry_finger_n"], 0)
        self.assertGreater(mass["metrics"]["min_rim_clearance_mm"], 0)
        self.assertEqual(slip["before"], .22)
        self.assertAlmostEqual(slip["after"], .044)
        self.assertEqual(slip["verdict"], "fail")
        self.assertIn(slip["reason"], ("no_grasp", "slip"))
        self.assertGreater(slip["metrics"]["samples"], 0)
        self.assertEqual((flip["before"], flip["after"]), (False, True))
        self.assertEqual(flip["metrics"]["axis_sign_x"], -1)
        self.assertGreaterEqual(flip["metrics"]["hold_ms"], 400)
        self.assertGreater(flip["metrics"]["min_margin_mm"], 0)
        json.dumps(result, allow_nan=False)

    def test_undisclosed_payload_is_simulated_instead_of_screened(self):
        task, body, world = fixture()
        task["mass_g"] = 150
        body["grip_force_n"] = 1.
        world["friction_scale"] = .775
        mass = check_design(task, body, world)["trials"][0]
        self.assertEqual(mass["after"], 187.5)
        self.assertGreater(mass["metrics"]["samples"], 0)
        self.assertEqual(mass["verdict"], "fail")
        self.assertIn(mass["reason"], ("no_grasp", "slip"))

    def test_reversed_long_gantry_and_actual_mass_near_limit(self):
        task, body, world = fixture()
        task.update(start_mm=[-80, 10], target_mm=[120, -34], mass_g=190)
        body.update(axes="xyz", span_mm=320, rail_y_mm=0, grip_force_n=14.)
        world.update(reverse_x=True, reverse_y=True, friction_scale=1.)
        result = check_design(task, body, world)
        self.assertEqual((result["verdict"], result["passed"]), ("pass", 3))
        mass, slip, flip = result["trials"]
        self.assertEqual(mass["after"], 200)
        self.assertEqual(slip["metrics"]["axis_sign_x"], -1)
        self.assertEqual((flip["before"], flip["after"]), (True, False))
        self.assertEqual(flip["metrics"]["axis_sign_x"], 1)

    def test_no_measurement_and_no_change_cannot_count_as_pass(self):
        task, body, world = fixture()
        task.update(mass_g=200)
        world.update(blind=True, friction_scale=.01)
        result = check_design(task, body, world)
        self.assertEqual((result["verdict"], result["passed"]), ("unknown", 0))
        mass, friction, flip = result["trials"]
        for row in (mass, friction):
            self.assertIsNone(row["after"])
            self.assertEqual((row["verdict"], row["reason"]), ("unknown", "at_domain_limit"))
        self.assertEqual((flip["verdict"], flip["reason"]), ("unknown", "missing_observation"))
        self.assertNotIn("samples", flip["metrics"])

    def test_cannot_refit_a_misaligned_fixed_rail(self):
        task, body, world = fixture()
        body["rail_y_mm"] = 0
        result = check_design(task, body, world)
        self.assertEqual(result["verdict"], "unknown")
        for row in result["trials"]:
            self.assertEqual(row["reason"], "rail_alignment")
            self.assertNotIn("samples", row["metrics"])

    def test_invalid_inputs_are_rejected_before_any_trial(self):
        task, body, world = fixture()
        for bad in (None, [], {}, dict(body, xml="external"), dict(body, axes="arm"),
                    dict(body, rail_y_mm=True), dict(body, rail_y_mm=float("nan")),
                    dict(body, axes="xyz"), dict(body, pad_friction=False),
                    dict(body, grip_force_n=31), dict(body, opening_mm=0)):
            with self.subTest(body=bad), self.assertRaises(ValueError):
                check_design(task, bad, world)
        for bad_task, bad_world in ((None, world), (task, None), (dict(task, mass_g=True), world),
                                    (task, dict(world, reverse_x=1)), (task, dict(world, friction_scale=0))):
            with self.assertRaises(ValueError):
                check_design(bad_task, body, bad_world)
