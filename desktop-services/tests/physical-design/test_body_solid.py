"""Independent check of the geometry reported for manual simulation playback."""
import json
import math
import sys
import unittest
from copy import deepcopy
from importlib.util import find_spec
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "toolchain" / "physical-design"))
from body_inputs import WORLD, normalize
from body_make import build_xml
import body_solid

TASK, _, _ = normalize({"task": {"start_mm": [-80, 0], "target_mm": [80, 0]}})
BODY = dict(axes="xz", span_mm=220, opening_mm=42, grip_force_n=6,
            pad_friction=1.1, rail_y_mm=0)


def sample(index=0, x=80, angle=0, tcp=(80, 0, 140)):
    half = math.radians(angle / 2)
    return dict(t_ms=index * 10, block_mm=[x, 0, 15], tcp_mm=list(tcp),
                quat_wxyz=[math.cos(half), 0, 0, math.sin(half)], gap_mm=42)


class Degradation(unittest.TestCase):
    def test_missing_kernel_cannot_pass(self):
        with patch.dict(sys.modules, {"manifold3d": None}):
            result = body_solid.audit(TASK, BODY, [sample()])
        self.assertEqual(result["status"], "unavailable")
        self.assertEqual(result["samples"], 0)
        self.assertIsNone(result["pair"])
        self.assertIsNone(result["at_ms"])
        json.dumps(result, allow_nan=False)

    def test_invalid_pose_or_foreign_input_cannot_pass(self):
        for bad in ([], [dict(sample(), gap_mm=float("inf"))],
                    [dict(sample(), quat_wxyz=[0, 0, 0, 0])],
                    [sample(), sample(2)], [dict(sample(), valid=False)]):
            self.assertEqual(body_solid.audit(TASK, BODY, bad)["status"], "unavailable")
        for field in ("xml", "path"):
            foreign = dict(TASK, **{field: "not a geometry source"})
            self.assertEqual(body_solid.audit(foreign, BODY, [sample()])["status"], "unavailable")


@unittest.skipUnless(find_spec("manifold3d"), "optional solid kernel not installed")
class SolidIntersection(unittest.TestCase):
    def test_off_center_gripper_can_hit_either_wall_at_the_same_gap(self):
        for x, offsets, pair in [(57, [-18, 12], "finger_l:rim_x_min"),
                                 (103, [-12, 18], "finger_r:rim_x_max")]:
            legacy = dict(sample(tcp=(x, 0, 10)), gap_mm=30)
            actual = dict(legacy, finger_offsets_mm=offsets)
            old = body_solid.audit(TASK, BODY, [legacy])
            report = body_solid.audit(TASK, BODY, [actual])
            self.assertEqual(old["status"], "clear")
            self.assertEqual(report["status"], "interference")
            self.assertEqual(report["pair"], pair)
            self.assertAlmostEqual(report["peak_mm3"], 2 * 16 * 12)
            self.assertEqual(report["finger_source"], "finger_offsets_mm")
            self.assertEqual(old["finger_source"], "symmetric_gap")

    def test_actual_asymmetry_can_also_clear_a_false_positive(self):
        pose = dict(sample(tcp=(55, 0, 10)), gap_mm=30)
        old = body_solid.audit(TASK, BODY, [pose])
        self.assertEqual(old["pair"], "finger_l:rim_x_min")
        measured = dict(pose, finger_offsets_mm=[-13, 17])
        self.assertEqual(body_solid.audit(TASK, BODY, [measured])["status"], "clear")

    def test_malformed_or_mixed_evidence_cannot_silently_fall_back_to_center(self):
        for offsets in (None, [21], [-21, float("nan")], [True, 43], [21, -21], [-21, 20]):
            bad = dict(sample(), finger_offsets_mm=offsets)
            self.assertEqual(body_solid.audit(TASK, BODY, [bad])["status"], "unavailable")
        mixed = [dict(sample(), finger_offsets_mm=[-21, 21]), sample(1)]
        self.assertEqual(body_solid.audit(TASK, BODY, mixed)["status"], "unavailable")

    def test_clearance_touch_and_shallow_compliance(self):
        rows = [sample(0, 50), sample(1, 49.85), sample(2, 80)]
        before = deepcopy(rows)
        report = body_solid.audit(TASK, BODY, rows)
        self.assertEqual(report["status"], "clear")
        self.assertEqual(report["samples"], len(rows))
        self.assertEqual(report["peak_mm3"], 0)
        self.assertIsNone(report["at_ms"])
        self.assertIsNone(report["pair"])
        self.assertEqual(rows, before)

    def test_deepest_nominal_volume_and_earliest_peak(self):
        rows = [sample(0, 49.8), sample(1, 49), sample(2, 48.5), sample(3, 48.5)]
        report = body_solid.audit(TASK, BODY, rows)
        self.assertEqual(report["status"], "interference")
        self.assertEqual(report["pair"], "block:rim_x_min")
        self.assertEqual(report["at_ms"], 20)
        self.assertAlmostEqual(report["peak_mm3"], 1.5 * 30 * 12, places=6)

    def test_rotated_corner_volume_is_not_the_aabb_volume(self):
        self.assertEqual(body_solid.audit(TASK, BODY, [sample(x=54)])["status"], "clear")
        result = body_solid.audit(TASK, BODY, [sample(x=54, angle=45)])
        self.assertEqual(result["status"], "interference")
        self.assertAlmostEqual(result["peak_mm3"], (15 * math.sqrt(2) - 19) ** 2 * 12, places=6)

    def test_rotated_box_outside_two_walls_despite_overlapping_bounds(self):
        pose = dict(sample(angle=45), block_mm=[15, -65, 15])
        # Both AABB projections reach the tray, but the nearest outer
        # corner (31, -49) lies outside the rotated square.
        self.assertEqual(body_solid.audit(TASK, BODY, [pose])["status"], "clear")

    def test_both_horizontal_axes_and_tool_bodies(self):
        finger = sample(tcp=(80, -40, 10))
        report = body_solid.audit(TASK, BODY, [finger])
        self.assertEqual(report["pair"], "finger_l:rim_y_min")
        self.assertAlmostEqual(report["peak_mm3"], 3 * 6 * 12, places=6)
        palm = sample(tcp=(96, 0, 15))
        report = body_solid.audit(dict(TASK, rim_mm=70), BODY, [palm])
        self.assertEqual(report["pair"], "palm:rim_x_max")
        self.assertAlmostEqual(report["peak_mm3"], 4 * 20 * 10, places=6)

    def test_finger_uses_actual_tool_position_and_gap(self):
        pose = dict(sample(tcp=(58, 0, 10)), encoder_mm=[63, 2, 9])
        result = body_solid.audit(TASK, BODY, [pose])
        self.assertEqual(result["pair"], "finger_l:rim_x_min")
        self.assertAlmostEqual(result["peak_mm3"], 4 * 16 * 12, places=6)
        clear = dict(pose, gap_mm=30)
        self.assertEqual(body_solid.audit(TASK, BODY, [clear])["status"], "clear")

    def test_long_observation_is_bounded_and_includes_the_last_pose(self):
        rows = [sample(i) for i in range(9000)]
        rows[-1] = sample(len(rows)-1, x=48)
        result = body_solid.audit(dict(TASK, hold_ms=85000), BODY, rows)
        self.assertLessEqual(result["samples"], 1024)
        self.assertEqual(result["at_ms"], 89990)

    @unittest.skipUnless(find_spec("mujoco"), "optional simulation environment not installed")
    def test_real_free_cube_and_deliberately_overlapping_initial_pose(self):
        from body_execute import simulate
        plan = [dict(phase="probe", tcp_mm=[0, 0, 140], gap_mm=42, duration_ms=20)]
        for x, expected in [(-80, "clear"), (33, "interference")]:
            task = dict(TASK, start_mm=[x, 0])
            frames = simulate(build_xml(task, BODY, WORLD), plan)
            result = body_solid.audit(task, BODY, frames)
            self.assertEqual(result["status"], expected)
            if x == 33:
                self.assertEqual(result["at_ms"], 0)
                self.assertAlmostEqual(result["peak_mm3"], 4 * 30 * 12, places=6)
