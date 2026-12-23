"""NWP-03 acceptance: declarative controllers, perturbation windows and the gate.

The suite runs under the isolated simulation interpreter:

    python -I -B -m unittest discover -s desktop-services/tests/embodiment \
        -p 'test_controllers.py' -v

``-I`` keeps the repository root off ``sys.path``; the bootstrap below adds the
toolchain directories explicitly so the test is reproducible from a clean shell.
"""

from __future__ import annotations

import json
import math
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

import mujoco
import numpy as np

REPO_ROOT = Path(__file__).resolve().parents[3]
TOOLCHAIN = REPO_ROOT / "desktop-services" / "toolchain"
SCRATCH = REPO_ROOT / "_workspace" / "tmp" / "nwp03-tests"
SCRATCH.mkdir(parents=True, exist_ok=True)
sys.path.insert(0, str(TOOLCHAIN))
sys.path.insert(0, str(TOOLCHAIN / "embodiment"))

from controllers import (  # noqa: E402
    ControllerError,
    ModelMeta,
    PassiveController,
    PdLawController,
    StateMachineController,
    TrajectoryController,
)
from receipt import verify_run_receipt  # noqa: E402
from runner import RunnerError, _Perturbation, _apply_perturbations, model_meta, run_simulation  # noqa: E402
from sandbox_controller import (  # noqa: E402
    SandboxCancelled,
    SandboxController,
    SandboxDenied,
    SandboxProtocolError,
)

CARTPOLE_XML = """<mujoco model="cartpole">
  <option timestep="0.002" integrator="implicitfast" gravity="0 0 -9.81"/>
  <worldbody>
    <geom name="floor" type="plane" size="3 3 .1" rgba=".8 .8 .8 1"/>
    <body name="cart" pos="0 0 .1">
      <joint name="slider" type="slide" axis="1 0 0" damping="0.05"/>
      <geom name="cart_geom" type="box" size=".12 .08 .06" mass="1"/>
      <body name="pole" pos="0 0 .06">
        <joint name="hinge" type="hinge" axis="0 1 0" damping="0.001"/>
        <geom name="pole_geom" type="capsule" fromto="0 0 0 0 0 .5" size=".02" mass=".1"/>
      </body>
    </body>
  </worldbody>
  <actuator><motor name="drive" joint="slider" ctrlrange="-40 40" gear="1"/></actuator>
</mujoco>"""

FINGER_XML = """<mujoco model="finger_contact">
  <option timestep="0.002" integrator="implicitfast"/>
  <worldbody>
    <geom name="floor" type="plane" size="2 2 .1"/>
    <body name="block" pos="0 0 .03">
      <freejoint name="block_free"/>
      <geom name="block" type="box" size=".03 .03 .03" mass=".05"/>
    </body>
    <body name="finger" pos="-.2 0 .03">
      <joint name="finger_slide" type="slide" axis="1 0 0" range="0 .3" damping="1"/>
      <geom name="finger_geom" type="box" size=".01 .02 .03" mass=".1"/>
    </body>
  </worldbody>
  <actuator>
    <position name="finger_drive" joint="finger_slide" kp="200" ctrlrange="0 .35" forcerange="-25 25"/>
  </actuator>
</mujoco>"""

TWO_JOINT_XML = """<mujoco model="two_joint">
  <option timestep="0.002" integrator="implicitfast"/>
  <worldbody>
    <body name="left_slider" pos="0 0 .1">
      <joint name="left" type="slide" axis="1 0 0"/>
      <geom name="left_geom" type="box" size=".05 .05 .05" mass=".2"/>
    </body>
    <body name="right_slider" pos="0 .3 .1">
      <joint name="right" type="slide" axis="1 0 0"/>
      <geom name="right_geom" type="box" size=".05 .05 .05" mass=".2"/>
    </body>
  </worldbody>
  <actuator>
    <motor name="left_drive" joint="left" ctrlrange="-1 1"/>
    <motor name="right_drive" joint="right" ctrlrange="-1 1"/>
  </actuator>
  <sensor>
    <jointpos name="left_pos" joint="left"/>
    <jointpos name="right_pos" joint="right"/>
  </sensor>
</mujoco>"""


def _model(xml: str):
    return mujoco.MjModel.from_xml_string(xml)


def _meta(xml: str) -> ModelMeta:
    return ModelMeta(model_meta(_model(xml)))


def _observation(time_s: float, qpos, qvel, ctrl=(0.0,), sensor=()) -> dict:
    return {
        "t_s": time_s,
        "qpos": np.asarray(qpos, dtype=float),
        "qvel": np.asarray(qvel, dtype=float),
        "ctrl": np.asarray(ctrl, dtype=float),
        "sensor": np.asarray(sensor, dtype=float),
    }


def _read_replay(run_dir: Path):
    meta = json.loads((run_dir / "replay.v1.json").read_text(encoding="utf-8"))
    stride = meta["frameStrideBytes"] // 4
    raw = np.fromfile(run_dir / "replay.v1.bin", dtype="<f4").reshape(-1, stride)
    arrays = {}
    cursor = 0
    for row in meta["frameLayout"]:
        arrays[row["field"]] = raw[:, cursor:cursor + row["count"]]
        cursor += row["count"]
    return meta, arrays


class DeclarativeControllerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.cartpole = _model(CARTPOLE_XML)
        cls.meta = ModelMeta(model_meta(cls.cartpole))
        cls.two_joint = _model(TWO_JOINT_XML)
        cls.two_meta = ModelMeta(model_meta(cls.two_joint))

    def test_passive_is_zero(self):
        controller = PassiveController({}, self.meta)
        command = controller.step(_observation(0.0, [0.0, 0.0], [0.0, 0.0]))
        np.testing.assert_array_equal(command, np.zeros(1))

    def test_trajectory_interpolations_differ(self):
        expected = {"linear": 2.5, "cubic": 1.5625, "quintic": 1.03515625, "step": 0.0}
        for mode, value in expected.items():
            with self.subTest(mode=mode):
                controller = TrajectoryController(
                    {"interpolation": mode, "segments": [{"duration_s": 1.0,
                                                          "targets": {"drive": 10.0}}]},
                    self.meta,
                )
                controller.step(_observation(0.0, [0.0, 0.0], [0.0, 0.0]))
                command = controller.step(_observation(0.25, [0.0, 0.0], [0.0, 0.0]))
                self.assertAlmostEqual(float(command[0]), value, places=6)

    def test_trajectory_clamps_and_rejects(self):
        clamped = TrajectoryController(
            {"interpolation": "linear", "clamp": "model",
             "segments": [{"duration_s": 1.0, "targets": {"drive": 100.0}}]},
            self.meta,
        )
        clamped.step(_observation(0.0, [0.0, 0.0], [0.0, 0.0]))
        self.assertEqual(float(clamped.step(_observation(0.5, [0.0, 0.0], [0.0, 0.0]))[0]), 40.0)
        events = clamped.drain_events()
        self.assertIn("ctrl_clamped", [event["type"] for event in events])

        rejected = TrajectoryController(
            {"interpolation": "linear", "clamp": "reject",
             "segments": [{"duration_s": 1.0, "targets": {"drive": 100.0}}]},
            self.meta,
        )
        with self.assertRaises(ControllerError) as raised:
            rejected.step(_observation(0.0, [0.0, 0.0], [0.0, 0.0]))
        self.assertEqual(raised.exception.code, "trajectory_target_out_of_range")

    def test_pd_law_uses_explicit_error_terms(self):
        controller = PdLawController(
            {"axes": [{"actuator": "drive", "terms": [
                {"channel": "joint:hinge", "kp": 2.0, "kv": 3.0, "target": 1.0},
            ]}]},
            self.meta,
        )
        command = controller.step(_observation(0.0, [0.0, 0.5], [0.0, 2.0]))
        self.assertAlmostEqual(float(command[0]), -5.0, places=9)

    def test_pd_law_shorthand_targets_actuator_joint(self):
        controller = PdLawController(
            {"kp": {"drive": 4.0}, "kv": {"drive": 2.0}, "targets": {"drive": 1.0}},
            self.meta,
        )
        command = controller.step(_observation(0.0, [0.25, 0.0], [0.5, 0.0]))
        self.assertAlmostEqual(float(command[0]), 2.0, places=9)

    def test_pd_law_bias_is_applied_once(self):
        controller = PdLawController(
            {"kp": {"drive": 2.0}, "bias": {"drive": 3.0}},
            self.meta,
        )
        command = controller.step(_observation(0.0, [0.0, 0.0], [0.0, 0.0]))
        self.assertAlmostEqual(float(command[0]), 3.0, places=9)

    def test_state_machine_declares_contact_requirement(self):
        controller = StateMachineController(
            {"initial": "a", "states": {"a": {"ctrl": {"drive": 1.0},
             "transitions": [{"to": "b", "when": {"contact": {"minNormalN": 1.0}}}]},
             "b": {"ctrl": {"drive": 0.0}}}},
            self.meta,
        )
        self.assertTrue(controller.needs_contacts)
        controller.step(_observation(0.0, [0.0, 0.0], [0.0, 0.0],
                                     sensor=(), ctrl=(0.0,)))
        events = controller.drain_events()
        self.assertEqual(events[0]["type"], "state_transition")
        self.assertEqual(events[0]["to"], "a")

    def test_trajectory_multi_segment_keeps_unmapped_actuators(self):
        controller = TrajectoryController(
            {"interpolation": "linear", "segments": [
                {"duration_s": 1.0, "targets": {"left_drive": 1.0}},
                {"duration_s": 1.0, "targets": {"right_drive": 1.0}},
                {"duration_s": 1.0, "targets": {"left_drive": 0.0, "right_drive": 0.0}},
            ]},
            self.two_meta,
        )
        controller.step(_observation(0.0, [0.0, 0.0], [0.0, 0.0], ctrl=(0.0, 0.0)))
        np.testing.assert_allclose(
            controller.step(_observation(0.5, [0.0, 0.0], [0.0, 0.0], ctrl=(0.0, 0.0)),
                            ), [0.5, 0.0], atol=1e-12)
        np.testing.assert_allclose(
            controller.step(_observation(1.5, [0.0, 0.0], [0.0, 0.0], ctrl=(0.0, 0.0)),
                            ), [1.0, 0.5], atol=1e-12)
        np.testing.assert_allclose(
            controller.step(_observation(3.0, [0.0, 0.0], [0.0, 0.0], ctrl=(0.0, 0.0)),
                            ), [0.0, 0.0], atol=1e-12)
        segments = [event["segment"] for event in controller.drain_events()
                    if event["type"] == "trajectory_segment"]
        self.assertEqual(segments, [0, 1, 2])

    def test_trajectory_clamp_map_covers_named_and_open_actuators(self):
        controller = TrajectoryController(
            {"interpolation": "linear",
             "clamp": {"left_drive": [-0.4, 0.4], "right_drive": "none"},
             "segments": [{"duration_s": 1.0,
                           "targets": {"left_drive": 1.0, "right_drive": 2.0}}]},
            self.two_meta,
        )
        controller.step(_observation(0.0, [0.0, 0.0], [0.0, 0.0], ctrl=(0.0, 0.0)))
        command = controller.step(_observation(1.0, [0.0, 0.0], [0.0, 0.0], ctrl=(0.0, 0.0)))
        np.testing.assert_allclose(command, [0.4, 2.0], atol=1e-12)
        clamped = [event for event in controller.drain_events() if event["type"] == "ctrl_clamped"]
        self.assertEqual([event["actuator"] for event in clamped], ["left_drive"])

    def test_pd_law_sensor_channel_and_time_varying_target(self):
        controller = PdLawController(
            {"axes": [{"actuator": "left_drive", "terms": [{
                "channel": "sensor:left_pos", "kp": 2.0,
                "target": [{"t_s": 0.0, "value": 0.0}, {"t_s": 1.0, "value": 0.5}],
            }]}]},
            self.two_meta,
        )
        command = controller.step(_observation(
            0.5, [0.0, 0.0], [0.0, 0.0], ctrl=(0.0, 0.0), sensor=(0.2, 0.0),
        ))
        self.assertAlmostEqual(float(command[0]), 0.1, places=9)

    def test_pd_law_shorthand_global_clamp(self):
        controller = PdLawController(
            {"kp": {"drive": 4.0}, "targets": {"drive": 1.0}, "clamp": [-0.5, 0.5]},
            self.meta,
        )
        command = controller.step(_observation(0.0, [0.0, 0.0], [0.0, 0.0]))
        self.assertEqual(float(command[0]), 0.5)
        self.assertIn("ctrl_clamped",
                      [event["type"] for event in controller.drain_events()])

    def test_pd_law_terms_share_one_sensor_velocity_sample(self):
        controller = PdLawController(
            {"axes": [{"actuator": "left_drive", "clamp": "none", "terms": [
                {"channel": "sensor:left_pos", "kp": 1.0, "target": 0.0},
                {"channel": "sensor:left_pos", "kv": 1.0, "targetVelocity": 0.0},
            ]}]},
            self.two_meta,
        )
        first = controller.step(_observation(
            0.0, [0.0, 0.0], [0.0, 0.0], ctrl=(0.0, 0.0), sensor=(0.1, 0.0),
        ))
        self.assertAlmostEqual(float(first[0]), -0.1, places=9)
        second = controller.step(_observation(
            0.1, [0.0, 0.0], [0.0, 0.0], ctrl=(0.0, 0.0), sensor=(0.2, 0.0),
        ))
        self.assertAlmostEqual(float(second[0]), -1.2, places=9)

    def test_pd_law_explicit_clamp_limits_the_axis(self):
        controller = PdLawController(
            {"axes": [{"actuator": "left_drive", "clamp": {"left_drive": [-0.05, 0.05]},
                       "terms": [{"channel": "sensor:left_pos", "kp": 2.0, "target": 0.5}]}]},
            self.two_meta,
        )
        command = controller.step(_observation(
            0.0, [0.0, 0.0], [0.0, 0.0], ctrl=(0.0, 0.0), sensor=(0.0, 0.0),
        ))
        self.assertEqual(float(command[0]), 0.05)
        events = controller.drain_events()
        self.assertIn("ctrl_clamped", [event["type"] for event in events])

    def test_state_machine_time_joint_sensor_and_combinators(self):
        spec = {
            "initial": "wait",
            "states": {
                "wait": {
                    "ctrl": {"left_drive": 0.0},
                    "transitions": [{"to": "go", "when": {"all": [
                        {"time": {"min": 0.5}},
                        {"not": {"sensor": {"name": "left_pos", "min": 9.0}}},
                        {"any": [
                            {"joint": {"name": "left", "min": 0.2}},
                            {"sensor": {"name": "left_pos", "max": -9.0}},
                        ]},
                    ]}}],
                    "timeout_s": 2.0, "timeout_to": "timeout",
                },
                "go": {"ctrl": {"left_drive": 0.5}},
                "timeout": {"ctrl": {"left_drive": -0.5}},
            },
        }
        controller = StateMachineController(spec, self.two_meta)
        controller.step(_observation(0.0, [0.0, 0.0], [0.0, 0.0], ctrl=(0.0, 0.0), sensor=(0.0, 0.0)))
        controller.step(_observation(0.3, [0.3, 0.0], [0.0, 0.0], ctrl=(0.0, 0.0), sensor=(0.0, 0.0)))
        controller.step(_observation(0.6, [0.3, 0.0], [0.0, 0.0], ctrl=(0.0, 0.0), sensor=(0.0, 0.0)))
        events = [event for event in controller.drain_events() if event["type"] == "state_transition"]
        self.assertEqual([(event["from"], event["to"]) for event in events],
                         [(None, "wait"), ("wait", "go")])
        self.assertEqual(events[1]["condition"]["all"][2]["any"][0]["joint"]["min"], 0.2)
        self.assertEqual(float(controller.step(_observation(
            0.7, [0.3, 0.0], [0.0, 0.0], ctrl=(0.0, 0.0), sensor=(0.0, 0.0),
        ))[0]), 0.5)

    def test_state_machine_timeout_protection(self):
        spec = {
            "initial": "wait",
            "states": {
                "wait": {"ctrl": {"left_drive": 0.0},
                         "timeout_s": 0.5, "timeout_to": "done"},
                "done": {"ctrl": {"left_drive": 0.0}},
            },
        }
        controller = StateMachineController(spec, self.two_meta)
        controller.step(_observation(0.0, [0.0, 0.0], [0.0, 0.0], ctrl=(0.0, 0.0)))
        controller.step(_observation(0.3, [0.0, 0.0], [0.0, 0.0], ctrl=(0.0, 0.0)))
        controller.step(_observation(0.6, [0.0, 0.0], [0.0, 0.0], ctrl=(0.0, 0.0)))
        events = [event for event in controller.drain_events() if event["type"] == "state_transition"]
        self.assertEqual(events[-1]["reason"], "timeout")
        self.assertEqual(events[-1]["to"], "done")

    def test_state_machine_hold_requires_a_continuous_window(self):
        spec = {
            "initial": "wait",
            "states": {
                "wait": {"ctrl": {"left_drive": 0.0},
                         "transitions": [{"to": "go", "when": {"always": True}, "hold_s": 0.05}]},
                "go": {"ctrl": {"left_drive": 0.5}},
            },
        }
        controller = StateMachineController(spec, self.two_meta)
        controller.step(_observation(0.0, [0.0, 0.0], [0.0, 0.0], ctrl=(0.0, 0.0)))
        controller.step(_observation(0.01, [0.0, 0.0], [0.0, 0.0], ctrl=(0.0, 0.0)))
        controller.step(_observation(0.03, [0.0, 0.0], [0.0, 0.0], ctrl=(0.0, 0.0)))
        controller.step(_observation(0.06, [0.0, 0.0], [0.0, 0.0], ctrl=(0.0, 0.0)))
        events = [event for event in controller.drain_events() if event["type"] == "state_transition"]
        self.assertEqual(events[-1]["to"], "go")

    def test_state_machine_contact_body_pair(self):
        controller = StateMachineController(
            {"initial": "free", "states": {
                "free": {"ctrl": {"finger_drive": 0.0}, "transitions": [{
                    "to": "touch", "when": {"contact": {
                        "bodyA": "finger", "bodyB": "block", "minNormalN": 0.5,
                    }},
                }]},
                "touch": {"ctrl": {"finger_drive": 0.0}},
            }},
            _meta(FINGER_XML),
        )
        controller.step(_observation(0.0, [0.0, 0.0], [0.0, 0.0], ctrl=(0.0,)))
        controller.step({
            **_observation(0.01, [0.0, 0.0], [0.0, 0.0], ctrl=(0.0,)),
            "contacts": [{"geomA": "finger_geom", "geomB": "block",
                          "bodyA": "finger", "bodyB": "block",
                          "normalN": 0.2, "tangentN": 0.0}],
        })
        below = [event for event in controller.drain_events() if event["type"] == "state_transition"]
        self.assertEqual(below[-1]["to"], "free", "force below the threshold must not switch")
        controller.step({
            **_observation(0.02, [0.0, 0.0], [0.0, 0.0], ctrl=(0.0,)),
            "contacts": [{"geomA": "finger_geom", "geomB": "block",
                          "bodyA": "finger", "bodyB": "block",
                          "normalN": 1.2, "tangentN": 0.0}],
        })
        events = [event for event in controller.drain_events() if event["type"] == "state_transition"]
        self.assertEqual(events[-1]["to"], "touch")

    def test_state_machine_pd_state_and_unmapped_actuators(self):
        controller = StateMachineController(
            {"initial": "hold", "states": {
                "hold": {"ctrl": {"left_drive": 0.0},
                         "transitions": [{"to": "track", "when": {"time": {"min": 0.1}}}]},
                "track": {"pd": {"axes": [{
                    "actuator": "left_drive", "clamp": "none", "terms": [{
                        "channel": "joint:left", "kp": 1.0, "target": 0.5,
                    }],
                }]}},
            }},
            self.two_meta,
        )
        first = controller.step(_observation(0.0, [0.0, 0.0], [0.0, 0.0], ctrl=(0.0, 0.3)))
        np.testing.assert_allclose(first, [0.0, 0.3], atol=1e-12)
        controller.step(_observation(0.1, [0.0, 0.0], [0.0, 0.0], ctrl=(0.0, 0.3)))
        third = controller.step(_observation(0.2, [0.0, 0.0], [0.0, 0.0], ctrl=(0.0, 0.3)))
        np.testing.assert_allclose(third, [0.5, 0.3], atol=1e-12)
        events = [event for event in controller.drain_events() if event["type"] == "state_transition"]
        self.assertEqual(events[-1]["to"], "track")

    def test_no_task_specific_hardcoding(self):
        source_root = TOOLCHAIN / "embodiment"
        forbidden = ("block_mm", "tray_inner_mm", "finger_offsets_mm", "bar_z_mm", "links_mm")
        for name in ("controllers.py", "sandbox_controller.py", "runner.py"):
            text = (source_root / name).read_text(encoding="utf-8").lower()
            for token in forbidden:
                self.assertNotIn(token, text, f"{name} hardcodes task field {token}")


class PerturbationWindowTests(unittest.TestCase):
    def test_force_exists_only_inside_the_declared_window(self):
        model = _model(CARTPOLE_XML)
        data = mujoco.MjData(model)
        row = _Perturbation({"t_s": 0.1, "duration_s": 0.2, "body": "cart",
                             "force_n": [3.0, 0.0, 0.0], "torque_nm": [0.0, 1.0, 0.0]},
                            model, 0)
        cart = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_BODY, "cart")
        _apply_perturbations(data, [row], 0.0)
        self.assertTrue(np.allclose(data.xfrc_applied, 0.0))
        _apply_perturbations(data, [row], 0.2)
        np.testing.assert_allclose(data.xfrc_applied[cart, :3], [3.0, 0.0, 0.0])
        np.testing.assert_allclose(data.xfrc_applied[cart, 3:], [0.0, 1.0, 0.0])
        _apply_perturbations(data, [row], 0.35)
        self.assertTrue(np.allclose(data.xfrc_applied, 0.0))


class RunnerAcceptanceTests(unittest.TestCase):
    def test_cartpole_recovers_from_side_impact(self):
        spec = {"axes": [{"actuator": "drive", "clamp": "model", "terms": [
            {"channel": "joint:hinge", "kp": -190.0, "kv": -30.0, "target": 0.0},
            {"channel": "joint:slider", "kp": 6.0, "kv": 1.0, "target": 0.0},
        ]}]}
        with tempfile.TemporaryDirectory(dir=SCRATCH, ignore_cleanup_errors=True) as workspace:
            result = run_simulation(
                workspace_dir=workspace, mjcf_xml=CARTPOLE_XML, duration_s=6.0,
                sample_hz=100.0, controller={"kind": "pd_law", "spec": spec},
                perturbations=[{"t_s": 2.5, "duration_s": 0.1, "body": "cart",
                                "force_n": [15.0, 0.0, 0.0]}],
                run_id="test_cartpole_impact",
            )
            self.assertEqual(result["status"], "completed")
            self.assertEqual(result["physicsWarnings"], [])
            self.assertEqual(result["controller"]["kind"], "pd_law")
            self.assertGreaterEqual(result["frameCount"], 600)
            verify_run_receipt(Path(result["runDir"]))
            meta, arrays = _read_replay(Path(result["runDir"]))
            angle = arrays["qpos"][:, 1]
            position = arrays["qpos"][:, 0]
            self.assertLess(float(np.abs(angle[-300:]).max()), 0.08,
                            "cart-pole must stay upright for the last 3 seconds")
            self.assertLess(abs(float(position[-1])), 1.0)
            kinds = [event["kind"] for event in meta["sparseEvents"]]
            self.assertIn("perturbation_start", kinds)
            self.assertIn("perturbation_end", kinds)

    def test_contact_state_machine_switches_on_force(self):
        spec = {
            "initial": "approach",
            "states": {
                "approach": {
                    "ctrl": {"finger_drive": 0.34},
                    "transitions": [{
                        "to": "pressed",
                        "when": {"contact": {"geomA": "finger_geom", "geomB": "block",
                                             "minNormalN": 1.0}},
                        "hold_s": 0.01,
                    }],
                    "timeout_s": 2.0, "timeout_to": "missed",
                },
                "pressed": {
                    "ctrl": {"finger_drive": 0.1},
                    "transitions": [{"to": "settled", "when": {"after_s": 0.5}}],
                    "timeout_s": 2.0, "timeout_to": "settled",
                },
                "settled": {"ctrl": {"finger_drive": 0.1}},
                "missed": {"ctrl": {"finger_drive": 0.0}},
            },
        }
        with tempfile.TemporaryDirectory(dir=SCRATCH, ignore_cleanup_errors=True) as workspace:
            result = run_simulation(
                workspace_dir=workspace, mjcf_xml=FINGER_XML, duration_s=1.5,
                sample_hz=200.0, controller={"kind": "state_machine", "spec": spec},
                run_id="test_contact_state_machine",
            )
            self.assertEqual(result["status"], "completed")
            verify_run_receipt(Path(result["runDir"]))
            meta, _ = _read_replay(Path(result["runDir"]))
            transitions = [event for event in meta["sparseEvents"]
                           if event["kind"] == "state_transition"]
            self.assertEqual(transitions[0]["data"]["to"], "approach")
            pressed = next(event for event in transitions
                           if event["data"]["from"] == "approach")
            self.assertEqual(pressed["data"]["reason"], "condition")
            self.assertEqual(pressed["data"]["to"], "pressed")
            self.assertEqual(
                pressed["data"]["condition"]["contact"]["minNormalN"], 1.0)
            settled = next(event for event in transitions
                           if event["data"]["from"] == "pressed")
            self.assertEqual(settled["data"]["to"], "settled")

            model = _model(FINGER_XML)
            finger_geom = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_GEOM, "finger_geom")
            block_geom = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_GEOM, "block")
            qualifying = {}
            for frame in meta["contactFrames"]:
                for contact in frame["contacts"]:
                    pair = {contact["geomA"], contact["geomB"]}
                    if pair == {finger_geom, block_geom}:
                        qualifying[frame["frame"]] = max(
                            qualifying.get(frame["frame"], 0.0), contact["forceNormalN"])
            for offset in (0, 1, 2):
                self.assertGreaterEqual(
                    qualifying.get(pressed["frame"] - offset, 0.0), 1.0,
                    "contact force did not stay above the threshold through the hold window",
                )

    def test_cancelled_run_seals_as_aborted(self):
        cancel = threading.Event()
        cancel.set()
        with tempfile.TemporaryDirectory(dir=SCRATCH, ignore_cleanup_errors=True) as workspace:
            result = run_simulation(
                workspace_dir=workspace, mjcf_xml=CARTPOLE_XML, duration_s=0.5,
                controller={"kind": "passive", "spec": {}}, cancel_event=cancel,
                run_id="test_cancel_before_first_tick",
            )
            self.assertEqual(result["status"], "aborted")
            self.assertEqual(result["stepsExecuted"], 0)
            self.assertGreaterEqual(result["frameCount"], 1)
            verified = verify_run_receipt(Path(result["runDir"]))
            self.assertEqual(verified["execution"]["status"], "aborted")

    def test_unknown_perturbation_body_is_rejected(self):
        with tempfile.TemporaryDirectory(dir=SCRATCH, ignore_cleanup_errors=True) as workspace:
            with self.assertRaises(RunnerError) as raised:
                run_simulation(
                    workspace_dir=workspace, mjcf_xml=CARTPOLE_XML, duration_s=0.2,
                    perturbations=[{"t_s": 0.0, "duration_s": 0.1, "body": "missing",
                                    "force_n": [1.0, 0.0, 0.0]}],
                    run_id="test_bad_perturbation",
                )
            self.assertEqual(raised.exception.code, "perturbation_invalid")


class SandboxGateTests(unittest.TestCase):
    def test_sandbox_module_path_escape_rejected(self):
        meta = _meta(FINGER_XML)
        with tempfile.TemporaryDirectory(dir=SCRATCH, ignore_cleanup_errors=True) as workspace:
            outside = Path(workspace).parent / "escape.py"
            outside.write_text("def step(obs):\n    return [0.0]\n", encoding="utf-8")
            self.addCleanup(outside.unlink, missing_ok=True)
            for module in ("../escape.py", str(outside)):
                with self.subTest(module=module), self.assertRaises(ControllerError) as raised:
                    SandboxController({"module": module}, meta,
                                      allow_sandbox_python=True, workspace_dir=workspace)
                self.assertEqual(raised.exception.code, "path_escape")

    def test_python_controller_requires_explicit_authorization(self):
        meta = _meta(FINGER_XML)
        with tempfile.TemporaryDirectory(dir=SCRATCH, ignore_cleanup_errors=True) as workspace:
            module = Path(workspace) / "ctrl" / "sine.py"
            module.parent.mkdir()
            module.write_text("def step(obs):\n    return [0.05]\n", encoding="utf-8")
            with self.assertRaises(SandboxDenied) as raised:
                SandboxController({"module": "ctrl/sine.py"}, meta,
                                  allow_sandbox_python=False, workspace_dir=workspace)
            self.assertEqual(raised.exception.code, "sandbox_python_denied")
            with self.assertRaises(SandboxDenied):
                run_simulation(
                    workspace_dir=workspace, mjcf_xml=FINGER_XML, duration_s=0.2,
                    controller={"kind": "sandbox_python",
                                "spec": {"module": "ctrl/sine.py"}},
                    allow_sandbox_python=False, run_id="test_sandbox_denied",
                )
            self.assertFalse(
                (Path(workspace) / ".trylo" / "out" / "embodiment" / "runs"
                 / "test_sandbox_denied").exists(),
                "a refused sandbox request must not leave a run directory",
            )

    def test_authorized_controller_runs_in_isolated_process(self):
        with tempfile.TemporaryDirectory(dir=SCRATCH, ignore_cleanup_errors=True) as workspace:
            module = Path(workspace) / "ctrl" / "sine.py"
            module.parent.mkdir()
            module.write_text(
                "import math\n\n"
                "def reset(meta):\n    return None\n\n"
                "def step(obs):\n"
                "    return [0.05 + 0.02 * math.sin(obs['t_s'])]\n",
                encoding="utf-8",
            )
            result = run_simulation(
                workspace_dir=workspace, mjcf_xml=FINGER_XML, duration_s=0.4,
                sample_hz=100.0,
                controller={"kind": "sandbox_python", "spec": {"module": "ctrl/sine.py"}},
                allow_sandbox_python=True, run_id="test_sandbox_authorized",
            )
            self.assertEqual(result["status"], "completed")
            payload = result["controller"]
            self.assertEqual(payload["kind"], "sandbox_python")
            self.assertEqual(payload["flags"], {"isolated": True, "no_site": True,
                                               "dont_write_bytecode": True})
            self.assertTrue(payload["sourceSha256"])
            self.assertEqual((Path(result["runDir"]) / "controller_module.py").is_file(), True)
            verify_run_receipt(Path(result["runDir"]))
            _, arrays = _read_replay(Path(result["runDir"]))
            self.assertGreater(arrays["ctrl"].shape[0], 30)
            self.assertTrue(np.isfinite(arrays["ctrl"]).all())

    def test_sandbox_denies_import_write_and_outside_read(self):
        outside = SCRATCH / "nwp03-outside-secret.txt"
        outside.write_text("42\n", encoding="utf-8")
        self.addCleanup(outside.unlink, missing_ok=True)
        cases = {
            "import": (
                "def step(obs):\n    import socket\n    return [0.1]\n",
                "sandbox_import_denied",
            ),
            "write": (
                "def step(obs):\n"
                "    open('attempt.txt', 'w').write('x')\n"
                "    return [0.1]\n",
                "sandbox_write_denied",
            ),
            "read": (
                "def step(obs):\n"
                f"    open({json.dumps(str(outside))}, 'r').read()\n"
                "    return [0.1]\n",
                "sandbox_read_denied",
            ),
        }
        meta = _meta(FINGER_XML)
        for name, (source, needle) in cases.items():
            with self.subTest(case=name), tempfile.TemporaryDirectory(
                    dir=SCRATCH, ignore_cleanup_errors=True) as workspace:
                module = Path(workspace) / "ctrl" / "probe.py"
                module.parent.mkdir()
                module.write_text(source, encoding="utf-8")
                controller = SandboxController(
                    {"module": "ctrl/probe.py"}, meta, allow_sandbox_python=True,
                    workspace_dir=workspace,
                )
                try:
                    with self.assertRaises(SandboxProtocolError) as raised:
                        controller.step(_observation(0.0, [0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
                                                     [0.0] * 7, ctrl=(0.0,), sensor=(0.0,)))
                    self.assertIn(needle, str(raised.exception))
                finally:
                    controller.close()

    def test_sandbox_reads_workspace_data(self):
        meta = _meta(FINGER_XML)
        with tempfile.TemporaryDirectory(dir=SCRATCH, ignore_cleanup_errors=True) as workspace:
            data = Path(workspace) / "value.txt"
            data.write_text("0.25\n", encoding="utf-8")
            module = Path(workspace) / "ctrl" / "reader.py"
            module.parent.mkdir()
            module.write_text(
                "def step(obs):\n"
                f"    return [float(open({json.dumps(str(data))}, 'r').read())]\n",
                encoding="utf-8",
            )
            controller = SandboxController(
                {"module": "ctrl/reader.py"}, meta, allow_sandbox_python=True,
                workspace_dir=workspace,
            )
            try:
                command = controller.step(_observation(
                    0.0, [0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0], [0.0] * 7, ctrl=(0.0,), sensor=(0.0,),
                ))
                self.assertEqual(float(command[0]), 0.25)
            finally:
                controller.close()

    def test_sandbox_rejects_wrong_control_width(self):
        meta = _meta(FINGER_XML)
        with tempfile.TemporaryDirectory(dir=SCRATCH, ignore_cleanup_errors=True) as workspace:
            module = Path(workspace) / "ctrl" / "wide.py"
            module.parent.mkdir()
            module.write_text("def step(obs):\n    return [0.1, 0.2]\n", encoding="utf-8")
            controller = SandboxController(
                {"module": "ctrl/wide.py"}, meta, allow_sandbox_python=True,
                workspace_dir=workspace,
            )
            try:
                with self.assertRaises(SandboxProtocolError) as raised:
                    controller.step(_observation(0.0, [0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
                                                 [0.0] * 7, ctrl=(0.0,), sensor=(0.0,)))
                self.assertEqual(raised.exception.code, "sandbox_protocol_error")
            finally:
                controller.close()

    def test_sandbox_rejects_non_json_observation(self):
        meta = _meta(FINGER_XML)
        with tempfile.TemporaryDirectory(dir=SCRATCH, ignore_cleanup_errors=True) as workspace:
            module = Path(workspace) / "ctrl" / "zero.py"
            module.parent.mkdir()
            module.write_text("def step(obs):\n    return [0.0]\n", encoding="utf-8")
            controller = SandboxController(
                {"module": "ctrl/zero.py"}, meta, allow_sandbox_python=True,
                workspace_dir=workspace,
            )
            try:
                with self.assertRaises(SandboxProtocolError) as raised:
                    controller.step(_observation(
                        float("nan"), [0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
                        [0.0] * 7, ctrl=(0.0,), sensor=(0.0,),
                    ))
                self.assertEqual(raised.exception.code, "sandbox_protocol_error")
            finally:
                controller.close()

    def test_direct_cancel_terminates_process(self):
        meta = _meta(FINGER_XML)
        with tempfile.TemporaryDirectory(dir=SCRATCH, ignore_cleanup_errors=True) as workspace:
            module = Path(workspace) / "ctrl" / "idle.py"
            module.parent.mkdir()
            module.write_text("def step(obs):\n    return [0.0]\n", encoding="utf-8")
            controller = SandboxController(
                {"module": "ctrl/idle.py"}, meta, allow_sandbox_python=True,
                workspace_dir=workspace,
            )
            process = controller._process
            controller.cancel()
            self.assertIsNotNone(process.poll(), "cancel must reap the child process")
            with self.assertRaises(SandboxCancelled):
                controller.step(_observation(0.0, [0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
                                             [0.0] * 7, ctrl=(0.0,), sensor=(0.0,)))
            controller.close()

    def test_cancel_stops_the_child_promptly(self):
        with tempfile.TemporaryDirectory(dir=SCRATCH, ignore_cleanup_errors=True) as workspace:
            module = Path(workspace) / "ctrl" / "slow.py"
            module.parent.mkdir()
            module.write_text(
                "import time\n\ndef step(obs):\n    time.sleep(10.0)\n    return [0.1]\n",
                encoding="utf-8",
            )
            cancel = threading.Event()
            outcome = {}

            def work():
                started = time.monotonic()
                try:
                    outcome["result"] = run_simulation(
                        workspace_dir=workspace, mjcf_xml=FINGER_XML, duration_s=30.0,
                        controller={"kind": "sandbox_python",
                                    "spec": {"module": "ctrl/slow.py"}},
                        allow_sandbox_python=True, cancel_event=cancel,
                        run_id="test_sandbox_cancel",
                    )
                except Exception as error:  # surfaced as a test failure below
                    outcome["error"] = "%s: %s" % (type(error).__name__, error)
                outcome["elapsed"] = time.monotonic() - started

            thread = threading.Thread(target=work)
            thread.start()
            time.sleep(1.0)
            cancel.set()
            thread.join(timeout=8.0)
            self.assertFalse(thread.is_alive(), "runner did not return after cancellation")
            self.assertNotIn("error", outcome)
            self.assertEqual(outcome["result"]["status"], "aborted")
            self.assertLess(outcome["elapsed"], 5.0)


if __name__ == "__main__":
    unittest.main()
