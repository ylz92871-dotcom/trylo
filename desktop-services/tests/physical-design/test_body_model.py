"""Observed outcomes only. No simulation, controller, or renderer dependencies."""

import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "toolchain" / "physical-design"))
from body_model import calibrate, judge


TASK = dict(start_mm=[-80, 0], target_mm=[80, 0], tray_inner_mm=90, size_mm=30,
            mass_g=65, rim_mm=12, hold_ms=400)


def probes():
    return [dict(command_mm=[x, 0, 140], observed_mm=[x+3+noise, -4, 142])
            for x, noise in zip((-40, 0, 40), (-.15, .1, .15))]


def trace():
    frames = []

    def sample(x, z, tcp_z, gap=42, touch=False):
        frames.append(dict(t_ms=len(frames)*10, valid=True, phase="unlabeled",
                           tcp_mm=[x, 0, tcp_z], gap_mm=gap, touch=touch,
                           block_mm=[x, 0, z], half_extent_mm=[15, 15, 15]))

    sample(-80, 15, 95)
    sample(-80, 15, 15)
    for z in range(15, 56, 5):
        sample(-80, z, z, 30, True)
    for x in range(-75, 81, 5):
        sample(x, 55, 55, 30, True)
    for z in range(50, 14, -5):
        sample(80, z, z, 30, True)
    sample(80, 15, 15)
    for _ in range(41):
        sample(80, 15, 95)
    return frames


class CalibrationTests(unittest.TestCase):
    def test_bounds_from_fixed_encoder_and_noisy_observation(self):
        cal = calibrate(probes())
        self.assertAlmostEqual(cal["offset_mm"][0], 3)
        self.assertEqual(cal["offset_mm"][1:], [-4, 2])
        self.assertGreaterEqual(cal["uncertainty_mm"], .15 - 1e-10)
        json.dumps(cal, allow_nan=False)

    def test_reject_unidentifiable_or_inconsistent_probes(self):
        bad = probes()
        bad[0]["observed_mm"][2] += .31
        for data in ([], probes()[:1], probes()[:1]*5, bad, [{}], [None, None]):
            with self.subTest(data=data), self.assertRaises(ValueError):
                calibrate(data)

    def test_stationary_y_and_unknown_encoder_are_not_confused(self):
        for value in (True, float("inf"), float("nan"), 10**450):
            rows = probes()
            rows[-1]["command_mm"][1] = value
            with self.subTest(value=value), self.assertRaises(ValueError):
                calibrate(rows)

    def test_uniform_noise_bound_does_not_shrink_with_repetitions(self):
        rows = [dict(command_mm=[i, 0, 100], observed_mm=[i+.15, .15, 100.15])
                for i in range(10)]
        fit = calibrate(rows * 10)
        for x in fit["offset_mm"]:
            self.assertLessEqual(abs(x), fit["uncertainty_mm"]+1e-10)


class OutcomeTests(unittest.TestCase):
    def check(self, frames, verdict, reason=None):
        result = judge(TASK, frames)
        json.dumps(result, allow_nan=False)
        self.assertEqual(result["verdict"], verdict, result)
        if reason:
            self.assertEqual(result["reason"], reason, result)
        return result["metrics"]

    def test_transfer_without_phase_or_commands_as_evidence(self):
        frames = trace()
        self.check(frames, "pass")
        for row in frames:
            row.update(phase="observe", encoder_mm=[99, 99, 99], contact_n=0)
        self.check(frames, "pass")

    def test_missing_frames_do_not_diagnose_force(self):
        for i in (0, 9, -1):
            frames = trace()
            frames[i].update(valid=False, tcp_mm=None, touch=None, block_mm=None)
            self.check(frames, "unknown", "missing_observation")
        frames = trace()
        frames.pop(9)
        self.check(frames, "unknown", "missing_observation")

    def test_no_grasp_and_slip(self):
        frames = trace()
        for row in frames:
            row.update(phase="lift", touch=False, block_mm=[-80, 0, 15])
        self.check(frames, "fail", "no_grasp")
        frames = trace()
        frames[22]["touch"] = False
        self.check(frames, "fail", "slip")

    def test_no_retraction_insufficient_dwell_and_drift(self):
        frames = trace()
        self.check(frames[:-1], "unknown", "insufficient_dwell")
        for row in frames[-41:]:
            row["tcp_mm"][2] = 15
        self.check(frames, "fail", "not_released")
        frames = trace()
        frames[-7]["block_mm"][0] += 2
        self.check(frames, "fail", "unstable")

    def test_rotated_envelope_and_margin(self):
        for displacement, verdict, reason in ((27, "fail", "outside"), (25, "unknown", "ambiguous")):
            frames = trace()
            for row in frames[-41:]:
                row.update(block_mm=[80, displacement, 15], half_extent_mm=[20, 20, 15])
            self.check(frames, verdict, reason)

    def test_only_picking_up_after_delivery_is_not_a_transfer(self):
        frames = trace()
        for row in frames[:42]:
            row.update(touch=False, gap_mm=42)
            row["block_mm"][2] = 15
        self.check(frames, "fail", "no_grasp")

    def test_push_to_the_rim_then_lift_is_not_a_pick_at_the_source(self):
        frames = trace()
        for row in frames[2:24]:
            row["block_mm"][2] = row["tcp_mm"][2] = 15
        self.check(frames, "fail", "no_grasp")

    def test_detachment_requires_support_not_a_jump_in_the_record(self):
        frames = trace()
        frames[-43]["block_mm"][2] = frames[-43]["tcp_mm"][2] = 25
        self.check(frames, "fail", "slip")

    def test_support_and_settling_have_an_indeterminate_band(self):
        frames = trace()
        frames[-12]["block_mm"][0] += 1
        self.check(frames, "unknown", "ambiguous")
        frames = trace()
        for row in frames[-41:]:
            row["block_mm"][2] += 1
        self.check(frames, "unknown", "ambiguous")

    def test_missing_observation_precedes_a_failed_attempt(self):
        frames = trace()
        for row in frames:
            row["touch"] = False
        frames[-1]["valid"] = False
        self.check(frames, "unknown", "missing_observation")

    def test_contact_far_from_the_object_is_inconsistent(self):
        frames = trace()
        frames[20]["tcp_mm"][1] += 100
        self.check(frames, "unknown", "ambiguous")

    def test_separating_one_jaw_while_preserving_the_other_is_not_a_grasp(self):
        for sign in (-1, 1):
            frames = trace()
            for row in frames:
                gap = row["gap_mm"]
                row["gap_mm"] = 42
                row["tcp_mm"][0] += sign*(42-gap)/2
            metrics = self.check(frames, "unknown", "ambiguous")
            self.assertEqual(metrics["evidence_issue"], "opposed_contact_impossible")

    def test_off_center_grasp_is_checked_even_when_gap_matches_size(self):
        frames = trace()
        frames[20]["tcp_mm"][0] += 3
        self.check(frames, "unknown", "ambiguous")

    def test_both_jaws_cannot_be_inside_the_cube(self):
        for gap in (0, 8, 24):
            with self.subTest(gap=gap):
                frames = trace()
                frames[20]["gap_mm"] = gap
                metrics = self.check(frames, "unknown", "ambiguous")
                self.assertEqual(metrics["evidence_issue"], "opposed_contact_impossible")

    def test_projected_width_not_nominal_size_sets_maximum_gap(self):
        frames = trace()
        for row in frames:
            if row["touch"] and row["block_mm"][2] > 20:
                row.update(gap_mm=36, half_extent_mm=[18, 18, 15])
        self.check(frames, "pass")

    def test_both_supports_must_be_possible_only_while_airborne(self):
        frames = trace()
        frames[2].update(gap_mm=42, tcp_mm=[-74, 0, 15])
        self.check(frames, "pass")

    def test_mid_transfer_below_table_invalidates_the_whole_record(self):
        frames = trace()
        for row in frames:
            if row["touch"] and -80 < row["block_mm"][0] < -20:
                row["block_mm"][2] = row["tcp_mm"][2] = -15
        metrics = self.check(frames, "unknown", "ambiguous")
        self.assertEqual(metrics["evidence_issue"], "floor_conflict")
        self.assertEqual(metrics["min_bottom_mm"], -30)

    def test_floor_check_includes_fingers_and_samples_before_grasp(self):
        for field, z in (("block_mm", 10), ("tcp_mm", 7)):
            frames = trace()
            frames[1][field][2] = z
            self.check(frames, "unknown", "ambiguous")

    def test_floor_uncertainty_accounts_for_each_measured_edge(self):
        frames = trace()
        frames[1]["block_mm"][2] = 14.3
        frames[1]["tcp_mm"][2] = 9.15
        self.check(frames, "pass")
        for field in ("block_mm", "tcp_mm"):
            frames[1][field][2] -= .01
            self.check(frames, "unknown", "ambiguous")
            frames[1][field][2] += .01

    def test_lift_before_and_after_rim_does_not_prove_rim_clearance(self):
        for clearance, verdict in ((-1, "fail"), (0, "unknown"), (1, "pass")):
            frames = trace()
            for row in frames:
                if row["block_mm"][0] == 35:
                    row["block_mm"][2] = row["tcp_mm"][2] = 27+clearance
            self.check(frames, verdict)

    def test_landing_inside_after_a_drop_is_not_release_on_support(self):
        frames = trace()
        frames[-42]["block_mm"][2] += 6
        self.check(frames, "fail", "slip")

    def test_a_cube_that_rotates_in_place_is_not_stable(self):
        frames = trace()
        frames[-12]["half_extent_mm"][:2] = [18, 18]
        self.check(frames, "fail", "unstable")

    def test_impossible_timestamp_or_half_extent_is_not_success(self):
        for fields in (dict(t_ms=80), dict(t_ms=100), dict(gap_mm=False),
                       dict(half_extent_mm=[.01, .01, .01])):
            frames = trace()
            frames[9].update(fields)
            self.check(frames, "unknown")

    def test_wrong_source_cannot_be_rescued_by_later_frames(self):
        frames = trace()
        frames[0]["block_mm"][0] += 5
        self.check(frames, "fail", "wrong_start")

    def test_outside_at_release_is_not_repaired_by_the_final_pose(self):
        frames = trace()
        frames[-42]["block_mm"][1] = 40
        self.check(frames, "fail", "outside")

    def test_exact_hold_boundary_counts_intervals_not_frames(self):
        frames = trace()
        self.assertEqual(self.check(frames, "pass")["hold_ms"], 400)
        self.assertEqual(judge(dict(TASK, hold_ms=401), frames)["reason"], "insufficient_dwell")

    def test_known_observation_error_at_opposite_extremes(self):
        frames = trace()
        for index, row in enumerate(frames):
            row["gap_mm"] += .15
            for key in ("tcp_mm", "block_mm", "half_extent_mm"):
                noise = .15 if (index % 2 == 1) == (key == "block_mm") else -.15
                row[key] = [x+noise for x in row[key]]
        self.check(frames, "pass")

    def test_release_then_reclose_only_after_leaving_the_cube(self):
        frames = trace()
        for row in frames[-39:]:
            row["gap_mm"] = 25
        self.check(frames, "pass")
        for row in frames[-42:]:
            row["gap_mm"] = 25
        self.check(frames, "fail", "not_released")

    def test_starting_already_inside_never_counts_as_moving_from_source(self):
        for row in (None, [], [dict(t_ms=10, valid=False)]):
            self.check(row, "unknown", "missing_observation")
        frames = trace()
        for row in frames:
            row.update(block_mm=[80, 0, 15], touch=False)
        self.check(frames, "fail", "wrong_start")
