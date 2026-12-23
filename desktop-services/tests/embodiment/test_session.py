"""NWP-06 acceptance: live sessions, lossless forks and the isolated worker.

Run under the isolated simulation interpreter:

    python -I -B -m unittest discover -s desktop-services/tests/embodiment \
        -p 'test_session.py' -v

The suite uses the real MuJoCo kernel and real offscreen rendering. It does not
mock physics. Fault injection is limited to the optional renderer being absent,
which is an honest branch of the public contract.
"""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

import mujoco
import numpy as np

REPO_ROOT = Path(__file__).resolve().parents[3]
TOOLCHAIN = REPO_ROOT / "desktop-services" / "toolchain"
EMBODIMENT = TOOLCHAIN / "embodiment"
SCRATCH = REPO_ROOT / "_workspace" / "tmp" / "nwp06-tests"
SCRATCH.mkdir(parents=True, exist_ok=True)
sys.path.insert(0, str(TOOLCHAIN))
sys.path.insert(0, str(EMBODIMENT))

import renderer  # noqa: E402
import session as session_module  # noqa: E402
import world_compiler  # noqa: E402
from receipt import verify_run_receipt  # noqa: E402
from session import SessionError, SessionManager  # noqa: E402

WORKER = EMBODIMENT / "worker.py"

CARTPOLE_XML = """<mujoco model="session_cartpole">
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
  <actuator><motor name="drive" joint="slider" gear="1" ctrlrange="-5 5"/></actuator>
  <sensor>
    <framepos name="pole_pos" objtype="body" objname="pole"/>
    <framequat name="pole_quat" objtype="body" objname="pole"/>
  </sensor>
</mujoco>"""

SLIDER_XML = """<mujoco model="mass_probe">
  <option timestep="0.002" gravity="0 0 0"/>
  <worldbody>
    <body name="sled" pos="0 0 0">
      <joint name="slide" type="slide" axis="1 0 0" damping="0"/>
      <geom name="sled_geom" type="box" size="0.04 0.04 0.04" mass="0.2"/>
    </body>
  </worldbody>
  <actuator><motor name="drive" joint="slide" gear="1" ctrlrange="-5 5"/></actuator>
</mujoco>"""

FRICTION_XML = """<mujoco model="friction_probe">
  <option timestep="0.002" gravity="0 0 -9.81"/>
  <worldbody>
    <geom name="floor" type="plane" size="3 3 0.1" friction="0.8 0.005 0.0001"/>
    <body name="sled" pos="0 0 0.05">
      <joint name="slide_x" type="slide" axis="1 0 0" damping="0"/>
      <joint name="slide_z" type="slide" axis="0 0 1" damping="0.2"/>
      <geom name="sled_geom" type="sphere" size="0.05" mass="0.5" friction="0.8 0.005 0.0001"/>
    </body>
  </worldbody>
  <actuator><motor name="drive" joint="slide_x" gear="1" ctrlrange="-20 20"/></actuator>
</mujoco>"""

PENDULUM_XML = """<mujoco model="render_probe">
  <option timestep="0.002" gravity="0 0 -9.81"/>
  <visual><quality shadowsize="1024"/></visual>
  <worldbody>
    <light name="key" pos="1 1 2" dir="-0.3 -0.3 -1"/>
    <geom name="floor" type="plane" size="2 2 0.1" rgba=".7 .8 .9 1"/>
    <body name="arm" pos="0 0 0.8">
      <joint name="swing" type="hinge" axis="0 1 0" damping="0.01"/>
      <geom name="arm_geom" type="capsule" fromto="0 0 0 0.5 0 0" size="0.03"
            mass="0.5" rgba="0.9 0.35 0.1 1"/>
    </body>
    <body name="camera_mount" pos="1.4 0.2 0.8">
      <camera name="side" pos="0 0 0" xyaxes="0 1 0 -1 0 0"/>
    </body>
  </worldbody>
  <actuator><motor name="drive" joint="swing" gear="1" ctrlrange="-2 2"/></actuator>
</mujoco>"""


def _new_workspace(case):
    temporary = tempfile.TemporaryDirectory(dir=SCRATCH, ignore_cleanup_errors=True)
    case.addCleanup(temporary.cleanup)
    return Path(temporary.name)


def _write(workspace: Path, name: str, xml: str) -> Path:
    path = workspace / name
    path.write_text(xml, encoding="utf-8")
    return path


def _compile(workspace: Path, name: str, xml: str):
    _write(workspace, name, xml)
    result = world_compiler.compile_world(workspace_dir=str(workspace), mjcf_path=name)
    if not result.get("ok"):
        raise AssertionError(result)
    return result


class SessionLifecycleTests(unittest.TestCase):
    def test_create_step_observe_and_finalize_receipt(self):
        workspace = _new_workspace(self)
        compiled = _compile(workspace, "cartpole.xml", CARTPOLE_XML)
        manager = SessionManager(workspace)
        self.addCleanup(manager.close_all)
        created = manager.create(world_id=compiled["worldId"], mjcf_path="cartpole.xml")
        self.assertEqual(created["worldId"], compiled["worldId"])
        self.assertEqual(created["baseWorldId"], compiled["worldId"])
        self.assertGreaterEqual(created["frameCount"], 1)
        self.assertEqual(created["status"], "active")

        stepped = manager.step(created["sessionId"], 0.1, [0.6])
        self.assertGreater(stepped["timeS"], 0.09)
        self.assertEqual(stepped["stepsThisCall"], 50)
        observed = manager.observe(
            created["sessionId"],
            channels=["qpos", "joint.hinge.qpos", "sensor.pole_pos", "body.pole.pos"],
        )
        self.assertEqual(len(observed["channels"]["qpos"]), 2)
        self.assertEqual(observed["channels"]["joint.hinge.qpos"], observed["observation"]["qpos"][1:])
        self.assertEqual(len(observed["channels"]["sensor.pole_pos"]), 3)
        self.assertEqual(len(observed["channels"]["body.pole.pos"]), 3)
        self.assertNotEqual(observed["observation"]["qpos"][0], 0.0)

        closed = manager.close(created["sessionId"], finalize_run=True)
        self.assertTrue(closed["finalized"])
        self.assertTrue(Path(closed["receiptPath"]).is_file())
        self.assertTrue(verify_run_receipt(Path(closed["runDir"]))["artifacts"])
        self.assertEqual(closed["status"], "completed")

    def test_world_id_without_retained_source_is_typed(self):
        workspace = _new_workspace(self)
        compiled = _compile(workspace, "cartpole.xml", CARTPOLE_XML)
        manager = SessionManager(workspace)
        self.addCleanup(manager.close_all)
        with self.assertRaises(SessionError) as raised:
            manager.create(world_id=compiled["worldId"])
        self.assertEqual(raised.exception.code, "session_world_source_missing")

    def test_unknown_session_channel_and_camera_are_typed(self):
        workspace = _new_workspace(self)
        _compile(workspace, "cartpole.xml", CARTPOLE_XML)
        manager = SessionManager(workspace)
        self.addCleanup(manager.close_all)
        created = manager.create(mjcf_path="cartpole.xml", record_trace=False)
        with self.assertRaises(SessionError) as channel:
            manager.observe(created["sessionId"], channels=["joint.does_not_exist.qpos"])
        self.assertEqual(channel.exception.code, "session_channel_unknown")
        with self.assertRaises(SessionError) as camera:
            manager.observe(created["sessionId"], render={"cameras": ["does_not_exist"]})
        self.assertEqual(camera.exception.code, "session_camera_unknown")
        manager.close(created["sessionId"], finalize_run=False)

    def test_closed_session_is_not_reusable_and_close_is_idempotent(self):
        workspace = _new_workspace(self)
        _compile(workspace, "cartpole.xml", CARTPOLE_XML)
        manager = SessionManager(workspace)
        self.addCleanup(manager.close_all)
        created = manager.create(mjcf_path="cartpole.xml", record_trace=True)
        first = manager.close(created["sessionId"], finalize_run=False)
        self.assertTrue(first["discarded"])
        self.assertFalse((Path(created["runDir"])).exists())
        second = manager.close(created["sessionId"], finalize_run=False)
        self.assertTrue(second["alreadyClosed"])
        self.assertEqual(manager.list_sessions(), [])
        with self.assertRaises(SessionError) as closed:
            manager.step(created["sessionId"], 0.01, [0.0])
        self.assertEqual(closed.exception.code, "session_closed")

    def test_record_trace_false_refuses_receipt_without_leaking_directory(self):
        workspace = _new_workspace(self)
        _compile(workspace, "cartpole.xml", CARTPOLE_XML)
        manager = SessionManager(workspace)
        self.addCleanup(manager.close_all)
        created = manager.create(mjcf_path="cartpole.xml", record_trace=False)
        closed = manager.close(created["sessionId"], finalize_run=True)
        self.assertFalse(closed["finalized"])
        self.assertEqual(closed["finalizeReason"], "record_trace_disabled")
        self.assertTrue(closed["discarded"])
        self.assertFalse(Path(created["runDir"]).exists())
        self.assertEqual(manager.list_sessions(), [])

    def test_step_validation_and_duplicate_run_id(self):
        workspace = _new_workspace(self)
        _compile(workspace, "cartpole.xml", CARTPOLE_XML)
        manager = SessionManager(workspace)
        self.addCleanup(manager.close_all)
        created = manager.create(mjcf_path="cartpole.xml", record_trace=False)
        for duration in (0.0, -1.0):
            with self.assertRaises(SessionError) as raised:
                manager.step(created["sessionId"], duration, [0.0])
            self.assertEqual(raised.exception.code, "session_input_invalid")
        with self.assertRaises(SessionError):
            manager.step(created["sessionId"], 0.01, [0.0, 1.0])
        with self.assertRaises(SessionError) as duplicate:
            manager.create(mjcf_path="cartpole.xml", run_id=created["runId"],
                           record_trace=False)
        self.assertEqual(duplicate.exception.code, "session_run_dir_exists")
        manager.close(created["sessionId"], finalize_run=False)


class ForkTests(unittest.TestCase):
    def test_fork_copies_full_state_and_branches_do_not_interfere(self):
        workspace = _new_workspace(self)
        _compile(workspace, "cartpole.xml", CARTPOLE_XML)
        manager = SessionManager(workspace)
        self.addCleanup(manager.close_all)
        parent = manager.create(mjcf_path="cartpole.xml", record_trace=True)
        manager.step(parent["sessionId"], 0.1, [0.7])
        parent_digest = manager.state_digest(parent["sessionId"])
        forked = manager.fork(parent["sessionId"])
        self.assertEqual(forked["stateSha256"], parent_digest)
        self.assertEqual(forked["forkStateSha256"], parent_digest)
        self.assertEqual(forked["controllerFork"], "manual-hold")

        fork_digest = manager.state_digest(forked["forkSessionId"])
        manager.step(forked["forkSessionId"], 0.1, [-0.9])
        self.assertEqual(manager.state_digest(parent["sessionId"]), parent_digest,
                         "stepping a fork must not mutate its parent")
        self.assertNotEqual(manager.state_digest(forked["forkSessionId"]), fork_digest)

        manager.step(parent["sessionId"], 0.1, [0.9])
        parent_qpos = manager.observe(parent["sessionId"])["observation"]["qpos"]
        fork_qpos = manager.observe(forked["forkSessionId"])["observation"]["qpos"]
        self.assertNotEqual(parent_qpos[0], fork_qpos[0])

        parent_close = manager.close(parent["sessionId"], finalize_run=True)
        fork_close = manager.close(forked["forkSessionId"], finalize_run=True)
        self.assertEqual(fork_close["receipt"]["parentRunId"], parent["runId"])
        self.assertTrue(parent_close["finalized"])
        self.assertTrue(fork_close["finalized"])
        self.assertTrue(verify_run_receipt(Path(parent_close["runDir"]))["artifacts"])

    def test_fork_from_perturbed_state_is_bit_identical(self):
        workspace = _new_workspace(self)
        _compile(workspace, "slider.xml", SLIDER_XML)
        manager = SessionManager(workspace)
        self.addCleanup(manager.close_all)
        parent = manager.create(mjcf_path="slider.xml", record_trace=False)
        manager.perturb(parent["sessionId"], "sled", [0.4, 0.0, 0.0], [0.0, 0.0, 0.0], 0.05)
        manager.step(parent["sessionId"], 0.02, [0.2])
        digest = manager.state_digest(parent["sessionId"])
        forked = manager.fork(parent["sessionId"])
        self.assertEqual(forked["stateSha256"], digest)
        self.assertEqual(forked["forkStateSha256"], digest)
        self.assertEqual(manager.observe(parent["sessionId"])["observation"]["xfrcApplied"]["sled"],
                         [0.4, 0.0, 0.0, 0.0, 0.0, 0.0])
        manager.close(parent["sessionId"], finalize_run=False)
        manager.close(forked["forkSessionId"], finalize_run=False)

    def test_duplicate_fork_session_id_is_typed(self):
        workspace = _new_workspace(self)
        _compile(workspace, "cartpole.xml", CARTPOLE_XML)
        manager = SessionManager(workspace)
        self.addCleanup(manager.close_all)
        parent = manager.create(mjcf_path="cartpole.xml", record_trace=False)
        with self.assertRaises(SessionError) as raised:
            manager.fork(parent["sessionId"], new_session_id=parent["sessionId"])
        self.assertEqual(raised.exception.code, "session_duplicate_id")
        manager.close(parent["sessionId"], finalize_run=False)


class PerturbationTests(unittest.TestCase):
    def test_perturbation_changes_a_branch_and_records_events(self):
        workspace = _new_workspace(self)
        _compile(workspace, "slider.xml", SLIDER_XML)
        manager = SessionManager(workspace)
        self.addCleanup(manager.close_all)
        base = manager.create(mjcf_path="slider.xml", record_trace=True)
        baseline = manager.fork(base["sessionId"])
        manager.perturb(base["sessionId"], "sled", [0.5, 0.0, 0.0], [0.0, 0.01, 0.0], 0.1)
        manager.step(base["sessionId"], 0.1, [0.0])
        manager.step(baseline["forkSessionId"], 0.1, [0.0])
        hit = manager.observe(base["sessionId"])["observation"]
        clean = manager.observe(baseline["forkSessionId"])["observation"]
        self.assertGreater(hit["qvel"][0], clean["qvel"][0])
        closed = manager.close(base["sessionId"], finalize_run=True)
        events = json.loads((Path(closed["runDir"]) / "replay.v1.json").read_text(encoding="utf-8"))
        kinds = {event["kind"] for event in events["sparseEvents"]}
        self.assertIn("perturbation_start", kinds)
        self.assertIn("perturbation_end", kinds)
        manager.close(baseline["forkSessionId"], finalize_run=False)

    def test_invalid_perturbation_is_typed(self):
        workspace = _new_workspace(self)
        _compile(workspace, "slider.xml", SLIDER_XML)
        manager = SessionManager(workspace)
        self.addCleanup(manager.close_all)
        created = manager.create(mjcf_path="slider.xml", record_trace=False)
        with self.assertRaises(SessionError) as body:
            manager.perturb(created["sessionId"], "missing", [1, 0, 0], [0, 0, 0], 0.1)
        self.assertEqual(body.exception.code, "session_perturbation_invalid")
        with self.assertRaises(SessionError):
            manager.perturb(created["sessionId"], "sled", [float("nan"), 0, 0], [0, 0, 0], 0.1)
        manager.close(created["sessionId"], finalize_run=False)


class RenderTests(unittest.TestCase):
    def test_live_render_produces_distinct_real_frames(self):
        workspace = _new_workspace(self)
        _compile(workspace, "pendulum.xml", PENDULUM_XML)
        manager = SessionManager(workspace)
        self.addCleanup(manager.close_all)
        created = manager.create(mjcf_path="pendulum.xml", record_trace=False)
        manager.step(created["sessionId"], 0.05, [0.3])
        rendered = manager.observe(
            created["sessionId"],
            render={"cameras": ["auto_overview", "side", "follow:arm"],
                    "width": 160, "height": 120, "format": "jpeg", "inline": False},
        )["render"]
        self.assertEqual(rendered["status"], "rendered")
        self.assertEqual(len(rendered["images"]), 3)
        hashes = set()
        for image in rendered["images"]:
            payload = Path(image["path"]).read_bytes()
            self.assertEqual(payload[:2], b"\xff\xd8")
            self.assertEqual(payload[-2:], b"\xff\xd9")
            self.assertEqual(renderer.jpeg_bounds(payload), {"width": 160, "height": 120})
            self.assertGreater(image["bytes"], 500)
            self.assertGreater(image["max"], 0)
            self.assertGreater(image["mean"], 0)
            hashes.add(image["sha256"])
        self.assertEqual(len(hashes), 3, "each camera must produce a distinct frame")
        manager.close(created["sessionId"], finalize_run=False)

    def test_renderer_absent_keeps_numeric_observation(self):
        workspace = _new_workspace(self)
        _compile(workspace, "pendulum.xml", PENDULUM_XML)
        manager = SessionManager(workspace)
        self.addCleanup(manager.close_all)
        created = manager.create(mjcf_path="pendulum.xml", record_trace=False)
        manager.step(created["sessionId"], 0.02, [0.2])
        with mock.patch.object(session_module, "_renderer", None):
            observed = manager.observe(created["sessionId"],
                                       render={"cameras": ["auto_overview"]})
        self.assertEqual(observed["render"]["status"], "render_unavailable")
        self.assertEqual(observed["render"]["reason"], "renderer_unavailable")
        self.assertTrue(np.isfinite(observed["observation"]["qpos"]).all())
        manager.close(created["sessionId"], finalize_run=False)


class ActiveIdentificationTests(unittest.TestCase):
    def test_mass_is_identified_by_small_probe_then_control_is_adjusted(self):
        workspace = _new_workspace(self)
        _compile(workspace, "slider.xml", SLIDER_XML)
        manager = SessionManager(workspace)
        self.addCleanup(manager.close_all)
        estimates = {}
        for label, scale in (("light", 1.0), ("heavy", 2.0)):
            created = manager.create(
                mjcf_path="slider.xml", hidden_overrides={"body_mass_scale": {"sled": scale}},
                record_trace=False,
            )
            manager.step(created["sessionId"], 0.02, [0.4])
            acceleration = manager.observe(created["sessionId"])["observation"]["qacc"][0]
            mass = 0.4 / acceleration
            estimates[label] = mass
            target_acceleration = 1.5
            manager.step(created["sessionId"], 0.02, [mass * target_acceleration])
            achieved = manager.observe(created["sessionId"])["observation"]["qacc"][0]
            self.assertAlmostEqual(achieved, target_acceleration, delta=0.03)
            self.assertNotIn("body_mass_scale", json.dumps(manager.get(created["sessionId"]).summary()))
            manager.close(created["sessionId"], finalize_run=False)
        self.assertAlmostEqual(estimates["heavy"] / estimates["light"], 2.0, delta=0.05)

    def test_friction_response_changes_control_choice(self):
        workspace = _new_workspace(self)
        _compile(workspace, "friction.xml", FRICTION_XML)
        manager = SessionManager(workspace)
        self.addCleanup(manager.close_all)
        low = manager.create(mjcf_path="friction.xml",
                             hidden_overrides={"geom_friction_scale": {"sled_geom": 0.5}},
                             record_trace=False)
        high = manager.create(mjcf_path="friction.xml",
                              hidden_overrides={"geom_friction_scale": {"sled_geom": 2.0}},
                              record_trace=False)
        manager.step(low["sessionId"], 0.2, [3.0])
        manager.step(high["sessionId"], 0.2, [3.0])
        low_state = manager.observe(low["sessionId"])["observation"]
        high_state = manager.observe(high["sessionId"])["observation"]
        self.assertGreater(low_state["qpos"][0], high_state["qpos"][0])
        self.assertGreater(low_state["contacts"][0]["normalN"], 4.0)
        self.assertGreater(high_state["contacts"][0]["tangentN"], 2.9)
        manager.step(high["sessionId"], 0.2, [12.0])
        adapted = manager.observe(high["sessionId"])["observation"]
        self.assertGreater(adapted["qvel"][0], high_state["qvel"][0] * 3.0)
        manager.close(low["sessionId"], finalize_run=False)
        manager.close(high["sessionId"], finalize_run=False)


class CancellationTests(unittest.TestCase):
    def test_cancel_terminates_blocking_sandbox_and_leaves_no_session(self):
        workspace = _new_workspace(self)
        _compile(workspace, "slider.xml", SLIDER_XML)
        module = workspace / "ctrl" / "block.py"
        module.parent.mkdir()
        module.write_text("def step(obs):\n    value = 0\n    while True:\n        value += 1\n",
                          encoding="utf-8")
        manager = SessionManager(workspace)
        self.addCleanup(manager.close_all)
        created = manager.create(
            mjcf_path="slider.xml", record_trace=False, allow_sandbox_python=True,
            python_executable=sys.executable,
            controller={"kind": "sandbox_python", "spec": {"module": "ctrl/block.py"}},
        )
        session = manager.get(created["sessionId"])
        controller_handle = session.controller
        errors = []

        def advance():
            try:
                manager.step(created["sessionId"], 0.02)
            except Exception as error:  # The typed failure is the expected cancellation result.
                errors.append(error)

        thread = threading.Thread(target=advance, daemon=True)
        thread.start()
        time.sleep(0.35)
        manager.cancel(created["sessionId"])
        thread.join(timeout=5.0)
        self.assertFalse(thread.is_alive(), "cancel must unblock the step thread")
        self.assertIsNotNone(controller_handle._process.poll(),
                             "the sandbox child process must be dead")
        closed = manager.close(created["sessionId"], finalize_run=False)
        self.assertTrue(closed["closed"])
        self.assertEqual(manager.list_sessions(), [])
        self.assertIsNone(manager.find(created["sessionId"]))

    def test_close_during_a_long_step_releases_the_lock_and_process(self):
        workspace = _new_workspace(self)
        _compile(workspace, "slider.xml", SLIDER_XML)
        module = workspace / "ctrl" / "block2.py"
        module.parent.mkdir()
        module.write_text("def step(obs):\n    while True:\n        pass\n", encoding="utf-8")
        manager = SessionManager(workspace)
        self.addCleanup(manager.close_all)
        created = manager.create(
            mjcf_path="slider.xml", record_trace=False, allow_sandbox_python=True,
            python_executable=sys.executable,
            controller={"kind": "sandbox_python", "spec": {"module": "ctrl/block2.py"}},
        )
        controller_handle = manager.get(created["sessionId"]).controller
        errors = []

        def advance():
            try:
                manager.step(created["sessionId"], 0.02)
            except Exception as error:
                errors.append(error)

        thread = threading.Thread(target=advance, daemon=True)
        thread.start()
        time.sleep(0.3)
        closed = manager.close(created["sessionId"], finalize_run=False)
        thread.join(timeout=5.0)
        self.assertFalse(thread.is_alive())
        self.assertIsNotNone(controller_handle._process.poll())
        self.assertTrue(closed["closed"])
        self.assertEqual(manager.list_sessions(), [])


class WorkerTests(unittest.TestCase):
    def _worker_command(self, *arguments):
        return [sys.executable, "-I", "-S", "-B", str(WORKER), *arguments]

    def test_check_and_check_simulation_in_isolated_process(self):
        for argument, expected in (("--check", "engine"),
                                   ("--check-simulation", "checks")):
            completed = subprocess.run(
                self._worker_command(argument), cwd=str(REPO_ROOT), text=True,
                encoding="utf-8", capture_output=True, timeout=60,
            )
            self.assertEqual(completed.returncode, 0, completed.stderr)
            payload = json.loads(completed.stdout.strip().splitlines()[-1])
            self.assertTrue(payload["ok"], payload)
            if expected == "engine":
                self.assertTrue(payload["python"]["isolated"])
                self.assertTrue(payload["python"]["noSite"])
                self.assertTrue(payload["python"]["dontWriteBytecode"])
                self.assertIn("mujoco", payload["engine"])
            else:
                self.assertTrue(payload["checks"]["stepAdvanced"])
                self.assertTrue(payload["checks"]["forkStateEqual"])
                self.assertTrue(payload["checks"]["branchesDiffer"])

    def test_json_lines_session_protocol_and_shutdown(self):
        workspace = _new_workspace(self)
        _write(workspace, "slider.xml", SLIDER_XML)
        process = subprocess.Popen(
            self._worker_command(), cwd=str(REPO_ROOT), text=True, encoding="utf-8",
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        )

        def terminate():
            if process.poll() is None:
                try:
                    process.stdin.close()
                except (OSError, ValueError):
                    pass
                process.kill()
                process.wait(timeout=5)
            for stream in (process.stdout, process.stderr):
                try:
                    stream.close()
                except (OSError, ValueError):
                    pass

        self.addCleanup(terminate)

        def call(request):
            process.stdin.write(json.dumps(request) + "\n")
            process.stdin.flush()
            line = process.stdout.readline()
            self.assertTrue(line, "worker exited without a response")
            return json.loads(line)

        ping = call({"id": 1, "op": "ping"})
        self.assertTrue(ping["ok"])
        create = call({
            "id": 2, "op": "embodiment_session",
            "params": {"operation": "create", "workspace_dir": str(workspace),
                       "mjcf_path": "slider.xml", "record_trace": False},
        })
        self.assertTrue(create["ok"], create)
        session_id = create["result"]["sessionId"]
        stepped = call({
            "id": 3, "op": "embodiment_session",
            "params": {"operation": "step", "session_id": session_id,
                       "duration_s": 0.05, "ctrl": [0.5]},
        })
        self.assertTrue(stepped["ok"], stepped)
        observed = call({
            "id": 4, "op": "embodiment_session",
            "params": {"operation": "observe", "session_id": session_id,
                       "channels": ["qpos"]},
        })
        self.assertEqual(len(observed["result"]["channels"]["qpos"]), 1)
        forked = call({
            "id": 5, "op": "embodiment_session",
            "params": {"operation": "fork", "session_id": session_id},
        })
        self.assertEqual(forked["result"]["stateSha256"],
                         forked["result"]["forkStateSha256"])
        unknown = call({"id": 6, "op": "not_a_tool", "params": {}})
        self.assertEqual(unknown["error"]["code"], "worker_op_unknown")
        self.assertEqual(unknown["id"], 6)
        self.assertTrue(call({"id": 7, "op": "ping"})["ok"])
        close = call({"id": 8, "op": "embodiment_session",
                      "params": {"operation": "close", "session_id": session_id,
                                 "finalize_run": False}})
        self.assertTrue(close["ok"], close)
        close_fork = call({"id": 9, "op": "embodiment_session",
                           "params": {"operation": "close",
                                      "session_id": forked["result"]["forkSessionId"],
                                      "finalize_run": False}})
        self.assertTrue(close_fork["ok"], close_fork)
        shutdown = call({"id": 10, "op": "shutdown"})
        self.assertTrue(shutdown["ok"])
        process.stdin.close()
        self.assertEqual(process.wait(timeout=10), 0)
        self.assertEqual(process.stderr.read(), "")

    def test_worker_survives_malformed_json(self):
        process = subprocess.Popen(
            self._worker_command(), cwd=str(REPO_ROOT), text=True, encoding="utf-8",
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        )

        def terminate():
            if process.poll() is None:
                try:
                    process.stdin.close()
                except (OSError, ValueError):
                    pass
                process.kill()
                process.wait(timeout=5)
            for stream in (process.stdout, process.stderr):
                try:
                    stream.close()
                except (OSError, ValueError):
                    pass

        self.addCleanup(terminate)
        process.stdin.write("{not json}\n")
        process.stdin.flush()
        invalid = json.loads(process.stdout.readline())
        self.assertEqual(invalid["error"]["code"], "worker_request_invalid")
        process.stdin.write(json.dumps({"id": 2, "op": "ping"}) + "\n")
        process.stdin.flush()
        self.assertTrue(json.loads(process.stdout.readline())["ok"])
        process.stdin.write(json.dumps({"id": 3, "op": "shutdown"}) + "\n")
        process.stdin.flush()
        self.assertTrue(json.loads(process.stdout.readline())["ok"])
        process.stdin.close()
        self.assertEqual(process.wait(timeout=10), 0)


class SourceHygieneTests(unittest.TestCase):
    def test_no_task_specific_hardcoding_or_implicit_repo_import(self):
        session_source = Path(session_module.__file__).read_text(encoding="utf-8")
        worker_source = WORKER.read_text(encoding="utf-8")
        for source in (session_source, worker_source):
            lowered = source.lower()
            for forbidden in ("cartpole", "finger_xml", "pendulum_xml", "masskg\": 1",
                              "desktop-services/", "desktop-services\\",
                              "_workspace/", "_workspace\\"):
                self.assertNotIn(forbidden, lowered)
        self.assertNotIn("sys.path.insert(0, str(REPO_ROOT))", worker_source)


if __name__ == "__main__":
    unittest.main(verbosity=2)
