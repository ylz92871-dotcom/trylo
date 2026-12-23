"""Exercise the actual shared assembly, planner and verifier with raw MuJoCo observations."""
from pathlib import Path
import sys
import unittest

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "toolchain" / "physical-design"))
from body_choice import plan
from body_execute import Simulation, simulate
from body_make import build_xml
from body_model import judge


TASK = dict(start_mm=[-80, 0], target_mm=[80, 0], size_mm=30, mass_g=65,
            tray_inner_mm=90, rim_mm=12, hold_ms=400)
BODY = dict(axes="xz", span_mm=220, opening_mm=42, grip_force_n=6,
            pad_friction=1.1, rail_y_mm=0)
OBSERVED = ("t_ms", "phase", "valid", "tcp_mm", "gap_mm", "block_mm", "half_extent_mm", "touch")


def transport(task, body, scale, offset):
    # Exact offset estimate isolates the execution test from calibration uncertainty.
    xml = build_xml(task, body, dict(offset_mm=offset, friction_scale=scale, blind=False))
    route = plan(task, body, dict(offset_mm=offset, uncertainty_mm=.2))
    frames = simulate(xml, route)
    evidence = [{k: frame[k] for k in OBSERVED} for frame in frames]
    return frames, judge(task, evidence)


class ContactTests(unittest.TestCase):
    def test_friction_loss_then_higher_force(self):
        for force, scale, expected in [(1, 1, "pass"), (1, .22, "fail"), (6, .22, "pass")]:
            with self.subTest(force=force, friction=scale):
                frames, result = transport(TASK, dict(BODY, grip_force_n=force), scale, [0, 0, 0])
                self.assertEqual(result["verdict"], expected, result)
                self.assertGreater(max(f["contact_n"] for f in frames), 0)
                self.assertTrue(all(f["touch"] or f["contact_n"] == 0 for f in frames))
                peak = frames[-1]["motion_summary"]["peak_force_n"]
                for finger in ("left", "right"):
                    self.assertGreater(peak[finger], 0)
                    self.assertLessEqual(peak[finger], force)
                if expected == "fail":
                    self.assertLess(max(f["block_mm"][2] for f in frames), 20)
                    self.assertLess(frames[-1]["block_mm"][0], 0)
                else:
                    # Require clearance through the actual crossing, independent of planner height.
                    rim_x = TASK["target_mm"][0] - TASK["tray_inner_mm"] / 2
                    crossing = [f for f in frames if abs(f["block_mm"][0] - rim_x)
                                <= f["half_extent_mm"][0]]
                    self.assertTrue(crossing)
                    for row in crossing:
                        self.assertTrue(row["touch"])
                        bottom = row["block_mm"][2] - row["half_extent_mm"][2]
                        self.assertGreater(bottom, TASK["rim_mm"])
                    self.assertTrue(all(not f["touch"] for f in frames[-41:]))
                    self.assertGreaterEqual(frames[-1]["t_ms"] - frames[-41]["t_ms"], TASK["hold_ms"])

    def test_offset_changes_tcp_not_encoder_on_both_topologies(self):
        for axes, rail, y in [("xz", 3, 0), ("xyz", 0, 36)]:
            task = dict(TASK, target_mm=[80, y])
            body = dict(BODY, axes=axes, rail_y_mm=rail)
            frames, result = transport(task, body, 1, [4, -3, 2])
            self.assertEqual(result["verdict"], "pass", result)
            self.assertEqual(frames[0]["encoder_mm"], [0, rail, 140])
            for f in frames:
                np.testing.assert_allclose(np.subtract(f["tcp_mm"], f["encoder_mm"]),
                                           [4, -3, 2], atol=1e-8)
            np.testing.assert_allclose(frames[-1]["block_mm"], [80, y, 15], atol=1)

    def test_cancel_in_contact_preserves_partial_evidence_and_blocks_release(self):
        xml = build_xml(TASK, BODY, dict(offset_mm=[0, 0, 0], friction_scale=1, blind=False))
        route = plan(TASK, BODY, dict(offset_mm=[0, 0, 0], uncertainty_mm=.2))
        sim = Simulation(xml, route)
        t = sum(s["duration_ms"] for s in route[:4])
        for tick in range(1, t + 1):
            sim.step(tick)
        self.assertTrue(sim.query()["frame"]["touch"])
        self.assertEqual(sim.cancel(), "cancelled")
        before = sim.query()
        with self.assertRaises(ValueError):
            sim.step(t + 1)
        self.assertEqual(sim.query(), before)
        frame = before["frame"]
        self.assertGreater(frame["block_mm"][2] - frame["half_extent_mm"][2], TASK["rim_mm"])
        self.assertAlmostEqual(frame["block_mm"][2], route[3]["tcp_mm"][2], delta=1)
        self.assertEqual(sim.cancel(), "cancelled")


if __name__ == "__main__":
    unittest.main()
