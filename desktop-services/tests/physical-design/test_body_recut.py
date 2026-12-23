"""Failure-led cut redistribution, independent kinematics and replay oracles."""
import math
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "toolchain" / "physical-design"))
from body_chain import execute
from body_model import judge
from body_observation import observe
from body_synthesis import synthesize_body, synthesize_for_view
from body_topology import _pose

REQUEST = dict(task=dict(start_mm=[-80, 0], target_mm=[10, -60]),
               resources=dict(hinges=2, bar_mm=170, stroke_mm=0, grip_forces_n=[1]),
               world=dict(friction_scale=.334))


class CutTests(unittest.TestCase):
    def test_failed_equal_pair_is_recut_with_no_extra_stock_or_force(self):
        trial = synthesize_for_view(REQUEST)
        result = trial["result"]
        self.assertEqual(result["verdict"], "pass", result)
        a, b = result["attempts"][0], result["attempts"][-1]
        self.assertEqual(a["reason"], "slip")
        self.assertEqual(a["assembly"]["links_mm"], [85., 85.])
        self.assertEqual(b["choice"], "change_chain")
        self.assertEqual(b["id"], result["selected_id"])
        lengths = b["assembly"]["links_mm"]
        self.assertEqual(len(lengths), 2)
        self.assertNotAlmostEqual(*lengths)
        self.assertGreaterEqual(min(lengths), 40)
        self.assertAlmostEqual(sum(lengths), 170)
        self.assertEqual(b["assembly"], dict(a["assembly"], links_mm=lengths))
        # The kinematic optimum can still slip in contact. Check that the
        # simulator rejects it and the next cut actually backs off.
        self.assertEqual([r["reason"] for r in result["attempts"]], ["slip", "slip", "verified"])
        intermediate = result["attempts"][1]["assembly"]["links_mm"]
        self.assertAlmostEqual(sum(intermediate), 170)
        self.assertAlmostEqual(intermediate[0]-85, 2*(lengths[0]-85))
        ids = [t["id"] for t in trial["traces"]]
        self.assertEqual(ids, [r["id"] for r in result["attempts"]])
        self.assertEqual(len(set(ids)), len(ids))
        replay = synthesize_body(**REQUEST, output="model")
        model = replay.pop("last_model")
        self.assertEqual(replay, result)
        self.assertEqual(model["attempt_id"], b["id"])
        rows = execute(model["xml"], model["plan"])
        proof = judge(result["task"], [observe(row, False) for row in rows], require_load=True)
        self.assertEqual(proof["metrics"], b["metrics"])
        self.assertEqual(proof["verdict"], "pass")
        self.assertGreaterEqual(proof["metrics"]["hold_ms"], 400)

    def test_unequal_inverse_matches_forward_including_inner_and_outer_limits(self):
        for links in ([115, 55], [90, 64, 45], [45, 65, 130], [55, 44, 80, 77, 100]):
            outer = sum(links)
            inner = max(0, 2*max(links)-outer)
            for radius in [inner, inner+.001, (inner+outer)/2, outer-.001, outer, outer+16]:
                for angle in (-math.pi, -.7, 0., 2.9):
                    with self.subTest(links=links, radius=radius, angle=angle):
                        target = (radius*math.cos(angle), radius*math.sin(angle))
                        q = _pose(dict(links_mm=links, stroke_mm=16), target)
                        x = y = yaw = 0.
                        for length, turn in zip(links, q[:-2], strict=True):
                            yaw += turn
                            x += length*math.cos(yaw)
                            y += length*math.sin(yaw)
                        point = (x+1000*q[-2]*math.cos(yaw), y+1000*q[-2]*math.sin(yaw))
                        self.assertLess(math.dist(target, point), 1e-6)
                        self.assertAlmostEqual(yaw+q[-1], 0.)
                        self.assertGreaterEqual(q[-2], 0.)
                        self.assertLessEqual(q[-2], .016+1e-12)

    def test_no_cut_margin_and_no_observation_cannot_create_more_attempts(self):
        fixed = dict(REQUEST["resources"], max_link_mm=85)
        result = synthesize_body(**dict(REQUEST, resources=fixed))
        self.assertEqual((result["reason"], result["selected_id"]), ("exhausted", None))
        self.assertEqual(len(result["attempts"]), 1)
        blind = synthesize_body(**dict(REQUEST, world=dict(blind=True)))
        self.assertEqual((blind["verdict"], blind["attempts"]), ("unknown", []))

    def test_early_slip_during_lift_does_not_trigger_horizontal_recut(self):
        result = synthesize_body(**dict(REQUEST, world=dict(friction_scale=.33)))
        self.assertEqual(len(result["attempts"]), 1)
        self.assertEqual(result["attempts"][0]["reason"], "slip")
        self.assertIsNone(result["selected_id"])

    def test_stock_substitution_keeps_priority_over_an_experimental_recut(self):
        stock = dict(REQUEST["resources"], grip_forces_n=[1, 6])
        result = synthesize_body(**dict(REQUEST, resources=stock))
        self.assertEqual(result["verdict"], "pass")
        self.assertEqual([a["choice"] for a in result["attempts"]], ["minimum_actuators", "increase_grip"])
        self.assertEqual(result["attempts"][-1]["assembly"]["links_mm"], [85., 85.])

    def test_inner_dead_zone_is_not_a_reachable_pose(self):
        with self.assertRaisesRegex(ValueError, "unreachable"):
            _pose(dict(links_mm=[125, 45], stroke_mm=0), [79., 0.])
