"""Offline servo regression tests with independent, deliberately reordered axes."""
import json
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

import mujoco
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "toolchain" / "physical-design"))
from body_execute import Simulation, simulate


def fixture(moving_y=False):
    yjoint = '<joint name="y" axis="0 1 0"/>' if moving_y else ""
    ydrive = '<position name="y" joint="y" ctrlrange="-.11 .11"/>' if moving_y else ""
    return f"""<mujoco>
      <option timestep=".001" integrator="implicitfast"/>
      <default>
        <joint type="slide" damping="15"/>
        <position kp="1000" kv="20" forcerange="-6 6"/>
      </default>
      <worldbody>
        <geom type="plane" size="1 1 .1"/>
        <body name="block" pos="-.08 .01 .045">
          <freejoint/>
          <geom type="box" size=".015 .015 .015" mass=".065"/>
        </body>
        <body name="carriage" pos="0 {0 if moving_y else .01} 0" gravcomp="1">
          <joint name="z" axis="0 0 1"/>
          {yjoint}
          <joint name="x" axis="1 0 0"/>
          <inertial pos="0 0 0" mass=".2" diaginertia=".001 .001 .001"/>
          <site name="tcp" pos=".002 -.003 .004"/>
          <body pos=".002 -.003 .004" gravcomp="1">
            <joint name="left" axis="-1 0 0"/>
            <geom name="finger_l" type="box" pos="-.003 0 0" size=".003 .008 .01"/>
          </body>
          <body pos=".002 -.003 .004" gravcomp="1">
            <joint name="right" axis="1 0 0"/>
            <geom name="finger_r" type="box" pos=".003 0 0" size=".003 .008 .01"/>
          </body>
        </body>
      </worldbody>
      <actuator>
        <position name="right" joint="right" ctrlrange="0 .021"/>
        <position name="x" joint="x" ctrlrange="-.11 .11"/>
        {ydrive}
        <position name="left" joint="left" ctrlrange="0 .021"/>
        <position name="z" joint="z" ctrlrange="0 .18"/>
      </actuator>
    </mujoco>"""


def segment(phase="approach", duration=200, x=40, y=10, z=110, gap=36):
    return dict(phase=phase, duration_ms=duration, tcp_mm=[x, y, z], gap_mm=gap)


class ExecuteTests(unittest.TestCase):
    def test_independent_contact_faces_follow_geometry_even_with_reordered_actuators(self):
        sim = Simulation(fixture(moving_y=True), [segment()])
        poses = [sim.query()["frame"]]
        self.assertEqual(poses[0]["finger_offsets_mm"], [-21, 21])
        for tick in range(1, 201):
            frame = sim.step(tick)
            if frame is None:
                continue
            poses.append(frame)
            left, right = frame["finger_offsets_mm"]
            self.assertAlmostEqual(right - left, frame["gap_mm"], places=10)
            for name, offset, side in (("finger_l", left, -1), ("finger_r", right, 1)):
                pad = sim._data.geom(name)
                half = sim._model.geom(name).size[0]
                face = (pad.xpos[0] - side * half) * 1000
                self.assertAlmostEqual(frame["tcp_mm"][0] + offset, face, places=10)
        self.assertTrue(any(abs(sum(row["finger_offsets_mm"])) > 1e-5 for row in poses))
        poses[-1]["finger_offsets_mm"][0] = 0
        self.assertLess(sim.query()["frame"]["finger_offsets_mm"][0], 0)

    def test_encoder_is_unbiased_and_block_falls(self):
        for moving in (False, True):
            frames = simulate(fixture(moving), [segment(), segment("observe", 400)])
            self.assertEqual([f["t_ms"] for f in frames], list(range(0, 601, 10)))
            self.assertEqual(frames[0]["encoder_mm"], [0, 0 if moving else 10, 140])
            self.assertAlmostEqual(frames[0]["gap_mm"], 42)
            self.assertEqual(frames[0]["block_mm"], [-80, 10, 45])
            for frame in frames:
                np.testing.assert_allclose(np.subtract(frame["tcp_mm"], frame["encoder_mm"]),
                                           [2, -3, 4], atol=1e-8)
                self.assertTrue(frame["valid"])
                self.assertFalse(frame["touch"])
            self.assertLess(frames[-1]["block_mm"][2], 16)
            np.testing.assert_allclose(frames[-1]["encoder_mm"], [40, 10, 110], atol=.05)
            self.assertAlmostEqual(frames[-1]["gap_mm"], 36, delta=.05)
            self.assertEqual(frames[-1]["phase"], "observe")
            json.dumps(frames, allow_nan=False)

    def test_cancel_and_duplicate_stop_future_writes(self):
        for state in ("cancelled", "outcome_unknown"):
            sim = Simulation(fixture(), [segment()])
            sim.step(1)
            if state == "cancelled":
                sim.cancel()
            else:
                with self.assertRaises(ValueError):
                    sim.step(1)
            with self.assertRaises(ValueError):
                sim.step(2)
            self.assertEqual(sim.query()["state"], state)
            self.assertEqual(sim.query()["t_ms"], 1)

    def test_missing_feedback_locks_instance(self):
        sim = Simulation(fixture(), [segment()])
        with patch.object(mujoco, "mj_step", side_effect=RuntimeError("lost")):
            with self.assertRaises(RuntimeError):
                sim.step(1)
        self.assertEqual(sim.query()["state"], "outcome_unknown")
        with self.assertRaises(ValueError):
            sim.step(1)

    def test_bad_measurement_never_replaces_last_valid_frame(self):
        sim = Simulation(fixture(), [segment()])
        for tick in range(1, 10):
            sim.step(tick)
        forward = mujoco.mj_forward

        def corrupt(model, data):
            forward(model, data)
            data.site_xpos[model.site("tcp").id, 1] = float("nan")

        with patch.object(mujoco, "mj_forward", side_effect=corrupt):
            with self.assertRaisesRegex(ValueError, "invalid_observation"):
                sim.step(10)
        record = sim.query()
        self.assertEqual(record["state"], "outcome_unknown")
        self.assertEqual(record["frame"]["t_ms"], 0)
        self.assertEqual(sim.cancel(), "outcome_unknown")
        json.dumps(record, allow_nan=False)

    def test_unknown_clock_after_apply_and_out_of_order_request(self):
        sim = Simulation(fixture(), [segment()])
        step = mujoco.mj_step

        def bad_clock(model, data):
            step(model, data)
            data.time = float("nan")

        with patch.object(mujoco, "mj_step", side_effect=bad_clock):
            with self.assertRaisesRegex(ValueError, "invalid_physics_feedback"):
                sim.step(1)
        snapshot = sim.query()
        self.assertEqual(snapshot["state"], "outcome_unknown")
        self.assertEqual(snapshot["t_ms"], 0)
        self.assertEqual(snapshot["last_attempt_ms"], 1)
        with self.assertRaises(ValueError):
            sim.step(1)
        self.assertEqual(sim.query(), snapshot)

        other = Simulation(fixture(), [segment()])
        with self.assertRaisesRegex(ValueError, "unexpected_step"):
            other.step(2)
        self.assertIsNone(other.query()["last_attempt_ms"])
        self.assertEqual(other.query()["state"], "outcome_unknown")

    def test_bindings_and_closed_xml(self):
        for bad in (fixture().replace('timestep=".001"', 'timestep=".002"'),
                    fixture().replace('name="carriage"', 'name="wrong_carriage"'),
                    fixture().replace('name="left" joint="left"', 'name="left" joint="x"'),
                    fixture().replace('<worldbody>', '<include file="forbidden.xml"/><worldbody>')):
            with self.assertRaises(ValueError):
                Simulation(bad, [segment()])

    def test_quintic_commands_and_real_limits(self):
        samples = []
        step = mujoco.mj_step

        def inspect(model, data):
            samples.append([data.actuator(k).ctrl[0] * 1000 for k in ("x", "z", "left", "right")])
            step(model, data)

        with patch.object(mujoco, "mj_step", side_effect=inspect):
            frames = simulate(fixture(), [segment(duration=40, x=100, gap=10)])
        self.assertEqual(len(samples), 40)
        np.testing.assert_allclose(samples[9], np.array([0, 140, 21, 21])
                                   + .103515625 * np.array([100, -30, -16, -16]))
        np.testing.assert_allclose(samples[-1], [100, 110, 5, 5])
        self.assertLess(frames[-1]["encoder_mm"][0], 80)
        summary = frames[-1]["motion_summary"]
        self.assertEqual(summary["force_limit_n"]["x"], 6)
        self.assertEqual(summary["peak_force_n"]["x"], 6)
        self.assertGreater(summary["at_limit_ms"]["x"], 0)

    def test_free_block_required(self):
        with self.assertRaisesRegex(ValueError, "expected_free_block"):
            simulate(fixture().replace("<freejoint/>", ""), [segment()])

    def test_invalid_plan_refused_before_step(self):
        for bad in ([], [segment(duration=15)], [segment(gap=43)], [segment(x=float("nan"))],
                    [segment(), segment(x=-120)], [segment(y=11)], [segment(z=-1)]):
            with self.subTest(plan=bad), patch.object(mujoco, "mj_step") as step:
                with self.assertRaises(ValueError):
                    simulate(fixture(), bad)
                step.assert_not_called()

    def test_immutable_plan_terminal_snapshot_and_rotated_extent(self):
        xml = fixture().replace('name="block"', 'name="block" quat=".9238795325 0 0 .3826834324"')
        cmd = segment()
        sim = Simulation(xml, [cmd])
        cmd["tcp_mm"][0] = -90
        before = sim.query()["frame"]
        np.testing.assert_allclose(before["half_extent_mm"], [15 * 2**.5, 15 * 2**.5, 15])
        np.testing.assert_allclose(before["quat_wxyz"], [.9238795325, 0, 0, .3826834324])
        for tick in range(1, 201):
            frame = sim.step(tick)
        frame["encoder_mm"][0] = -999
        self.assertGreater(sim.query()["frame"]["encoder_mm"][0], 30)
        self.assertEqual(sim.cancel(), "completed")
        with self.assertRaises(ValueError):
            sim.step(201)


if __name__ == "__main__":
    unittest.main()
