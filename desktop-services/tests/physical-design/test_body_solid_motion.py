"""Compare solid reports with independent MuJoCo pad/rim geometry and contacts."""
import sys
import unittest
from importlib.util import find_spec
from math import sqrt
from pathlib import Path
from xml.etree import ElementTree as ET

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "toolchain" / "physical-design"))
from body_inputs import WORLD, normalize
from body_make import build_xml
from body_solid import audit


BODY = dict(axes="xz", span_mm=220, opening_mm=42, grip_force_n=.25,
            pad_friction=1.1, rail_y_mm=0)


def command(duration, z=30, gap=24, x=0, phase="lower"):
    return dict(phase=phase, tcp_mm=[x, 0, z], gap_mm=gap, duration_ms=duration)


def off_center(side, descent=50):
    # An intentionally off-axis closing stroke seats only one pad against
    # a heavy cube. The independent fingers cannot re-center before descent.
    task, _, _ = normalize(dict(task=dict(start_mm=[5*side, 0], target_mm=[74*side, 0], mass_g=200)))
    plan = [command(600, gap=42, phase="descend"), command(400, phase="close"),
            command(100, phase="close"), command(descent, z=10), command(80, z=10)]
    return task, plan


def gap_only(frames):
    return [{k: v for k, v in row.items() if k != "finger_offsets_mm"} for row in frames]


def measure(task, body, plan, finger, rim):
    import mujoco as mj
    import numpy as np
    from body_execute import Simulation

    sim = Simulation(build_xml(task, body, WORLD), plan)
    m, d = sim._model, sim._data
    a, b = m.geom(finger).id, m.geom(rim).id
    frames = [sim.query()["frame"]]
    peak, at_ms, force, depth = 0., None, 0., 0.
    for tick in range(1, sim.duration_ms + 1):
        pose = sim.step(tick)
        if pose is None:
            continue
        frames.append(pose)
        # Both parts have translation-only joints. Their world boxes give an
        # exact oracle that reads neither gap_mm nor finger_offsets_mm.
        lower = np.maximum(d.geom_xpos[a] - m.geom_size[a], d.geom_xpos[b] - m.geom_size[b])
        upper = np.minimum(d.geom_xpos[a] + m.geom_size[a], d.geom_xpos[b] + m.geom_size[b])
        overlap = np.maximum(0, upper - lower) * 1000
        volume = float(np.prod(overlap))
        if volume <= peak:
            continue
        peak, at_ms, depth = volume, tick, float(overlap.min())
        force = 0.
        wrench = np.empty(6)
        for index, contact in enumerate(d.contact):
            if set(contact.geom) == {a, b}:
                mj.mj_contactForce(m, d, index, wrench)
                force += float(wrench[0])
    return frames, peak, at_ms, force, depth


@unittest.skipUnless(find_spec("manifold3d") and find_spec("mujoco"), "optional simulation and solid engines")
class DynamicSolidAudit(unittest.TestCase):
    def test_pitch_tolerance_is_independent_of_tray_location(self):
        from body_execute import Simulation

        # A +Y pitch with c=4/5 and s=3/5 projects the 0.30 mm local
        # allowance to 0.42 mm. Translate the same near-tangent contact
        # along a 600 mm rail without changing the depth relative to the rim.
        body = dict(BODY, span_mm=600)
        for x in (-260, 80, 290):
            for depth in (.41998, .42, .42002):
                with self.subTest(target=x, depth=depth):
                    start = x - 45 + 21 - depth
                    task, _, world = normalize(dict(task=dict(start_mm=[start, 0],
                                                               target_mm=[x, 0], rim_mm=22)))
                    root = ET.fromstring(build_xml(task, body, world))
                    block = root.find(".//body[@name='block']")
                    block.set("pos", f"{start/1000} 0 .024")
                    block.set("quat", f"{3/sqrt(10)} 0 {1/sqrt(10)} 0")
                    sim = Simulation(ET.tostring(root, encoding="unicode"), [command(20, 140, 42)])
                    frame = sim.query()["frame"]
                    self.assertAlmostEqual(frame["half_extent_mm"][0], 21)
                    report = audit(task, body, [frame])
                    if depth <= .42:
                        self.assertEqual(report["status"], "clear")
                    else:
                        self.assertEqual(report["pair"], "block:rim_x_min")
                        # The 22 mm rim covers the entire intersecting triangular prism.
                        volume = 30 * depth**2 / (2 * .8 * .6)
                        self.assertAlmostEqual(report["peak_mm3"], volume, delta=1e-6)

    def test_single_pad_contact_then_wall_strike_on_each_side(self):
        from body_observation import observe

        for side, pad, wall in [(1, "finger_r", "rim_x_min"), (-1, "finger_l", "rim_x_max")]:
            with self.subTest(side=side):
                task, plan = off_center(side)
                frames, peak, at_ms, force, depth = measure(task, BODY, plan, pad, wall)
                seated = frames[110]
                self.assertGreater(seated["finger_n"][int(side > 0)], 0)
                self.assertEqual(seated["finger_n"][int(side < 0)], 0)
                self.assertGreater(side * sum(seated["finger_offsets_mm"]) / 2, 3)
                self.assertGreater(depth, .30)
                self.assertGreater(force, 0)
                report = audit(task, BODY, frames)
                self.assertEqual(report["status"], "interference")
                self.assertEqual(report["pair"], pad + ":" + wall)
                self.assertEqual(report["at_ms"], at_ms)
                self.assertAlmostEqual(report["peak_mm3"], peak, delta=1e-6)
                old = gap_only(frames)
                self.assertEqual(audit(task, BODY, old)["status"], "clear")
                self.assertEqual([observe(f, False) for f in frames],
                                 [observe(f, False) for f in old])

    def test_blocked_finger_retracts_and_removes_a_spurious_strike(self):
        task, _, _ = normalize(dict(task=dict(start_mm=[-80, 0], target_mm=[80, 0])))
        body = dict(BODY, grip_force_n=1)
        plan = [command(600, 15, 42), command(300, 15, 42, 8), command(100, 15, 42, 8)]
        frames, peak, _, force, depth = measure(task, body, plan, "finger_r", "rim_x_min")
        self.assertGreater(peak, 0)
        self.assertGreater(force, 0)
        self.assertLess(depth, .30)
        self.assertEqual(audit(task, body, frames)["status"], "clear")
        self.assertEqual(audit(task, body, gap_only(frames))["status"], "interference")

    def test_long_settling_tail_must_not_hide_a_late_single_sample_strike(self):
        from body_execute import simulate
        # Second trace leaves room for exactly one final resting pose.
        for delay, moving in [(5000, 622), (9010, 1023)]:
            with self.subTest(moving=moving):
                task, plan = off_center(1, descent=30)
                task["hold_ms"] = 5860
                plan.insert(0, command(delay, 140, 42, phase="approach"))
                plan.append(command(6060, z=10, phase="observe"))
                frames = simulate(build_xml(task, BODY, WORLD), plan)
                self.assertEqual(len(frames), moving + 606)
                self.assertEqual(frames[moving]["phase"], "observe")
                active = audit(task, BODY, frames[:moving])
                self.assertEqual(active["at_ms"], delay + 1120)
                report = audit(task, BODY, frames)
                self.assertEqual(report["samples"], 1024)
                self.assertEqual(report["at_ms"], active["at_ms"])
                self.assertEqual(report["pair"], active["pair"])
                self.assertAlmostEqual(report["peak_mm3"], active["peak_mm3"], delta=1e-6)
