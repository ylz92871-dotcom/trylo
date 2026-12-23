"""Public and manual verification must preserve the actual nominal outcome."""
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "toolchain" / "physical-design"))
from body_loop import simulate_body, simulate_for_view

TASK = dict(start_mm=[-80, 0], target_mm=[80, 0])
WORLD = dict(offset_mm=[4, -3, 2], friction_scale=.22)


class VerificationTests(unittest.TestCase):
    def test_no_assessment_is_invented_without_motion(self):
        for verify in (False, True):
            result = simulate_body(TASK, stock={"axes": []}, verify=verify)
            self.assertNotIn("robustness", result)
            self.assertNotIn("solid", result)
            manual = simulate_for_view(dict(task=TASK, stock={"axes": []}), verify=verify)
            self.assertNotIn("robustness", manual)
            self.assertEqual(manual["traces"], [])

    def test_bad_switches_rejected(self):
        with self.assertRaises(ValueError):
            simulate_body(TASK, verify="true")
        with self.assertRaises(ValueError):
            simulate_for_view(dict(task=TASK), verify=1)
        with self.assertRaises(ValueError):
            simulate_for_view(dict(task=TASK, verify=True))

    def test_failed_grip_has_geometry_but_no_passing_body_to_stress(self):
        stock = dict(axes=["xz"], spans_mm=[220], openings_mm=[42],
                     grip_forces_n=[1], pad_frictions=[1.1])
        with patch.dict(sys.modules, {"body_solid": None}):
            result = simulate_body(TASK, stock=stock, world=WORLD, verify=True)
        self.assertEqual(result["verdict"], "fail")
        self.assertNotIn("robustness", result)
        self.assertEqual(result["solid"]["status"], "unavailable")
        self.assertEqual(result["solid"]["samples"], 0)
