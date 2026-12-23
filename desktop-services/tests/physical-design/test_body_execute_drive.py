"""Cross-check electrical accounting using pre-step joint kinematics and bounded effort."""
import json
from math import fsum, sqrt
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

import mujoco as mj

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "toolchain" / "physical-design"))
import body_execute as engine
from body_choice import plan
from body_make import build_xml
from test_body_execute import fixture, segment
from test_body_execute_contact import TASK, BODY


class DriveTests(unittest.TestCase):
    def test_one_run_unchanged_frames_and_independent_integral(self):
        for moving in (False, True):
            xml = fixture(moving)
            route = [segment(duration=90), segment("return", 150, x=-15, z=125)]
            baseline = engine.simulate(xml, route)
            samples = []
            real_step = mj.mj_step

            def measure(model, data):
                # This fixture has unit transmissions. Read joint speeds before mj_step.
                names = [model.actuator(i).name for i in range(model.nu)]
                speed = {name: float(data.joint(name).qvel[0]) for name in names}
                real_step(model, data)
                samples.append({name: (float(data.actuator(name).force[0]), speed[name])
                                for name in names})

            with patch.object(mj, "mj_step", side_effect=measure):
                frames, electrical = engine.simulate_with_drive(xml, route)
            self.assertEqual(frames, baseline)
            self.assertEqual(len(samples), 240)
            self.assertEqual(electrical["duration_ms"], 240)
            self.assertEqual(set(electrical["axes"]), set(samples[0]))
            self.assertNotIn("electrical", frames[-1])
            self.assertEqual(set(frames[-1]["motion_summary"]),
                             {"at_limit_ms", "force_limit_n", "peak_force_n"})
            total_loss = total_work = 0.
            for name, axis in electrical["axes"].items():
                k = axis["force_constant_n_per_a"]
                r = axis["resistance_ohm"]
                self.assertGreater(min(k, r), 0)
                current = [row[name][0] / k for row in samples]
                squares = fsum(i*i for i in current)
                work = fsum(max(0., force * v) for force, v in
                            (row[name] for row in samples)) / 1000
                self.assertAlmostEqual(axis["last_current_a"], current[-1], places=11)
                self.assertAlmostEqual(axis["peak_current_a"], max(map(abs, current)), places=11)
                self.assertAlmostEqual(axis["rms_current_a"], sqrt(squares/240), places=11)
                self.assertAlmostEqual(axis["copper_loss_j"], squares*r/1000, places=11)
                self.assertAlmostEqual(axis["positive_work_j"], work, places=11)
                total_loss += squares*r/1000
                total_work += work
            self.assertGreater(min(total_loss, total_work), 0)
            self.assertAlmostEqual(electrical["copper_loss_j"], total_loss, places=11)
            self.assertAlmostEqual(electrical["positive_work_j"], total_work, places=11)
            json.dumps(electrical, allow_nan=False)

    def test_stationary_grasp_heats_windings(self):
        xml = build_xml(TASK, BODY, dict(offset_mm=[0, 0, 0], friction_scale=1, blind=False))
        route = plan(TASK, BODY, dict(offset_mm=[0, 0, 0], uncertainty_mm=.15))[:3]
        route.append(dict(route[-1], phase="hold", duration_ms=500))
        sim = engine.Simulation(xml, route)
        for t in range(1, sim.duration_ms - 200 + 1):
            sim.step(t)
        before = sim.query()
        for t in range(sim.duration_ms - 200 + 1, sim.duration_ms + 1):
            sim.step(t)
        after = sim.query()
        self.assertTrue(before["frame"]["touch"] and after["frame"]["touch"])
        for finger in ("left", "right"):
            a = before["electrical"]["axes"][finger]
            b = after["electrical"]["axes"][finger]
            heat = b["copper_loss_j"] - a["copper_loss_j"]
            work = b["positive_work_j"] - a["positive_work_j"]
            self.assertGreater(heat, .01)
            self.assertAlmostEqual(heat, .2*b["last_current_a"]**2*b["resistance_ohm"], delta=1e-5)
            self.assertLess(work, 1e-6)

    def test_cancellation_partial_progress_and_unknown_do_not_add_ticks(self):
        sim = engine.Simulation(fixture(), [segment()])
        self.assertEqual(sim.query()["electrical"]["duration_ms"], 0)
        for t in range(1, 18):
            sim.step(t)
        measured = sim.query()["electrical"]
        self.assertEqual(measured["duration_ms"], 17)
        measured["axes"]["left"]["copper_loss_j"] = -1
        sim.cancel()
        before = sim.query()["electrical"]
        self.assertGreaterEqual(before["axes"]["left"]["copper_loss_j"], 0)
        with self.assertRaises(ValueError):
            sim.step(18)
        self.assertEqual(sim.query()["electrical"], before)

        sim = engine.Simulation(fixture(), [segment()])
        sim.step(1)
        with self.assertRaises(ValueError):
            sim.step(1)
        self.assertEqual(sim.query()["electrical"]["duration_ms"], 1)

    def test_virtual_gravity_compensation_is_not_a_winding_current(self):
        xml = build_xml(TASK, BODY, dict(offset_mm=[0, 0, 0], friction_scale=1, blind=False))
        idle = segment("idle", 200, x=0, y=0, z=140, gap=BODY["opening_mm"])
        _, electrical = engine.simulate_with_drive(xml, [idle])
        self.assertLess(electrical["axes"]["z"]["peak_current_a"], 1e-10)
        self.assertLess(electrical["copper_loss_j"], 1e-12)
        self.assertLess(electrical["positive_work_j"], 1e-12)

    def test_missing_velocity_retains_only_measured_drive_ticks(self):
        sim = engine.Simulation(fixture(), [segment()])
        sim.step(1)
        before = sim.query()["electrical"]
        real_step = mj.mj_step

        def corrupt(model, data):
            real_step(model, data)
            data.actuator_velocity[0] = float("nan")

        with patch.object(mj, "mj_step", side_effect=corrupt):
            with self.assertRaisesRegex(ValueError, "invalid_actuator_velocity"):
                sim.step(2)
        self.assertEqual(sim.query()["state"], "outcome_unknown")
        self.assertEqual(sim.query()["electrical"], before)


if __name__ == "__main__":
    unittest.main()
