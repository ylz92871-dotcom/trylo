"""NWP-02: replay.v1 recording, real contact forces, divergence and run receipts.

Two topologies are exercised end to end: a free-falling sphere against a plane
(one free joint, no actuators, no sensors) and a serial three-link arm with
position/velocity/torque actuators plus sensors. Every replay assertion reads
the bytes back by `frameIndex * frameStrideBytes`, never through the writer.

The scene documents below come from `scene_fixture`, a deliberately small test
projection of `MjModel`; the production compiler that emits `scene.v1.json`
belongs to NWP-01 and is not reimplemented here.
"""
import json
import hashlib
import math
import random
import shutil
import sys
import tempfile
import time
import unittest
from pathlib import Path

import mujoco
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "toolchain" / "embodiment"))
import receipt as receipts
import replay_recorder as replay

MJCF_ARM = """
<mujoco model="nwp02_arm">
  <option timestep="0.001" gravity="0 0 -9.81" integrator="implicitfast"/>
  <worldbody>
    <body name="base">
      <geom name="base_geom" type="cylinder" size="0.05 0.05" mass="2"/>
      <body name="link1" pos="0 0 0.05">
        <joint name="j1" type="hinge" axis="0 0 1" range="-2 2" damping="0.05"/>
        <geom name="l1" type="capsule" fromto="0 0 0 0 0 0.2" size="0.02" mass="0.5"/>
        <body name="link2" pos="0 0 0.2">
          <joint name="j2" type="hinge" axis="0 1 0" range="-1.5 1.5" damping="0.05"/>
          <geom name="l2" type="capsule" fromto="0 0 0 0 0 0.15" size="0.015" mass="0.3"/>
          <site name="tip" pos="0 0 0.15"/>
          <body name="link3" pos="0 0 0.15">
            <joint name="j3" type="hinge" axis="0 1 0" range="-1.5 1.5" damping="0.05"/>
            <geom name="l3" type="capsule" fromto="0 0 0 0 0 0.1" size="0.012" mass="0.2"/>
          </body>
        </body>
      </body>
    </body>
  </worldbody>
  <actuator>
    <position name="shoulder" joint="j1" kp="8" kv="0.5" ctrlrange="-1 1"/>
    <velocity name="elbow" joint="j2" kv="4" ctrlrange="-3 3"/>
    <motor name="wrist" joint="j3" gear="1" ctrlrange="-2 2" forcerange="-3 3"/>
  </actuator>
  <sensor>
    <framepos name="tip_pos" objtype="site" objname="tip"/>
    <jointpos name="j1_pos" joint="j1"/>
  </sensor>
</mujoco>
"""

MJCF_UNSTABLE = """
<mujoco model="nwp02_unstable">
  <option timestep="0.001" gravity="0 0 -9.81"/>
  <worldbody>
    <body name="pendulum">
      <joint name="hinge" type="hinge" axis="0 1 0" damping="-8"/>
      <geom name="rod" type="capsule" fromto="0 0 0 0 0 0.3" size="0.02" mass="1"/>
    </body>
  </worldbody>
</mujoco>
"""


def ball_xml(bouncy):
    shape = ' solref="0.01 0.3"' if bouncy else ""
    return """
<mujoco model="nwp02_ball">
  <option timestep="0.002" gravity="0 0 -9.81"/>
  <worldbody>
    <geom name="floor" type="plane" size="3 3 0.1" friction="0.9 0.005 0.001"/>
    <body name="ball" pos="0 0 0.6">
      <freejoint name="ball_free"/>
      <geom name="ball" type="sphere" size="0.05" mass="0.2"%s/>
    </body>
  </worldbody>
</mujoco>""" % shape


JOINT_WIDTH = {
    mujoco.mjtJoint.mjJNT_FREE: (7, 6),
    mujoco.mjtJoint.mjJNT_BALL: (4, 3),
    mujoco.mjtJoint.mjJNT_SLIDE: (1, 1),
    mujoco.mjtJoint.mjJNT_HINGE: (1, 1),
}
JOINT_NAMES = {
    mujoco.mjtJoint.mjJNT_FREE: "free",
    mujoco.mjtJoint.mjJNT_BALL: "ball",
    mujoco.mjtJoint.mjJNT_SLIDE: "slide",
    mujoco.mjtJoint.mjJNT_HINGE: "hinge",
}


def scene_fixture(model, *, mjcf_sha256="0" * 64):
    """Project a compiled model onto the subset of `UniversalSceneV1` a recorder reads."""

    def moves(body):
        while body > 0:
            if int(model.body_jntnum[body]):
                return True
            body = int(model.body_parentid[body])
        return False

    bodies = []
    for body in range(model.nbody):
        bodies.append({
            "id": body,
            "name": model.body(body).name or "body_%d" % body,
            "parentId": int(model.body_parentid[body]),
            "massKg": float(model.body_mass[body]),
            "isStatic": not moves(body),
        })
    joints = []
    for joint in range(model.njnt):
        kind = mujoco.mjtJoint(int(model.jnt_type[joint]))
        entry = {
            "id": joint,
            "name": model.joint(joint).name or "joint_%d" % joint,
            "bodyId": int(model.jnt_bodyid[joint]),
            "type": JOINT_NAMES[kind],
            "axis": [float(value) for value in model.jnt_axis[joint]],
            "qposAdr": int(model.jnt_qposadr[joint]),
            "qposDim": JOINT_WIDTH[kind][0],
        }
        if model.jnt_limited[joint]:
            entry["range"] = [float(value) for value in model.jnt_range[joint]]
        joints.append(entry)
    actuators = []
    for index in range(model.nu):
        joined = int(model.actuator_trnid[index, 0]) if int(model.actuator_trntype[index]) == 0 else -1
        actuators.append({
            "id": index,
            "name": model.actuator(index).name or "actuator_%d" % index,
            "jointName": (model.joint(joined).name or "joint_%d" % joined) if joined >= 0 else None,
        })
    sensors = []
    for index in range(model.nsensor):
        sensors.append({
            "id": index,
            "name": model.sensor(index).name or "sensor_%d" % index,
            "type": mujoco.mjtSensor(int(model.sensor_type[index])).name,
            "adr": int(model.sensor_adr[index]),
            "dim": int(model.sensor_dim[index]),
        })
    return {
        "schema": "trylo-embodiment-scene/1",
        "worldId": "world_fixture",
        "mjcfSha256": mjcf_sha256,
        "units": {"length": "m", "angle": "rad", "force": "N", "torque": "Nm", "time": "s"},
        "world": {
            "gravity": [float(value) for value in model.opt.gravity],
            "timestepS": float(model.opt.timestep),
            "boundsMeters": {"min": [-1, -1, -1], "max": [1, 1, 1]},
        },
        "bodies": bodies,
        "geoms": [],
        "meshes": {},
        "joints": joints,
        "actuators": actuators,
        "sensors": sensors,
        "tendons": [],
        "cameras": [],
    }


def frame_offsets(meta):
    offsets, cursor = {}, 0
    for block in meta["frameLayout"]:
        offsets[block["field"]] = cursor
        cursor += block["count"]
    return offsets


def read_frame(payload, stride, index):
    return np.frombuffer(payload[index * stride:(index + 1) * stride], dtype="<f4")


class RecorderCase(unittest.TestCase):
    """Scratch lives outside the repository when the host cannot delete in-tree files."""

    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix="trylo-nwp02-"))
        self.addCleanup(lambda: shutil.rmtree(self.root, ignore_errors=True))

    def directory(self, name):
        target = self.root / name
        target.mkdir(parents=True, exist_ok=True)
        return target

    def seal_scene(self, directory, scene):
        """Write `scene.v1.json` and return the digest the replay header must carry."""
        path = directory / "scene.v1.json"
        path.write_text(json.dumps(scene, indent=2), encoding="utf-8")
        return hashlib.sha256(path.read_bytes()).hexdigest()

    def recorder(self, scene, model, directory, **options):
        options.setdefault("run_id", "run_nwp02_0001")
        options.setdefault("scene_sha256", "b" * 64)
        return replay.ReplayRecorder(scene, model, directory=directory, **options)


class LayoutTests(RecorderCase):
    def test_serial_arm_declares_every_channel_and_decodes_by_stride(self):
        model = mujoco.MjModel.from_xml_string(MJCF_ARM)
        scene = scene_fixture(model)
        data = mujoco.MjData(model)
        directory = self.directory("arm")
        recorder = self.recorder(scene, model, directory, sample_hz=200.0)

        expected = []
        for step in range(1000):
            data.ctrl[0] = 0.4 * math.sin(step * 0.01)
            data.ctrl[1] = 0.8
            data.ctrl[2] = 0.1 * math.cos(step * 0.02)
            mujoco.mj_step(model, data)
            if step % 5 == 0:
                recorder.capture(data)
                expected.append({"time": float(data.time),
                                 "pos": data.xpos.copy(), "quat": data.xquat.copy(),
                                 "qpos": data.qpos.copy(), "qvel": data.qvel.copy(),
                                 "ctrl": data.ctrl.copy(), "force": data.actuator_force.copy(),
                                 "sensor": data.sensordata.copy()})

        artifacts = recorder.finalize()
        self.assertEqual(artifacts.frame_count, len(expected))
        self.assertFalse(artifacts.diverged)
        self.assertEqual(artifacts.warnings, ())

        meta = artifacts.meta
        self.assertEqual(meta["schema"], "trylo-embodiment-replay/1")
        self.assertEqual(meta["sceneSha256"], "b" * 64)
        self.assertEqual(meta["sampleHz"], 200.0)
        self.assertEqual(meta["frameLayout"][0], {"field": "time", "count": 1})
        self.assertEqual(meta["dynamicBodyIds"],
                         [body["id"] for body in scene["bodies"] if not body["isStatic"]])

        stride = sum(block["count"] for block in meta["frameLayout"]) * 4
        self.assertEqual(stride, artifacts.stride_bytes)
        self.assertEqual(meta["frameStrideBytes"], stride)
        self.assertEqual(artifacts.bin_bytes, len(expected) * stride)

        offsets = frame_offsets(meta)
        self.assertEqual(offsets["dynamicBodyPos"], 1)
        self.assertEqual(offsets["dynamicBodyQuatWxyz"], 1 + 3 * len(meta["dynamicBodyIds"]))
        self.assertEqual(offsets["qpos"], offsets["dynamicBodyQuatWxyz"] + 4 * len(meta["dynamicBodyIds"]))

        names = {entry["channel"]: entry for entry in meta["channelLayout"]}
        for name in ("body.link1.pos", "body.link1.quat", "joint.j1.qpos", "joint.j1.qvel",
                     "actuator.shoulder.ctrl", "actuator.shoulder.force", "sensor.tip_pos", "sensor.j1_pos"):
            self.assertIn(name, names)
        self.assertEqual(names["joint.j1.qpos"]["unit"], "rad")
        self.assertEqual(names["joint.j1.qvel"]["unit"], "rad/s")
        self.assertEqual(names["actuator.shoulder.ctrl"]["unit"], "rad")
        self.assertEqual(names["actuator.elbow.ctrl"]["unit"], "rad/s")
        self.assertEqual(names["actuator.wrist.ctrl"]["unit"], "Nm")
        self.assertEqual(names["actuator.wrist.force"]["unit"], "Nm")
        self.assertEqual(names["body.link1.pos"]["dim"], 3)
        self.assertEqual(names["sensor.tip_pos"]["dim"], 3)

        payload = artifacts.bin_path.read_bytes()
        self.assertEqual(len(payload), len(expected) * stride)
        first_body = meta["dynamicBodyIds"][0]
        for index in random.Random(7).sample(range(len(expected)), 25):
            frame = read_frame(payload, stride, index)
            self.assertAlmostEqual(float(frame[0]), expected[index]["time"], delta=1e-5)
            position = frame[offsets["dynamicBodyPos"]:offsets["dynamicBodyPos"] + 3]
            np.testing.assert_allclose(position, expected[index]["pos"][first_body], atol=1e-5)
            rotation = frame[offsets["dynamicBodyQuatWxyz"]:offsets["dynamicBodyQuatWxyz"] + 4]
            np.testing.assert_allclose(rotation, expected[index]["quat"][first_body], atol=1e-5)
            qpos = frame[offsets["qpos"]:offsets["qpos"] + model.nq]
            np.testing.assert_allclose(qpos, expected[index]["qpos"], atol=1e-5)
            qvel = frame[offsets["qvel"]:offsets["qvel"] + model.nv]
            np.testing.assert_allclose(qvel, expected[index]["qvel"], atol=1e-5)
            ctrl = frame[offsets["ctrl"]:offsets["ctrl"] + model.nu]
            np.testing.assert_allclose(ctrl, expected[index]["ctrl"], atol=1e-5)
            effort = frame[offsets["actuatorForce"]:offsets["actuatorForce"] + model.nu]
            np.testing.assert_allclose(effort, expected[index]["force"], atol=1e-5)
            sensors = frame[offsets["sensorData"]:offsets["sensorData"] + model.nsensordata]
            np.testing.assert_allclose(sensors, expected[index]["sensor"], atol=1e-5)

    def test_ball_without_actuators_keeps_empty_blocks_and_body_only_channels(self):
        model = mujoco.MjModel.from_xml_string(ball_xml(bouncy=True))
        scene = scene_fixture(model)
        data = mujoco.MjData(model)
        directory = self.directory("ball")
        recorder = self.recorder(scene, model, directory, sample_hz=125.0, joint_state=False)

        expected = []
        for step in range(400):
            mujoco.mj_step(model, data)
            if step % 4 == 0:
                recorder.capture(data)
                expected.append((float(data.time), data.xpos[1].copy(), data.xquat[1].copy()))
        artifacts = recorder.finalize()

        meta = artifacts.meta
        self.assertEqual([block["field"] for block in meta["frameLayout"]],
                         ["time", "dynamicBodyPos", "dynamicBodyQuatWxyz", "ctrl",
                          "actuatorForce", "sensorData"])
        counts = {block["field"]: block["count"] for block in meta["frameLayout"]}
        self.assertEqual(counts["ctrl"], 0)
        self.assertEqual(counts["actuatorForce"], 0)
        self.assertEqual(counts["sensorData"], 0)
        self.assertEqual(sorted(entry["channel"] for entry in meta["channelLayout"]),
                         ["body.ball.pos", "body.ball.quat"])
        self.assertEqual(artifacts.stride_bytes, (1 + 3 + 4) * 4)

        payload = artifacts.bin_path.read_bytes()
        offsets = frame_offsets(meta)
        for index in (0, 7, len(expected) - 1):
            frame = read_frame(payload, artifacts.stride_bytes, index)
            self.assertAlmostEqual(float(frame[0]), expected[index][0], delta=1e-5)
            np.testing.assert_allclose(frame[offsets["dynamicBodyPos"]:offsets["dynamicBodyPos"] + 3],
                                       expected[index][1], atol=1e-5)
            np.testing.assert_allclose(frame[offsets["dynamicBodyQuatWxyz"]:offsets["dynamicBodyQuatWxyz"] + 4],
                                       expected[index][2], atol=1e-5)

    def test_byte_stream_is_deterministic_across_two_runs(self):
        first = self._sealed_run("determinism-a")
        second = self._sealed_run("determinism-b")
        self.assertEqual(first.bin_sha256, second.bin_sha256)
        self.assertEqual(first.meta_sha256, second.meta_sha256)
        self.assertEqual(first.bin_path.read_bytes(), second.bin_path.read_bytes())

    def _sealed_run(self, name):
        model = mujoco.MjModel.from_xml_string(MJCF_ARM)
        scene = scene_fixture(model)
        data = mujoco.MjData(model)
        recorder = self.recorder(scene, model, self.directory(name), sample_hz=100.0)
        for step in range(500):
            data.ctrl[0] = 0.3 * math.sin(step * 0.02)
            data.ctrl[1] = -0.2
            mujoco.mj_step(model, data)
            if step % 10 == 0:
                recorder.capture(data)
        return recorder.finalize()


class ContactTests(RecorderCase):
    def test_contacts_report_real_normal_and_tangential_force(self):
        model = mujoco.MjModel.from_xml_string(ball_xml(bouncy=False))
        scene = scene_fixture(model)
        data = mujoco.MjData(model)
        body = model.body("ball").id
        floor = model.geom("floor").id
        sphere = model.geom("ball").id
        recorder = self.recorder(scene, model, self.directory("contacts"), sample_hz=100.0,
                                 contact_limit=4)

        for _ in range(1000):
            mujoco.mj_step(model, data)
        for step in range(300):
            data.xfrc_applied[body, 0] = 2.5
            mujoco.mj_step(model, data)
            if step % 10 == 0:
                recorder.capture(data)
        artifacts = recorder.finalize()

        frames = {entry["frame"]: entry["contacts"] for entry in artifacts.meta["contactFrames"]}
        self.assertTrue(frames)
        self.assertEqual(sorted(frames), sorted(set(frames)))
        for contacts in frames.values():
            self.assertLessEqual(len(contacts), 4)
            for contact in contacts:
                self.assertEqual({contact["geomA"], contact["geomB"]}, {floor, sphere})
                self.assertGreaterEqual(contact["forceNormalN"], 0.0)
                self.assertEqual(len(contact["pos"]), 3)
                self.assertEqual(len(contact["normal"]), 3)
                self.assertAlmostEqual(sum(value * value for value in contact["normal"]), 1.0, places=5)

        normals = [contact["forceNormalN"] for contacts in frames.values() for contact in contacts]
        tangents = [contact["forceTangentN"] for contacts in frames.values() for contact in contacts]
        self.assertGreater(max(normals), 1.5)
        self.assertLess(max(normals), 6.0)
        # A rolling sphere needs 2/7 of the drive force; a fabricated or
        # unscaled tangential value would break either bound.
        self.assertGreater(max(tangents), 0.5)
        self.assertLess(max(tangents), 1.8)
        for contacts in frames.values():
            for contact in contacts:
                self.assertLessEqual(contact["forceTangentN"], 0.9 * contact["forceNormalN"] + 1e-6)

    def test_ballistic_frames_carry_no_contact_entry(self):
        model = mujoco.MjModel.from_xml_string(ball_xml(bouncy=True))
        scene = scene_fixture(model)
        data = mujoco.MjData(model)
        recorder = self.recorder(scene, model, self.directory("flight"), sample_hz=125.0)
        airborne = []
        for step in range(240):
            mujoco.mj_step(model, data)
            if step % 4 == 0:
                index = recorder.capture(data)
                if data.ncon == 0:
                    airborne.append(index)
        artifacts = recorder.finalize()
        recorded = {entry["frame"] for entry in artifacts.meta["contactFrames"]}
        self.assertTrue(airborne)
        self.assertTrue(set(airborne).isdisjoint(recorded))


class DivergenceTests(RecorderCase):
    def test_negative_damping_stops_before_the_reset_frame(self):
        model = mujoco.MjModel.from_xml_string(MJCF_UNSTABLE)
        scene = scene_fixture(model)
        data = mujoco.MjData(model)
        data.qpos[0] = 1.0
        recorder = self.recorder(scene, model, self.directory("diverged"), sample_hz=1000.0,
                                 joint_state=False)

        accepted = 0
        with self.assertRaises(replay.PhysicsDiverged) as caught:
            for _ in range(400):
                mujoco.mj_step(model, data)
                recorder.capture(data)
                accepted += 1
        self.assertEqual(caught.exception.code, "physics_warning")
        self.assertTrue(recorder.diverged)
        self.assertIn("mjWARN_BADQACC", recorder.divergence["warnings"])
        self.assertLess(accepted, 400)
        with self.assertRaises(replay.ReplayClosed):
            recorder.capture(data)

        artifacts = recorder.finalize()
        self.assertTrue(artifacts.diverged)
        self.assertEqual(artifacts.frame_count, accepted)
        self.assertEqual(artifacts.bin_bytes, accepted * artifacts.stride_bytes)
        self.assertEqual(artifacts.divergence["frameIndex"], accepted)
        self.assertEqual(len(artifacts.bin_path.read_bytes()), artifacts.bin_bytes)

        payload = artifacts.bin_path.read_bytes()
        times = [float(read_frame(payload, artifacts.stride_bytes, index)[0]) for index in range(accepted)]
        self.assertEqual(times, sorted(times))
        self.assertLess(max(times), 0.0861)
        self.assertNotIn(0.001, times)

    def test_nan_control_is_refused_before_a_frame_is_written(self):
        model = mujoco.MjModel.from_xml_string(MJCF_ARM)
        scene = scene_fixture(model)
        data = mujoco.MjData(model)
        directory = self.directory("nan")
        digest = self.seal_scene(directory, scene)
        recorder = self.recorder(scene, model, directory, sample_hz=100.0, scene_sha256=digest,
                                 run_id="run_nwp02_nan")
        data.ctrl[1] = float("nan")
        with self.assertRaises(replay.PhysicsDiverged) as caught:
            recorder.capture(data)
        self.assertEqual(caught.exception.code, "non_finite_ctrl")
        artifacts = recorder.finalize()
        self.assertTrue(artifacts.diverged)
        self.assertEqual(artifacts.frame_count, 0)
        self.assertEqual(artifacts.bin_bytes, 0)
        self.assertEqual(artifacts.meta["contactFrames"], [])

        (directory / "model.mjcf").write_text(MJCF_ARM, encoding="utf-8")
        (directory / "controller.json").write_text('{"kind":"passive"}', encoding="utf-8")
        body = receipts.build_run_receipt(
            directory, run_id="run_nwp02_nan",
            execution=receipts.Execution(status="diverged", steps_executed=0,
                                         sim_time_s=0.0, physics_warnings=("non_finite_ctrl",),
                                         diverged=True),
            engine_version=mujoco.__version__, numpy_version=np.__version__)
        receipts.write_run_receipt(directory, body)
        verified = receipts.verify_run_receipt(directory)
        self.assertTrue(verified["execution"]["diverged"])

    def test_sample_rate_drift_and_events_are_reported_not_hidden(self):
        model = mujoco.MjModel.from_xml_string(MJCF_ARM)
        scene = scene_fixture(model)
        data = mujoco.MjData(model)
        recorder = self.recorder(scene, model, self.directory("events"), sample_hz=100.0)
        with self.assertRaises(replay.ReplayContractError) as early:
            recorder.mark_event("phase", "too-early")
        self.assertEqual(early.exception.code, "event_without_frame")

        for _ in range(8):
            mujoco.mj_step(model, data)
            recorder.capture(data)
        with self.assertRaises(replay.ReplayContractError) as before:
            recorder.mark_event("phase", "before-zero", t_s=-1.0)
        self.assertEqual(before.exception.code, "event_before_first_frame")
        with self.assertRaises(replay.ReplayContractError) as broken:
            recorder.mark_event("phase", "not-a-time", t_s=float("nan"))
        self.assertEqual(broken.exception.code, "event_time")
        recorder.mark_event("contact", "settled", severity="info", t_s=float(data.time))
        artifacts = recorder.finalize()
        with self.assertRaises(replay.ReplayClosed):
            recorder.mark_event("late", "after-seal")

        self.assertTrue(any(item.startswith("sample_rate_mismatch") for item in artifacts.warnings))
        self.assertEqual(len(artifacts.meta["sparseEvents"]), 1)
        event = artifacts.meta["sparseEvents"][0]
        self.assertEqual(event["frame"], artifacts.frame_count - 1)
        self.assertEqual(event["kind"], "contact")
        self.assertAlmostEqual(event["tS"], float(data.time), delta=1e-5)


class ContractTests(RecorderCase):
    def test_scene_must_match_the_compiled_model(self):
        model = mujoco.MjModel.from_xml_string(MJCF_ARM)
        cases = []

        def mutate(change):
            scene = scene_fixture(model)
            change(scene)
            return scene

        cases.append((lambda scene: scene.update(schema="other"), "scene_schema"))
        cases.append((lambda scene: scene["joints"][0].update(qposAdr=5), "scene_joint_address"))
        cases.append((lambda scene: scene["actuators"].pop(), "scene_actuator_count"))
        cases.append((lambda scene: scene["sensors"][0].update(dim=9), "scene_sensor_dim"))
        cases.append((lambda scene: scene["bodies"][0].update(id=99), "scene_body_id"))
        cases.append((lambda scene: scene["bodies"][1].update(isStatic="no"), "scene_body_static"))

        for change, code in cases:
            with self.subTest(code=code):
                with self.assertRaises(replay.ReplayContractError) as caught:
                    self.recorder(mutate(change), model, self.directory("contract-" + code))
                self.assertEqual(caught.exception.code, code)

    def test_identity_and_rate_arguments_are_validated(self):
        model = mujoco.MjModel.from_xml_string(MJCF_ARM)
        scene = scene_fixture(model)
        for options, code in (
                ({"run_id": "bad id"}, "run_id"),
                ({"scene_sha256": "XYZ"}, "scene_digest"),
                ({"sample_hz": 0.0}, "sample_hz"),
                ({"contact_limit": -1}, "contact_limit")):
            with self.subTest(code=code):
                with self.assertRaises(replay.ReplayContractError) as caught:
                    self.recorder(scene, model, self.directory("args-" + code), **options)
                self.assertEqual(caught.exception.code, code)


class ReceiptTests(RecorderCase):
    def _run(self, name="receipt", frames=120):
        model = mujoco.MjModel.from_xml_string(MJCF_ARM)
        scene = scene_fixture(model)
        data = mujoco.MjData(model)
        directory = self.directory(name)
        (directory / "model.mjcf").write_text(MJCF_ARM, encoding="utf-8")
        (directory / "controller.json").write_text('{"kind":"pd_law","spec":{}}', encoding="utf-8")
        digest = self.seal_scene(directory, scene)
        recorder = self.recorder(scene, model, directory, sample_hz=200.0, scene_sha256=digest)
        for step in range(frames * 5):
            data.ctrl[0] = 0.2 * math.sin(step * 0.01)
            data.ctrl[1] = 0.5
            mujoco.mj_step(model, data)
            if step % 5 == 0:
                recorder.capture(data)
        artifacts = recorder.finalize()
        body = receipts.build_run_receipt(
            directory, run_id="run_nwp02_0001",
            execution=receipts.Execution(status="completed", steps_executed=frames * 5,
                                         sim_time_s=float(data.time)),
            engine_version=mujoco.__version__, numpy_version=np.__version__,
            evaluation=receipts.Evaluation(verdict="pass", objective_sha256="c" * 64,
                                           failed_assertions=()))
        receipts.write_run_receipt(directory, body)
        return directory, artifacts, body

    def test_receipt_binds_every_artifact_and_survives_rewriting(self):
        directory, artifacts, body = self._run()
        self.assertEqual(body["digests"]["replayBinSha256"], artifacts.bin_sha256)
        self.assertEqual(body["digests"]["replayMetaSha256"], artifacts.meta_sha256)
        self.assertEqual(len(body["artifacts"]), 5)
        self.assertEqual([item["name"] for item in body["artifacts"]],
                         ["scene", "replayMeta", "replayBin", "mjcf", "controller"])
        self.assertEqual(json.loads((directory / "receipt.json").read_text("utf-8")), body)

        verified = receipts.verify_run_receipt(directory)
        self.assertEqual(verified["truthLevel"], "simulated")
        self.assertEqual(verified["engine"]["name"], "mujoco")
        self.assertEqual(verified["engine"]["version"], mujoco.__version__)
        self.assertEqual(verified["contentId"], body["contentId"])

    def test_one_changed_byte_in_any_artifact_fails_verification(self):
        directory, _, _ = self._run(name="tamper")
        for name in ("replay.v1.bin", "scene.v1.json", "replay.v1.json", "model.mjcf", "controller.json"):
            with self.subTest(file=name):
                path = directory / name
                original = path.read_bytes()
                altered = bytearray(original)
                altered[len(original) // 2] ^= 0xFF
                path.write_bytes(bytes(altered))
                with self.assertRaises(receipts.ReceiptError) as caught:
                    receipts.verify_run_receipt(directory)
                codes = {problem.code for problem in caught.exception.problems}
                self.assertIn("artifact_hash", codes)
                path.write_bytes(original)
                receipts.verify_run_receipt(directory)

    def test_editing_the_receipt_body_or_a_digest_fails_verification(self):
        directory, _, body = self._run(name="seal")

        altered = json.loads(json.dumps(body))
        altered["digests"]["sceneSha256"] = "d" * 64
        (directory / "receipt.json").write_text(json.dumps(altered, sort_keys=True), encoding="utf-8")
        with self.assertRaises(receipts.ReceiptError) as caught:
            receipts.verify_run_receipt(directory)
        codes = {problem.code for problem in caught.exception.problems}
        self.assertTrue({"digest_mismatch", "content_id_mismatch", "receipt_digest_mismatch"} <= codes)

        altered = json.loads(json.dumps(body))
        altered["execution"]["stepsExecuted"] = 1
        (directory / "receipt.json").write_text(json.dumps(altered, sort_keys=True), encoding="utf-8")
        with self.assertRaises(receipts.ReceiptError) as caught:
            receipts.verify_run_receipt(directory)
        self.assertIn("receipt_digest_mismatch", {problem.code for problem in caught.exception.problems})

        altered = json.loads(json.dumps(body))
        altered["contentId"] = "e" * 64
        (directory / "receipt.json").write_text(json.dumps(altered, sort_keys=True), encoding="utf-8")
        with self.assertRaises(receipts.ReceiptError) as caught:
            receipts.verify_run_receipt(directory)
        self.assertIn("content_id_mismatch", {problem.code for problem in caught.exception.problems})

        receipts.write_run_receipt(directory, body)
        receipts.verify_run_receipt(directory)

    def test_receipt_rejects_escaped_paths_and_missing_inputs(self):
        directory, _, body = self._run(name="paths")
        for escaped in ("../outside.bin", "C:/Windows/win.ini", "/etc/passwd", "replay.v1.bin:stream"):
            with self.subTest(path=escaped):
                altered = json.loads(json.dumps(body))
                altered["artifacts"][0]["path"] = escaped
                (directory / "receipt.json").write_text(json.dumps(altered, sort_keys=True), encoding="utf-8")
                codes = {problem.code for problem in receipts.inspect_run_receipt(directory).problems}
                self.assertIn("path_escape", codes)
        receipts.write_run_receipt(directory, body)

        (directory / "controller.json").rename(directory / "controller.moved")
        with self.assertRaises(receipts.ReceiptError) as caught:
            receipts.verify_run_receipt(directory)
        self.assertIn("artifact_missing", {problem.code for problem in caught.exception.problems})

    def test_receipt_inputs_are_required_and_digests_cannot_be_faked(self):
        missing = self.root / "absent"
        with self.assertRaises(receipts.ReceiptError) as caught:
            receipts.build_run_receipt(missing, run_id="run_x_0001",
                                       execution=receipts.Execution("completed", 0, 0.0),
                                       engine_version=mujoco.__version__)
        self.assertEqual(caught.exception.code, "directory_missing")

        directory = self.directory("inputs")
        (directory / "model.mjcf").write_text(MJCF_ARM, encoding="utf-8")
        with self.assertRaises(receipts.ReceiptError) as caught:
            receipts.build_run_receipt(directory, run_id="run_x_0001",
                                       execution=receipts.Execution("completed", 0, 0.0),
                                       engine_version=mujoco.__version__)
        self.assertEqual(caught.exception.code, "artifact_missing")

        with self.assertRaises(receipts.ReceiptError) as caught:
            receipts.build_run_receipt(directory, run_id="run_x_0001",
                                       execution=receipts.Execution("completed", 0, 0.0, diverged=True),
                                       engine_version=mujoco.__version__)
        self.assertEqual(caught.exception.code, "execution_inconsistent")

        with self.assertRaises(receipts.ReceiptError) as caught:
            receipts.build_run_receipt(directory, run_id="run_x_0001",
                                       execution=receipts.Execution("completed", -1, 0.0),
                                       engine_version=mujoco.__version__)
        self.assertEqual(caught.exception.code, "invalid_execution")


class PerformanceTests(RecorderCase):
    def test_ten_thousand_frames_record_and_read_back_far_below_json(self):
        model = mujoco.MjModel.from_xml_string(MJCF_ARM)
        scene = scene_fixture(model)
        data = mujoco.MjData(model)
        directory = self.directory("performance")
        recorder = self.recorder(scene, model, directory, sample_hz=100.0)

        capture_time = 0.0
        steps = 100_000
        started = time.perf_counter()
        for step in range(steps):
            data.ctrl[0] = 0.3 * math.sin(step * 0.0005)
            data.ctrl[1] = 0.4 * math.cos(step * 0.0007)
            data.ctrl[2] = 0.1 * math.sin(step * 0.001)
            mujoco.mj_step(model, data)
            if step % 10 == 0:
                mark = time.perf_counter()
                recorder.capture(data)
                capture_time += time.perf_counter() - mark
        record_time = time.perf_counter() - started

        mark = time.perf_counter()
        artifacts = recorder.finalize()
        finalize_time = time.perf_counter() - mark
        self.assertEqual(artifacts.frame_count, 10_000)
        self.assertFalse(artifacts.diverged)

        payload = artifacts.bin_path.read_bytes()
        stride = artifacts.stride_bytes
        offsets = frame_offsets(artifacts.meta)
        rows = []
        mark = time.perf_counter()
        decoded = np.empty((artifacts.frame_count, stride // 4), dtype="<f4")
        for index in range(artifacts.frame_count):
            decoded[index] = read_frame(payload, stride, index)
        decoded_time = time.perf_counter() - mark
        for index in range(artifacts.frame_count):
            frame = decoded[index]
            rows.append({
                "t": float(frame[0]),
                "pos": frame[offsets["dynamicBodyPos"]:offsets["dynamicBodyPos"] + 3].tolist(),
                "quat": frame[offsets["dynamicBodyQuatWxyz"]:offsets["dynamicBodyQuatWxyz"] + 4].tolist(),
                "qpos": frame[offsets["qpos"]:offsets["qpos"] + model.nq].tolist(),
                "qvel": frame[offsets["qvel"]:offsets["qvel"] + model.nv].tolist(),
                "ctrl": frame[offsets["ctrl"]:offsets["ctrl"] + model.nu].tolist(),
                "effort": frame[offsets["actuatorForce"]:offsets["actuatorForce"] + model.nu].tolist(),
                "sensor": frame[offsets["sensorData"]:offsets["sensorData"] + model.nsensordata].tolist(),
            })
        text = json.dumps(rows, separators=(",", ":"))
        json_bytes = len(text.encode("utf-8"))
        mark = time.perf_counter()
        json.loads(text)
        json_load_time = time.perf_counter() - mark

        print("PERF frames=%d steps=%d stride=%d bin_bytes=%d json_bytes=%d ratio=%.1f "
              "record=%.3fs capture=%.3fs finalize=%.3fs read=%.3fs json_read=%.3fs"
              % (artifacts.frame_count, steps, stride, artifacts.bin_bytes, json_bytes,
                 json_bytes / artifacts.bin_bytes, record_time, capture_time, finalize_time,
                 decoded_time, json_load_time))

        self.assertEqual(artifacts.bin_bytes, 10_000 * stride)
        self.assertLess(artifacts.bin_bytes * 2, json_bytes)
        self.assertLess(decoded_time, json_load_time)
        self.assertLess(record_time, 60.0)
        self.assertLess(decoded_time, 5.0)
        self.assertTrue(math.isfinite(float(decoded[-1][0])))


if __name__ == "__main__":
    unittest.main()
