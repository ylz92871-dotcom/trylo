"""Behavior tests for stock synthesis, offset compensation and bounded motion."""
import copy
import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "toolchain" / "physical-design"))
from body_choice import candidates, explain, plan


class BodyChoiceTests(unittest.TestCase):
    def setUp(self):
        self.task = dict(start_mm=[-80, 17], target_mm=[80, 17], size_mm=30, mass_g=65,
                         tray_inner_mm=90, rim_mm=12, hold_ms=403)
        self.stock = dict(axes=["xyz", "xz"], spans_mm=[320, 220], openings_mm=[60, 42],
                          grip_forces_n=[14, 6, 1], pad_frictions=[1.1, 0.35])
        self.cal = dict(offset_mm=[3, -4, 2], uncertainty_mm=0.2)

    def choices(self):
        return candidates(self.task, self.stock, self.cal)

    def test_stock_order_is_irrelevant_and_alternatives_survive(self):
        original = copy.deepcopy((self.task, self.stock, self.cal))
        designs = self.choices()
        self.assertEqual((self.task, self.stock, self.cal), original)
        self.assertEqual(designs[0], dict(axes="xz", span_mm=220, opening_mm=42,
                                          grip_force_n=1, pad_friction=1.1, rail_y_mm=21))
        self.assertEqual(len(designs), 40)
        for values in self.stock.values():
            values.reverse()
            values.append(values[0])
        self.assertEqual(designs, self.choices())
        for body in designs:
            self.assertGreater(2 * body["grip_force_n"] * body["pad_friction"], 0.065 * 9.81)
            self.assertTrue(plan(self.task, body, self.cal))

    def test_noncollinear_needs_an_axis_and_longer_span(self):
        self.task["target_mm"] = [80, 109]
        designs = self.choices()
        self.assertTrue(designs)
        self.assertEqual({(b["axes"], b["span_mm"]) for b in designs}, {("xyz", 320)})
        segments = plan(self.task, designs[0], self.cal)
        self.assertEqual(segments[1]["tcp_mm"], [-83, 21, 13])
        self.assertEqual(segments[4]["tcp_mm"][:2], [77, 113])
        self.stock["axes"] = ["xz"]
        self.assertEqual(self.choices(), [])

    def test_wide_low_force_jaw_can_finish_its_stroke_before_lift(self):
        from body_make import describe
        from math import sqrt

        self.task.update(size_mm=24, mass_g=20)
        self.stock.update(openings_mm=[100], grip_forces_n=[0.1], pad_frictions=[2])
        body = self.choices()[0]
        assembly = describe(body)
        jaw = next(j for j in assembly["joints"] if j["name"] == "left")
        mass = assembly["component_mass_g"]["left"] / 1000
        previous_x, previous_gap = 0, body["opening_mm"]
        for row in plan(self.task, body, self.cal):
            dx = abs(row["tcp_mm"][0] - previous_x) / 1000
            d = abs(row["gap_mm"] - previous_gap) / 2000
            seconds = row["duration_ms"] / 1000
            drag = jaw["damping_ns_per_m"] * 1.875 * d / seconds
            inertia = mass * (10/sqrt(3)) * (dx + d) / seconds**2
            self.assertLessEqual(drag + inertia, body["grip_force_n"], row["phase"])
            previous_x, previous_gap = row["tcp_mm"][0], row["gap_mm"]

    def test_choose_an_observable_release_before_minimizing_jaw_size(self):
        self.cal = dict(offset_mm=[0, 0, 0], uncertainty_mm=0.15)
        for size in (30, 27.2, 37.7):
            self.task["size_mm"] = size
            self.stock["openings_mm"] = [size + 0.4, 42]
            choices = self.choices()
            self.assertEqual(choices[0]["opening_mm"], 42)
            self.assertTrue(any(b["opening_mm"] == size + 0.4 for b in choices))
            self.stock["openings_mm"] = [size + 0.4]
            report = explain(self.task, self.stock, self.cal)
            self.assertGreater(report["feasible_count"], 0)
            self.assertEqual(report["release_evidence"]["clear"], 0)
            self.assertIn("verify_release_gap_and_cube_extent", report["suggestions"])

    def test_quantization_can_hide_nominal_gap_and_release_is_bounded_by_tray(self):
        self.cal = dict(offset_mm=[0, 0, 0], uncertainty_mm=0.15)
        self.task["size_mm"] = 30.12
        # After rounding, the narrower gap is 30.6 and the half-extent is 15.1.
        self.stock["openings_mm"] = [30.62, 32]
        self.assertEqual(self.choices()[0]["opening_mm"], 32)
        self.task.update(size_mm=30, tray_inner_mm=42.7)
        self.stock["openings_mm"] = [42, 60]
        self.assertTrue(self.choices())
        report = explain(self.task, self.stock, self.cal)
        self.assertEqual(report["release_evidence"]["clear"], 0)

    def test_force_geometry_and_stock_can_independently_block(self):
        for key, value in (("axes", []), ("spans_mm", [160]), ("openings_mm", [30]),
                           ("grip_forces_n", [0.2])):
            with self.subTest(key=key):
                stock = dict(self.stock, **{key: value})
                self.assertEqual(candidates(self.task, stock, self.cal), [])
                diagnostic = explain(self.task, stock, self.cal)
                self.assertTrue(diagnostic["rejected"])
                self.assertTrue(diagnostic["suggestions"])
                json.dumps(diagnostic, allow_nan=False)

    def test_release_uses_available_space_and_retreats_open(self):
        self.task["tray_inner_mm"] = 50
        self.stock["openings_mm"] = [60]
        body = self.choices()[0]
        steps = plan(self.task, body, self.cal)
        self.assertEqual([s["phase"] for s in steps],
                         "approach descend close lift transfer lower release retract observe".split())
        self.assertTrue(all(s["duration_ms"] > 0 and s["duration_ms"] % 10 == 0 for s in steps))
        self.assertTrue(all(s["tcp_mm"][1] == body["rail_y_mm"] for s in steps))
        self.assertLess(steps[2]["gap_mm"], 30)
        self.assertEqual(steps[2]["gap_mm"], steps[5]["gap_mm"])
        self.assertGreater(steps[6]["gap_mm"], 30.4)
        self.assertLess(steps[6]["gap_mm"] + 12 + 0.4, 50)
        self.assertEqual(steps[6]["gap_mm"], steps[7]["gap_mm"])
        self.assertEqual(steps[-1]["tcp_mm"], steps[-2]["tcp_mm"])
        self.assertGreaterEqual(steps[-1]["duration_ms"], 603)
        self.task["tray_inner_mm"] = 42
        self.assertEqual(self.choices(), [])
        with self.assertRaises(ValueError):
            plan(self.task, body, self.cal)

    def test_closing_targets_reach_actuator_limit_without_dead_travel(self):
        from body_make import describe

        for body in self.choices():
            joint = next(j for j in describe(body)["joints"] if j["name"] == "left")
            closed = plan(self.task, body, self.cal)[2]["gap_mm"]
            estimate = (self.task["size_mm"] - closed) * joint["kp_n_per_m"] / 2000
            self.assertAlmostEqual(estimate, body["grip_force_n"])

    def test_pickup_close_to_external_wall_needs_narrower_approach(self):
        self.task["start_mm"] = [8, 17]
        body = self.choices()[0]
        approach, descend = plan(self.task, body, self.cal)[:2]
        self.assertEqual(approach["gap_mm"], descend["gap_mm"])
        self.assertLess(8 + 0.2 + descend["gap_mm"] / 2 + 6, 80 - 45 - 4)
        self.task["start_mm"] = [10, 17]
        self.assertEqual(self.choices(), [])

    def test_low_rim_passes_below_fingers_but_must_contain_the_block(self):
        self.task.update(tray_inner_mm=39, rim_mm=2)
        self.assertTrue(self.choices())
        self.task["tray_inner_mm"] = 30.3
        self.assertEqual(self.choices(), [])

    def test_inconsistent_body_or_calibration_never_produces_a_command(self):
        body = self.choices()[0]
        for change in (dict(axes="rotation", rail_y_mm=0), dict(rail_y_mm=0),
                       dict(pad_friction=-1, grip_force_n=-4), dict(span_mm=float("nan"))):
            with self.subTest(change=change), self.assertRaises(ValueError):
                plan(self.task, dict(body, **change), self.cal)
        for error in (-1, float("nan")):
            with self.subTest(error=error), self.assertRaises(ValueError):
                plan(self.task, body, dict(self.cal, uncertainty_mm=error))

    def test_explanation_includes_actionable_limits_without_listing_inventory(self):
        self.task["target_mm"] = [80, 40]
        report = explain(self.task, self.stock, self.cal)
        self.assertEqual(report["feasible_count"], len(self.choices()))
        self.assertEqual(report["min_span_mm"], {"xyz": 166})
        self.assertEqual(report["rejected"]["missing_y_axis"], 24)
        self.assertGreater(report["required_grip_n"], 0.065 * 9.81)
        self.assertIn("measure_start_and_target_y", report["suggestions"])
        self.assertNotIn("grip_force_n", json.dumps(report))
        self.assertLess(len(json.dumps(report)), 1000)

    def test_nominal_grip_cannot_exceed_servo_compression(self):
        self.stock.update(grip_forces_n=[1000], pad_frictions=[0.001])
        self.assertEqual(self.choices(), [])

    def test_calibration_and_task_must_be_finite(self):
        body = self.choices()[0]
        for t, cal in ((self.task, dict(self.cal, offset_mm=[0, -4, float("nan")])),
                       (dict(self.task, mass_g=float("nan")), self.cal),
                       (dict(self.task, hold_ms=-10), self.cal)):
            with self.subTest(t=t, cal=cal), self.assertRaises(ValueError):
                plan(t, body, cal)

    def test_carry_clearance_tracks_rim_and_preserves_acceleration_budget(self):
        from math import dist, sqrt

        heights = []
        for rim in (12, 40):
            task = dict(self.task, rim_mm=rim)
            segments = plan(task, self.choices()[0], self.cal)
            high = segments[3]["tcp_mm"][2] + self.cal["offset_mm"][2]
            heights.append(high)
            self.assertGreater(high - task["size_mm"]/2, rim)
            self.assertGreater(high - 10, task["size_mm"])
            previous = [0, 21, 140]
            for row in segments:
                length = dist(previous, row["tcp_mm"])
                seconds = row["duration_ms"] / 1000
                self.assertLessEqual(1.875 * length / seconds, 300.000001)
                self.assertLessEqual(10 / sqrt(3) * length / seconds**2, 1500.000001)
                previous = row["tcp_mm"]
        self.assertGreater(heights[1], heights[0])

    def test_second_probe_rounding_keeps_the_installed_rail_fixed(self):
        self.task.update(start_mm=[-80, 0.1], target_mm=[80, 0.1])
        self.cal = dict(offset_mm=[2.3, 0.1, 4.2], uncertainty_mm=0.15)
        body = self.choices()[0]
        measured = dict(self.cal, offset_mm=[2.3, 0, 4.2])
        steps = plan(self.task, body, measured)
        self.assertTrue(all(s["tcp_mm"][1] == body["rail_y_mm"] for s in steps))
        with self.assertRaises(ValueError):
            plan(self.task, body, dict(self.cal, offset_mm=[2.3, 12, 4.2]))

    def test_deep_tray_requires_palm_clearance_at_pickup_and_release(self):
        self.task.update(rim_mm=73, tray_inner_mm=75)
        compact = self.choices()
        self.assertTrue(compact)
        self.assertEqual({b["opening_mm"] for b in compact}, {42})
        self.task["start_mm"] = [8, 17]
        self.assertEqual(self.choices(), [])
        self.task.update(start_mm=[-80, 17], tray_inner_mm=64)
        self.assertEqual(self.choices(), [])
