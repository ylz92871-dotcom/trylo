"""NWP-05 acceptance: independent evaluation of sealed MuJoCo runs.

The suite builds three real topologies with `runner.py` (carry-and-release,
cart-pole balance with a persistent site offset, and a multi-body obstacle
sweep), then drives `evaluator.py` only through sealed `run_dir` directories.
No expected value is copied from the implementation: every first-violation
assertion is recomputed from the recorded replay bytes.
"""

from __future__ import annotations

import contextlib
import hashlib
import io
import json
import math
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

import numpy as np

REPO_ROOT = Path(__file__).resolve().parents[3]
TOOLCHAIN = REPO_ROOT / "desktop-services" / "toolchain"
SCRATCH = REPO_ROOT / "_workspace" / "tmp" / "nwp05-tests"
SCRATCH.mkdir(parents=True, exist_ok=True)
sys.path.insert(0, str(TOOLCHAIN))
sys.path.insert(0, str(TOOLCHAIN / "embodiment"))

from evaluator import (  # noqa: E402
    EVALUATION_NAME,
    OBJECTIVE_SCHEMA,
    SCHEMA,
    EvaluationError,
    _assert_no_physics,
    evaluate_run,
    load_evaluation,
    main as evaluator_main,
)
from runner import run_simulation  # noqa: E402


CARRY_XML = """<mujoco model="carry_release">
  <option timestep="0.002" integrator="implicitfast"/>
  <worldbody>
    <geom name="floor" type="plane" size="0.6 0.6 .1" friction="0.6 0.005 0.0001"/>
    <body name="finger" pos="-0.12 0 0.03">
      <joint name="finger_slide" type="slide" axis="1 0 0" range="-0.2 0.25" damping="0.5"/>
      <geom name="finger_geom" type="box" size="0.01 0.02 0.03" mass="0.1"/>
    </body>
    <body name="block" pos="0 0 0.03">
      <freejoint name="block_free"/>
      <geom name="block" type="box" size="0.03 0.03 0.03" mass="0.05" friction="0.6 0.005 0.0001"/>
    </body>
    <body name="wall" pos="0.3 0 0.1">
      <geom name="wall" type="box" size="0.01 0.2 0.1"/>
      <site name="wall_mark" pos="0 0 0"/>
    </body>
  </worldbody>
  <actuator>
    <position name="finger_drive" joint="finger_slide" kp="200" ctrlrange="-0.2 0.25" forcerange="-25 25"/>
  </actuator>
</mujoco>"""

CARRY_TRAJECTORY = {
    "interpolation": "linear",
    "segments": [
        {"duration_s": 1.2, "targets": {"finger_drive": 0.12}},
        {"duration_s": 0.3, "targets": {"finger_drive": 0.12}},
        {"duration_s": 1.2, "targets": {"finger_drive": -0.12}},
        {"duration_s": 1.0, "targets": {"finger_drive": -0.12}},
    ],
}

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
        <site name="tip" pos="0 0 .5"/>
      </body>
    </body>
  </worldbody>
  <actuator><motor name="drive" joint="slider" ctrlrange="-40 40" gear="1"/></actuator>
</mujoco>"""

PD_SPEC = {"axes": [{"actuator": "drive", "clamp": "model", "terms": [
    {"channel": "joint:hinge", "kp": -190.0, "kv": -30.0, "target": 0.0},
    {"channel": "joint:slider", "kp": 6.0, "kv": 1.0, "target": 0.0},
]}]}

SLIDE_XML = """<mujoco model="slide_obstacle">
  <option timestep="0.002" integrator="implicitfast"/>
  <worldbody>
    <geom name="floor" type="plane" size="1 1 .1" friction="0.3 0.005 0.0001"/>
    <body name="block" pos="0 0 0.015">
      <freejoint name="block_free"/>
      <geom name="block" type="box" size="0.03 0.05 0.015" mass="0.05" friction="0.3 0.005 0.0001"/>
    </body>
    <body name="obstacle" pos="{x} 0 0.1">
      <geom name="obstacle" type="box" size="0.01 0.2 0.1"/>
    </body>
  </worldbody>
</mujoco>"""

RUNS = {}


def _objective(*nodes, schema=True):
    body = {"assertions": list(nodes)}
    if schema:
        body["schema"] = OBJECTIVE_SCHEMA
    return body


CARRY_FULL = _objective(
    {"kind": "no_physics_warning", "id": "clean"},
    {"kind": "body_pose", "id": "place", "body": "block",
     "position": [0.0407, 0.0008, 0.02999], "position_tolerance_m": 0.01,
     "euler": [0.0, 0.0, 0.0], "euler_tolerance_rad": 0.1, "window": [3.2, 3.7]},
    {"kind": "relative_distance", "id": "gap", "a": {"body": "finger"},
     "b": {"body": "block"}, "min_m": 0.15, "window": [3.2, 3.7]},
    {"kind": "stability", "id": "settled", "body": "block", "hold_s": 1.2,
     "max_displacement_m": 0.001},
    {"kind": "contact_invariant", "id": "grasp", "mode": "require",
     "bodies": ["finger", "block"], "min_force_n": 0.2, "window": [0.84, 0.89]},
    {"kind": "contact_invariant", "id": "no_wall", "mode": "forbid",
     "bodies": ["block", "wall"], "max_force_n": 0.0},
    {"kind": "energy_torque_budget", "id": "budget", "max_force_n": 25.0,
     "max_work_j": 3.0},
)

CART_FULL = _objective(
    {"kind": "no_physics_warning", "id": "clean"},
    {"kind": "body_pose", "id": "upright", "body": "pole", "euler": [0.0, 0.0, 0.0],
     "euler_tolerance_rad": 0.08, "window": [3.0, 4.0]},
    {"kind": "relative_distance", "id": "height", "a": {"body": "cart"},
     "b": {"site": "tip"}, "metric": "axis", "axis": [0.0, 0.0, 1.0], "min_m": 0.5},
    {"kind": "energy_torque_budget", "id": "force", "max_force_n": 45.0},
)


def _make_run(name, xml, *, duration, controller, initial=None, overrides=None,
              perturbations=(), run_id=None):
    workspace = RUNS["root"] / ("workspace-" + name)
    workspace.mkdir(parents=True, exist_ok=True)
    result = run_simulation(
        workspace_dir=str(workspace), mjcf_xml=xml, run_dir=str(RUNS["root"] / name),
        run_id=run_id or ("nwp05_" + name), duration_s=duration, sample_hz=100.0,
        initial_state=initial, controller=controller,
        overrides=overrides, perturbations=list(perturbations),
    )
    return Path(result["runDir"])


def setUpModule():
    RUNS["root"] = Path(tempfile.mkdtemp(dir=SCRATCH, prefix="fixtures-"))
    RUNS["carry"] = _make_run(
        "carry", CARRY_XML, duration=3.7,
        controller={"kind": "trajectory", "spec": CARRY_TRAJECTORY})
    RUNS["cart"] = _make_run(
        "cart", CARTPOLE_XML, duration=4.0, controller={"kind": "pd_law", "spec": PD_SPEC},
        perturbations=[{"t_s": 2.5, "duration_s": 0.1, "body": "cart",
                        "force_n": [15.0, 0.0, 0.0]}])
    RUNS["floating"] = _make_run(
        "floating", CARTPOLE_XML, duration=1.0,
        controller={"kind": "passive", "spec": {}},
        overrides={"gravity": [0.0, 0.0, 0.0]})
    RUNS["hit"] = _make_run(
        "obstacle_hit", SLIDE_XML.format(x="0.08"), duration=1.0,
        controller={"kind": "passive", "spec": {}},
        initial={"qvel": [0.5, 0.0, 0.0, 0.0, 0.0, 0.0]})
    RUNS["miss"] = _make_run(
        "obstacle_miss", SLIDE_XML.format(x="0.3"), duration=1.0,
        controller={"kind": "passive", "spec": {}},
        initial={"qvel": [0.5, 0.0, 0.0, 0.0, 0.0, 0.0]})


def tearDownModule():
    shutil.rmtree(RUNS["root"], ignore_errors=True)


def read_replay(run_dir):
    meta = json.loads((run_dir / "replay.v1.json").read_text(encoding="utf-8"))
    stride = meta["frameStrideBytes"] // 4
    raw = np.fromfile(run_dir / "replay.v1.bin", dtype="<f4").reshape(-1, stride)
    fields, cursor = {}, 0
    for row in meta["frameLayout"]:
        fields[row["field"]] = raw[:, cursor:cursor + row["count"]]
        cursor += row["count"]
    series = {}
    for row in meta["channelLayout"]:
        source = fields[row["field"]]
        series[row["channel"]] = source[:, row["offset"]:row["offset"] + row["dim"]]
    times = fields["time"][:, 0].astype(float)
    return meta, fields, series, times


def scene_geoms(run_dir):
    payload = json.loads((run_dir / "scene.v1.json").read_text(encoding="utf-8"))
    return {row["name"]: row["id"] for row in payload["geoms"]}


def contact_sums(meta, pair):
    sums = np.zeros(meta["frameCount"])
    for row in meta["contactFrames"]:
        total = sum(max(0.0, item["forceNormalN"]) for item in row["contacts"]
                    if {item["geomA"], item["geomB"]} == set(pair))
        if total:
            sums[row["frame"]] = total
    return sums


def first_bad(times, mask):
    indices = np.flatnonzero(mask)
    if not len(indices):
        return None, None
    return int(indices[0]), float(times[int(indices[0])])


def leaves(payload):
    found = {}

    def walk(node):
        if node.get("children"):
            for child in node["children"]:
                walk(child)
        else:
            found[node["id"]] = node

    for assertion in payload["assertions"]:
        walk(assertion)
    return found


def run_eval(run_dir, objective, **kwargs):
    outcome = evaluate_run(run_dir, objective, write=False, **kwargs)
    return outcome["evaluation"]


def digest_of(payload):
    body = {key: value for key, value in payload.items() if key != "evaluation_sha256"}
    text = json.dumps(body, sort_keys=True, separators=(",", ":"), ensure_ascii=False,
                      allow_nan=False).encode("utf-8")
    return hashlib.sha256(text).hexdigest()


def quat_rotate(quats, vectors):
    quats = np.asarray(quats, dtype=float)
    vectors = np.asarray(vectors, dtype=float)
    scalar = quats[..., 0]
    axis = quats[..., 1:4]
    tangent = 2.0 * np.cross(axis, vectors)
    return vectors + scalar[..., None] * tangent + np.cross(axis, tangent)


class CarryReleaseTests(unittest.TestCase):
    """Topology 1: a parallel gripper moves, holds and releases a free block."""

    def test_all_primitives_pass_on_a_real_release(self):
        payload = run_eval(RUNS["carry"], CARRY_FULL)
        self.assertEqual(payload["verdict"], "pass")
        self.assertEqual(payload["failed_assertions"], [])
        self.assertEqual(payload["unknown_assertions"], [])
        found = leaves(payload)
        self.assertEqual(set(found), {"clean", "place", "gap", "settled", "grasp",
                                      "no_wall", "budget"})
        for node in found.values():
            self.assertEqual(node["verdict"], "pass", node["detail"])
        self.assertLess(found["place"]["actual_value"]["position_error_m"], 0.001)
        self.assertGreater(found["gap"]["actual_value"]["min_observed_m"], 0.27)
        self.assertEqual(found["settled"]["actual_value"]["max_displacement_m"], 0.0)
        self.assertGreater(found["grasp"]["actual_value"]["min_observed_n"], 0.2)
        self.assertLessEqual(found["budget"]["actual_value"]["max_force_n"], 25.0)

    def test_body_pose_first_violation_is_the_exact_recorded_frame(self):
        meta, _fields, series, times = read_replay(RUNS["carry"])
        target = np.asarray([0.0407, 0.0008, 0.02999])
        window = (times >= 3.2) & (times <= 3.7)
        errors = np.linalg.norm(series["body.block.pos"] - target, axis=1)
        index, expected = first_bad(times, window & (errors > 1e-6))
        self.assertIsNotNone(index)
        payload = run_eval(RUNS["carry"], _objective({
            "kind": "body_pose", "id": "tight", "body": "block",
            "position": target.tolist(), "position_tolerance_m": 1e-6,
            "window": [3.2, 3.7],
        }))
        node = leaves(payload)["tight"]
        self.assertEqual(payload["verdict"], "fail")
        self.assertEqual(node["first_violation_s"], expected)
        self.assertEqual(node["evidence_anchor"]["frame_index"], index)
        self.assertEqual(node["evidence_anchor"]["channel"], "body.block.pos")
        self.assertGreater(node["actual_value"]["position_error_m"], 1e-6)

    def test_relative_distance_first_violation_is_exact(self):
        _meta, _fields, series, times = read_replay(RUNS["carry"])
        window = (times >= 3.2) & (times <= 3.7)
        values = np.linalg.norm(series["body.block.pos"] - series["body.finger.pos"], axis=1)
        index, expected = first_bad(times, window & (values < 0.30))
        payload = run_eval(RUNS["carry"], _objective({
            "kind": "relative_distance", "id": "wide", "a": {"body": "finger"},
            "b": {"body": "block"}, "min_m": 0.30, "window": [3.2, 3.7],
        }))
        node = leaves(payload)["wide"]
        self.assertEqual(node["first_violation_s"], expected)
        self.assertAlmostEqual(node["actual_value"]["value_at_first_violation_m"],
                               float(values[index]), places=6)
        self.assertEqual(node["evidence_anchor"]["frame_index"], index)

    def test_contact_require_first_violation_is_exact(self):
        meta, _fields, series, times = read_replay(RUNS["carry"])
        geoms = scene_geoms(RUNS["carry"])
        sums = contact_sums(meta, (geoms["finger_geom"], geoms["block"]))
        window = (times >= 0.84) & (times <= 1.02)
        index, expected = first_bad(times, window & (sums < 0.2))
        self.assertIsNotNone(index)
        payload = run_eval(RUNS["carry"], _objective({
            "kind": "contact_invariant", "id": "grasp_fail", "mode": "require",
            "bodies": ["finger", "block"], "min_force_n": 0.2,
            "window": [0.84, 1.02],
        }))
        node = leaves(payload)["grasp_fail"]
        self.assertEqual(node["first_violation_s"], expected)
        self.assertEqual(node["evidence_anchor"]["frame_index"], index)
        self.assertEqual(node["actual_value"]["min_observed_n"],
                         float(sums[window].min()))
        self.assertGreaterEqual(node["actual_value"]["max_observed_n"], 1.0)

    def test_contact_forbid_pass_when_the_pair_never_touches(self):
        payload = run_eval(RUNS["carry"], _objective({
            "kind": "contact_invariant", "id": "no_wall", "mode": "forbid",
            "bodies": ["block", "wall"], "max_force_n": 0.0,
        }))
        node = leaves(payload)["no_wall"]
        self.assertEqual(node["verdict"], "pass")
        self.assertEqual(node["actual_value"]["max_observed_n"], 0.0)
        self.assertEqual(node["actual_value"]["frames_with_contact"], 0)

    def test_energy_force_budget_first_violation_is_exact(self):
        _meta, _fields, series, times = read_replay(RUNS["carry"])
        force = np.abs(series["actuator.finger_drive.force"][:, 0])
        index, expected = first_bad(times, force > 0.5)
        payload = run_eval(RUNS["carry"], _objective({
            "kind": "energy_torque_budget", "id": "weak_drive",
            "max_force_n": 0.5,
        }))
        node = leaves(payload)["weak_drive"]
        self.assertEqual(node["first_violation_s"], expected)
        self.assertEqual(node["evidence_anchor"]["frame_index"], index)
        self.assertGreater(node["actual_value"]["max_force_n"], 0.5)

    def test_energy_work_budget_starts_from_the_first_displacement(self):
        _meta, _fields, series, times = read_replay(RUNS["carry"])
        force = series["actuator.finger_drive.force"][:, 0].astype(float)
        qpos = series["joint.finger_slide.qpos"][:, 0].astype(float)
        work = np.cumsum(np.abs(force[:-1] * np.diff(qpos)))
        local = int(np.flatnonzero(work > 0.0)[0])
        expected = float(times[local + 1])
        payload = run_eval(RUNS["carry"], _objective({
            "kind": "energy_torque_budget", "id": "work_cap", "max_work_j": 0.0,
        }))
        node = leaves(payload)["work_cap"]
        self.assertEqual(node["first_violation_s"], expected)
        self.assertEqual(node["evidence_anchor"]["frame_index"], local + 1)
        self.assertGreater(node["actual_value"]["max_work_j"], 0.0)

    def test_stability_holds_after_release(self):
        payload = run_eval(RUNS["carry"], _objective({
            "kind": "stability", "id": "settled", "body": "block", "hold_s": 1.2,
            "max_displacement_m": 0.001, "max_rotation_rad": 0.01,
        }))
        node = leaves(payload)["settled"]
        self.assertEqual(node["verdict"], "pass")
        self.assertEqual(node["actual_value"]["max_displacement_m"], 0.0)
        self.assertLess(node["actual_value"]["max_rotation_rad"], 0.01)


class CartPoleTests(unittest.TestCase):
    """Topology 2: an inverted pendulum must stay upright while the cart drifts."""

    def test_upright_site_and_effort_pass(self):
        payload = run_eval(RUNS["cart"], CART_FULL)
        self.assertEqual(payload["verdict"], "pass")
        found = leaves(payload)
        self.assertTrue(all(node["verdict"] == "pass" for node in found.values()))
        self.assertLess(found["upright"]["actual_value"]["euler_error_rad"], 0.01)
        self.assertGreater(found["height"]["actual_value"]["min_observed_m"], 0.55)
        self.assertLess(found["force"]["actual_value"]["max_force_n"], 45.0)

    def test_site_height_is_the_declared_model_offset(self):
        _meta, _fields, series, times = read_replay(RUNS["cart"])
        local = np.asarray([0.0, 0.0, 0.5])
        world = series["body.pole.pos"] + quat_rotate(series["body.pole.quat"], local)
        height = (world - series["body.cart.pos"])[:, 2]
        payload = run_eval(RUNS["cart"], _objective({
            "kind": "relative_distance", "id": "height", "a": {"body": "cart"},
            "b": {"site": "tip"}, "metric": "axis", "axis": [0, 0, 1], "min_m": 0.5,
        }))
        node = leaves(payload)["height"]
        self.assertEqual(node["verdict"], "pass")
        self.assertAlmostEqual(node["actual_value"]["min_observed_m"], float(height.min()),
                               places=9)
        self.assertAlmostEqual(node["actual_value"]["max_observed_m"], float(height.max()),
                               places=9)

    def test_site_height_max_violation_is_exact(self):
        _meta, _fields, series, times = read_replay(RUNS["cart"])
        local = np.asarray([0.0, 0.0, 0.5])
        world = series["body.pole.pos"] + quat_rotate(series["body.pole.quat"], local)
        height = (world - series["body.cart.pos"])[:, 2]
        window = (times >= 3.0) & (times <= 4.0)
        index, expected = first_bad(times, window & (height > 0.5))
        payload = run_eval(RUNS["cart"], _objective({
            "kind": "relative_distance", "id": "too_tall", "a": {"body": "cart"},
            "b": {"site": "tip"}, "metric": "axis", "axis": [0, 0, 1],
            "max_m": 0.5, "window": [3.0, 4.0],
        }))
        node = leaves(payload)["too_tall"]
        self.assertEqual(node["first_violation_s"], expected)
        self.assertEqual(node["evidence_anchor"]["frame_index"], index)

    def test_stability_catches_late_cart_drift_at_the_exact_frame(self):
        _meta, _fields, series, times = read_replay(RUNS["cart"])
        hold = 1.0
        start = int(np.searchsorted(times, float(times[-1]) - hold - 1e-6, side="left"))
        drift = np.linalg.norm(series["body.cart.pos"][start:] - series["body.cart.pos"][start],
                               axis=1)
        local = int(np.flatnonzero(drift > 0.002)[0])
        expected_index = start + local
        payload = run_eval(RUNS["cart"], _objective({
            "kind": "stability", "id": "cart_hold", "body": "cart", "hold_s": hold,
            "max_displacement_m": 0.002,
        }))
        node = leaves(payload)["cart_hold"]
        self.assertEqual(payload["verdict"], "fail")
        self.assertEqual(node["first_violation_s"], float(times[expected_index]))
        self.assertEqual(node["evidence_anchor"]["frame_index"], expected_index)
        self.assertGreater(node["actual_value"]["max_displacement_m"], 0.08)


class ObstacleTests(unittest.TestCase):
    """Topology 3: a sliding block must not touch a static obstacle."""

    def test_forbidden_contact_is_located_at_the_first_contact_frame(self):
        meta, _fields, _series, times = read_replay(RUNS["hit"])
        geoms = scene_geoms(RUNS["hit"])
        hits = [row["frame"] for row in meta["contactFrames"]
                if any({item["geomA"], item["geomB"]} == {geoms["block"], geoms["obstacle"]}
                       for item in row["contacts"])]
        self.assertTrue(hits, "the hit fixture must record the block-obstacle contact")
        index = int(hits[0])
        payload = run_eval(RUNS["hit"], _objective({
            "kind": "contact_invariant", "id": "no_obstacle", "mode": "forbid",
            "bodies": ["block", "obstacle"], "max_force_n": 0.0,
        }))
        node = leaves(payload)["no_obstacle"]
        self.assertEqual(payload["verdict"], "fail")
        self.assertEqual(node["first_violation_s"], float(times[index]))
        self.assertEqual(node["evidence_anchor"]["frame_index"], index)
        self.assertGreater(node["actual_value"]["max_observed_n"], 0.0)
        self.assertLess(node["first_violation_s"], 0.2)

    def test_clear_path_passes_even_though_other_contacts_are_recorded(self):
        meta, _fields, _series, times = read_replay(RUNS["miss"])
        self.assertTrue(len(meta["contactFrames"]) > 0,
                        "the floor contact must keep the contact channel available")
        payload = run_eval(RUNS["miss"], _objective({
            "kind": "contact_invariant", "id": "no_obstacle", "mode": "forbid",
            "bodies": ["block", "obstacle"], "max_force_n": 0.0,
        }))
        node = leaves(payload)["no_obstacle"]
        self.assertEqual(node["verdict"], "pass")
        self.assertEqual(node["actual_value"]["max_observed_n"], 0.0)
        self.assertEqual(node["actual_value"]["frames_with_contact"], 0)


class CompositeAndUnknownTests(unittest.TestCase):
    def test_all_reports_the_earliest_failure_and_all_unknowns(self):
        payload = run_eval(RUNS["carry"], _objective(
            {"kind": "no_physics_warning", "id": "clean"},
            {"kind": "relative_distance", "id": "gap_fail", "a": {"body": "finger"},
             "b": {"body": "block"}, "min_m": 0.30, "window": [3.2, 3.7]},
            {"kind": "body_pose", "id": "wall_pose", "body": "wall",
             "euler": [0, 0, 0], "euler_tolerance_rad": 0.1},
        ))
        self.assertEqual(payload["verdict"], "fail")
        self.assertEqual(payload["failed_assertions"], ["gap_fail"])
        self.assertEqual(payload["unknown_assertions"], ["wall_pose"])
        root = payload["assertions"][0]
        self.assertEqual(root["detail"], "1 pass / 1 fail / 1 unknown")
        self.assertEqual(root["first_violation_s"],
                         leaves(payload)["gap_fail"]["first_violation_s"])
        self.assertEqual(leaves(payload)["wall_pose"]["detail"].split(":")[0],
                         "channel_missing")

    def test_any_is_kleene_strict(self):
        fail_gap = {"kind": "relative_distance", "id": "gap_fail", "a": {"body": "finger"},
                    "b": {"body": "block"}, "min_m": 0.30, "window": [3.2, 3.7]}
        unknown_wall = {"kind": "body_pose", "id": "wall_pose", "body": "wall",
                        "euler": [0, 0, 0], "euler_tolerance_rad": 0.1}
        clean = {"kind": "no_physics_warning", "id": "clean"}
        self.assertEqual(run_eval(RUNS["carry"],
                                  {"any": [fail_gap, unknown_wall]})["verdict"],
                         "unknown")
        self.assertEqual(run_eval(RUNS["carry"],
                                  {"any": [fail_gap, clean]})["verdict"], "pass")
        self.assertEqual(run_eval(RUNS["carry"], {"any": [
            fail_gap, {"kind": "relative_distance", "id": "gap_fail2",
                       "a": {"body": "finger"}, "b": {"body": "block"},
                       "min_m": 0.31, "window": [3.2, 3.7]},
        ]})["verdict"], "fail")

    def test_window_outside_and_empty_are_unknown(self):
        base = {"kind": "body_pose", "id": "later", "body": "block",
                "position": [0.04, 0, 0.03], "position_tolerance_m": 0.1}
        outside = dict(base, window=[3.9, 4.2])
        empty = dict(base, window=[3.203, 3.209])
        for objective, code in ((outside, "window_outside"), (empty, "window_empty")):
            with self.subTest(code=code):
                payload = run_eval(RUNS["carry"], _objective(objective))
                node = leaves(payload)["later"]
                self.assertEqual(node["verdict"], "unknown")
                self.assertIn(code, node["detail"])
                self.assertEqual(node["evidence_anchor"]["reason"], code)

    def test_unknown_targets_never_guess(self):
        cases = [
            ({"kind": "body_pose", "id": "x", "body": "wall", "euler": [0, 0, 0],
              "euler_tolerance_rad": 0.1}, "channel_missing"),
            ({"kind": "contact_invariant", "id": "x", "mode": "forbid",
              "bodies": ["ghost", "block"]}, "body_unknown"),
            ({"kind": "contact_invariant", "id": "x", "mode": "forbid",
              "geoms": ["ghost", "block"]}, "geom_unknown"),
            ({"kind": "relative_distance", "id": "x", "a": {"body": "finger"},
              "b": {"site": "nope"}, "min_m": 0.1}, "site_unavailable"),
            ({"kind": "relative_distance", "id": "x", "a": {"body": "finger"},
              "b": {"site": "wall_mark"}, "min_m": 0.1}, "site_body_unavailable"),
        ]
        for node, code in cases:
            with self.subTest(code=code):
                payload = run_eval(RUNS["carry"], _objective(node))
                result = leaves(payload)["x"]
                self.assertEqual(result["verdict"], "unknown")
                self.assertEqual(result["evidence_anchor"]["reason"], code)

    def test_empty_contact_channel_is_unknown(self):
        payload = run_eval(RUNS["floating"], _objective({
            "kind": "contact_invariant", "id": "touch", "mode": "require",
            "bodies": ["cart", "pole"], "min_force_n": 0.1,
        }))
        node = leaves(payload)["touch"]
        self.assertEqual(node["verdict"], "unknown")
        self.assertEqual(node["evidence_anchor"]["reason"], "contact_channel_unavailable")

    def test_condition_that_matches_no_frame_is_unknown(self):
        payload = run_eval(RUNS["carry"], _objective({
            "kind": "contact_invariant", "id": "high_grasp", "mode": "require",
            "bodies": ["finger", "block"], "min_force_n": 0.1,
            "when": {"target": {"body": "block"}, "axis": [0, 0, 1], "min_m": 10.0},
        }))
        node = leaves(payload)["high_grasp"]
        self.assertEqual(node["verdict"], "unknown")
        self.assertEqual(node["evidence_anchor"]["reason"], "condition_empty")


class NoPhysicsValueTests(unittest.TestCase):
    def test_warning_abort_and_non_finite_are_not_a_pass(self):
        def context(status, warnings=(), diverged=False, frames=None):
            return SimpleNamespace(
                receipt={"execution": {"status": status, "physicsWarnings": list(warnings),
                                       "diverged": diverged}},
                view=SimpleNamespace(frame_count=len(frames), times=np.arange(len(frames), dtype=float),
                                     _frames=np.asarray(frames, dtype=float)),
            )

        node = {"id": "clean", "kind": "no_physics_warning"}
        aborted = _assert_no_physics(node, context("aborted", frames=np.zeros((2, 2))))
        self.assertEqual(aborted["verdict"], "unknown")
        self.assertEqual(aborted["evidence_anchor"]["reason"], "execution_incomplete")
        warned = _assert_no_physics(node, context("completed", ["contact warmstart"],
                                                     frames=np.zeros((2, 2))))
        self.assertEqual(warned["verdict"], "unknown")
        self.assertEqual(warned["evidence_anchor"]["reason"], "physics_warning")
        diverged = _assert_no_physics(node, context("diverged", ["nan qacc"], True,
                                                    frames=np.zeros((2, 2))))
        self.assertEqual(diverged["verdict"], "fail")
        self.assertEqual(diverged["first_violation_s"], 1.0)
        bad = np.zeros((2, 2))
        bad[1, 0] = float("nan")
        nan = _assert_no_physics(node, context("completed", frames=bad))
        self.assertEqual(nan["verdict"], "fail")
        self.assertEqual(nan["evidence_anchor"]["frame_index"], 1)


class ReceiptGateTests(unittest.TestCase):
    def _copy(self, name):
        target = RUNS["root"] / name
        shutil.copytree(RUNS["hit"], target)
        return target

    def test_tampered_replay_is_unknown_and_never_written(self):
        target = self._copy("tampered")
        payload = bytearray((target / "replay.v1.bin").read_bytes())
        payload[-1] ^= 0x01
        (target / "replay.v1.bin").write_bytes(bytes(payload))
        outcome = evaluate_run(target, _objective({
            "kind": "contact_invariant", "id": "no_obstacle", "mode": "forbid",
            "bodies": ["block", "obstacle"], "max_force_n": 0.0,
        }))
        evaluation = outcome["evaluation"]
        self.assertEqual(evaluation["verdict"], "unknown")
        self.assertEqual(evaluation["unknown_assertions"], ["receipt_invalid"])
        self.assertFalse(outcome["written"])
        self.assertIsNone(outcome["evaluationPath"])
        self.assertFalse((target / EVALUATION_NAME).exists())
        codes = [row["code"] for row in evaluation["receipt_problems"]]
        self.assertIn("artifact_hash", codes)

    def test_missing_receipt_is_unknown(self):
        target = self._copy("no_receipt")
        (target / "receipt.json").unlink()
        outcome = evaluate_run(target, _objective({"kind": "no_physics_warning", "id": "x"}))
        self.assertEqual(outcome["evaluation"]["verdict"], "unknown")
        self.assertEqual(outcome["evaluation"]["unknown_assertions"], ["receipt_invalid"])
        self.assertFalse((target / EVALUATION_NAME).exists())

    def test_second_verification_blocks_a_mid_evaluation_swap(self):
        target = self._copy("late_swap")
        original = (target / "replay.v1.bin").read_bytes()
        import evaluator

        real = evaluator.verify_run_receipt
        calls = {"count": 0}

        def flaky(directory):
            calls["count"] += 1
            if calls["count"] == 2:
                raw = bytearray(original)
                raw[-1] ^= 0x01
                (target / "replay.v1.bin").write_bytes(bytes(raw))
            return real(directory)

        evaluator.verify_run_receipt = flaky
        try:
            outcome = evaluate_run(target, _objective({"kind": "no_physics_warning", "id": "x"}))
        finally:
            evaluator.verify_run_receipt = real
        self.assertEqual(outcome["evaluation"]["verdict"], "unknown")
        self.assertFalse(outcome["written"])
        self.assertFalse((target / EVALUATION_NAME).exists())
        self.assertIn("receipt", outcome["evaluation"]["unknown_assertions"])


class RobustnessTests(unittest.TestCase):
    def _matrix(self, cases, minimum=1.0):
        return _objective(
            {"kind": "body_pose", "id": "upright", "body": "pole", "euler": [0, 0, 0],
             "euler_tolerance_rad": 0.08, "window": [3.0, 4.0]},
            {"kind": "robustness_matrix", "id": "matrix", "min_pass_rate": minimum,
             "cases": cases},
        )

    def _run_matrix(self, label, cases, minimum=1.0):
        root = RUNS["root"] / ("robustness-" + label)
        if root.exists():
            shutil.rmtree(root)
        return run_eval(RUNS["cart"], self._matrix(cases, minimum),
                        robustness_root=root), root

    def test_fixed_structure_survives_mass_friction_and_small_push(self):
        cases = [
            {"id": "mass15", "overrides": {"body_mass_scale": {"cart": 1.5}}},
            {"id": "friction05", "overrides": {"geom_friction_scale": {"floor": 0.5}}},
            {"id": "push5n", "perturbations": [
                {"t_s": 2.5, "duration_s": 0.1, "body": "cart", "force_n": [5.0, 0, 0]}]},
        ]
        payload, root = self._run_matrix("pass", cases, minimum=0.75)
        matrix = leaves(payload)["matrix"]
        self.assertEqual(payload["verdict"], "pass")
        self.assertEqual(matrix["verdict"], "pass")
        self.assertEqual(matrix["actual_value"]["counts"], {"pass": 3, "fail": 0, "unknown": 0})
        self.assertEqual(matrix["actual_value"]["denominator"], 3)
        self.assertEqual(matrix["actual_value"]["pass_rate"], 1.0)
        self.assertTrue(payload["robustness"]["unknown_excluded_from_denominator"])
        for case in payload["robustness"]["cases"]:
            self.assertEqual(case["verdict"], "pass", case)
            self.assertTrue((root / case["id"] / "run" / EVALUATION_NAME).is_file())

    def test_one_weak_case_is_tolerated_only_at_the_declared_rate(self):
        cases = [
            {"id": "mass15", "overrides": {"body_mass_scale": {"cart": 1.5}}},
            {"id": "friction05", "overrides": {"geom_friction_scale": {"floor": 0.5}}},
            {"id": "push5n", "perturbations": [
                {"t_s": 2.5, "duration_s": 0.1, "body": "cart", "force_n": [5.0, 0, 0]}]},
            {"id": "push80", "perturbations": [
                {"t_s": 2.5, "duration_s": 0.2, "body": "cart", "force_n": [80.0, 0, 0]}]},
        ]
        lenient, lenient_root = self._run_matrix("lenient", cases, minimum=0.75)
        strict, _strict_root = self._run_matrix("strict", cases, minimum=0.8)
        matrix = leaves(lenient)["matrix"]
        self.assertEqual(lenient["verdict"], "pass")
        self.assertEqual(matrix["actual_value"]["counts"],
                         {"pass": 3, "fail": 1, "unknown": 0})
        self.assertEqual(matrix["actual_value"]["denominator"], 4)
        self.assertAlmostEqual(matrix["actual_value"]["pass_rate"], 0.75)
        failing = [row for row in lenient["robustness"]["cases"] if row["verdict"] == "fail"]
        self.assertEqual([row["id"] for row in failing], ["push80"])
        self.assertIsNotNone(failing[0]["first_violation_s"])
        child = json.loads((lenient_root / "push80" / "run" / EVALUATION_NAME)
                           .read_text(encoding="utf-8"))
        self.assertEqual(failing[0]["first_violation_s"],
                         min(row["first_violation_s"] for row in leaves(child).values()
                             if row["first_violation_s"] is not None))
        self.assertEqual(leaves(strict)["matrix"]["verdict"], "fail")
        self.assertEqual(strict["verdict"], "fail")

    def test_unknown_case_is_excluded_from_the_denominator(self):
        cases = [
            {"id": "mass15", "overrides": {"body_mass_scale": {"cart": 1.5}}},
            {"id": "friction05", "overrides": {"geom_friction_scale": {"floor": 0.5}}},
            {"id": "push5n", "perturbations": [
                {"t_s": 2.5, "duration_s": 0.1, "body": "cart", "force_n": [5.0, 0, 0]}]},
            {"id": "ghost", "perturbations": [
                {"t_s": 2.5, "duration_s": 0.1, "body": "ghost", "force_n": [5.0, 0, 0]}]},
        ]
        payload, _root = self._run_matrix("unknown", cases)
        matrix = leaves(payload)["matrix"]
        self.assertEqual(payload["verdict"], "unknown")
        self.assertEqual(matrix["actual_value"]["counts"],
                         {"pass": 3, "fail": 0, "unknown": 1})
        self.assertEqual(matrix["actual_value"]["denominator"], 3)
        self.assertEqual(matrix["actual_value"]["pass_rate"], 1.0)
        ghost = [row for row in payload["robustness"]["cases"] if row["id"] == "ghost"][0]
        self.assertEqual(ghost["verdict"], "unknown")
        self.assertEqual(ghost["detail"], "perturbation_invalid")

    def test_matrix_only_objective_has_no_base_to_evaluate(self):
        payload = run_eval(RUNS["cart"], _objective({
            "kind": "robustness_matrix", "id": "matrix",
            "cases": [{"id": "mass15", "overrides": {"body_mass_scale": {"cart": 1.5}}}],
        }))
        matrix = leaves(payload)["matrix"]
        self.assertEqual(matrix["verdict"], "unknown")
        self.assertEqual(matrix["actual_value"]["denominator"], 0)
        self.assertEqual(matrix["detail"], "0 pass / 0 fail / 1 unknown; pass_rate=n/a")
        self.assertEqual(matrix["evidence_anchor"]["reason"], "robustness_case_unknown")

    def test_reruns_lock_the_original_mjcf_controller_and_first_state(self):
        cases = [{"id": "mass15", "overrides": {"body_mass_scale": {"cart": 1.5}}}]
        payload, root = self._run_matrix("lock", cases)
        parent = RUNS["cart"]
        case = root / "mass15" / "run"
        parent_receipt = json.loads((parent / "receipt.json").read_text(encoding="utf-8"))
        child_receipt = json.loads((case / "receipt.json").read_text(encoding="utf-8"))
        self.assertEqual((case / "model.mjcf").read_bytes(),
                         (parent / "model.mjcf").read_bytes())
        self.assertEqual((case / "controller.json").read_bytes(),
                         (parent / "controller.json").read_bytes())
        self.assertEqual(child_receipt["digests"]["mjcfSha256"],
                         parent_receipt["digests"]["mjcfSha256"])
        self.assertEqual(child_receipt["digests"]["controllerSha256"],
                         parent_receipt["digests"]["controllerSha256"])
        self.assertNotEqual((case / "scene.v1.json").read_bytes(),
                            (parent / "scene.v1.json").read_bytes())
        _parent_meta, _parent_fields, parent_series, _parent_times = read_replay(parent)
        _child_meta, _child_fields, child, _child_times = read_replay(case)
        self.assertTrue(np.array_equal(child["joint.slider.qpos"][0],
                                       parent_series["joint.slider.qpos"][0]))
        self.assertTrue(np.array_equal(child["joint.hinge.qpos"][0],
                                       parent_series["joint.hinge.qpos"][0]))
        self.assertEqual(leaves(payload)["matrix"]["verdict"], "pass")

    def test_matrix_does_not_mutate_the_parent_run(self):
        parent = RUNS["cart"]
        names = ("receipt.json", "scene.v1.json", "replay.v1.json", "replay.v1.bin",
                 "model.mjcf", "controller.json")
        before = {name: hashlib.sha256((parent / name).read_bytes()).hexdigest()
                  for name in names}
        payload, _root = self._run_matrix("immutable", [
            {"id": "mass15", "overrides": {"body_mass_scale": {"cart": 1.5}}},
            {"id": "push5n", "perturbations": [
                {"t_s": 2.5, "duration_s": 0.1, "body": "cart", "force_n": [5.0, 0, 0]}]},
        ])
        after = {name: hashlib.sha256((parent / name).read_bytes()).hexdigest()
                 for name in names}
        self.assertEqual(before, after)
        self.assertEqual(payload["verdict"], "pass")
        self.assertFalse((parent / EVALUATION_NAME).exists())


class ArtifactTests(unittest.TestCase):
    def _copy_carry(self, name):
        target = RUNS["root"] / name
        shutil.copytree(RUNS["carry"], target)
        if (target / EVALUATION_NAME).exists():
            (target / EVALUATION_NAME).unlink()
        return target

    def test_write_and_load_manifest_are_hash_sealed(self):
        target = self._copy_carry("write_run")
        outcome = evaluate_run(target, CARRY_FULL, write=True)
        evaluation = outcome["evaluation"]
        self.assertTrue(outcome["written"])
        self.assertEqual(outcome["evaluationPath"], str(target / EVALUATION_NAME))
        self.assertEqual(evaluation["schema"], SCHEMA)
        self.assertEqual(evaluation["artifact"], {"name": EVALUATION_NAME, "written": True})
        self.assertEqual(evaluation["evaluation_sha256"], digest_of(evaluation))
        loaded = load_evaluation(target)
        self.assertEqual(loaded, evaluation)
        self.assertEqual(loaded["verdict"], "pass")

    def test_no_write_never_creates_or_replaces_the_manifest(self):
        target = self._copy_carry("no_write")
        outcome = evaluate_run(target, CARRY_FULL, write=False)
        self.assertFalse(outcome["written"])
        self.assertFalse((target / EVALUATION_NAME).exists())
        self.assertFalse(outcome["evaluation"]["artifact"]["written"])

    def test_seal_is_deterministic_across_independent_calls(self):
        first = run_eval(RUNS["carry"], CARRY_FULL)
        second = run_eval(RUNS["carry"], CARRY_FULL)
        self.assertEqual(first["evaluation_sha256"], second["evaluation_sha256"])
        self.assertEqual(first["objective_sha256"], second["objective_sha256"])

    def test_evaluation_never_rewrites_sealed_artifacts(self):
        target = self._copy_carry("immutable_eval")
        names = ("receipt.json", "scene.v1.json", "replay.v1.json", "replay.v1.bin",
                 "model.mjcf", "controller.json")
        before = {name: (target / name).read_bytes() for name in names}
        evaluate_run(target, CARRY_FULL, write=True)
        after = {name: (target / name).read_bytes() for name in names}
        self.assertEqual(before, after)

    def test_cli_exit_code_matches_the_verdict(self):
        target = RUNS["carry"]
        passing = RUNS["root"] / "passing-objective.json"
        failing = RUNS["root"] / "failing-objective.json"
        passing.write_text(json.dumps(CARRY_FULL), encoding="utf-8")
        failing.write_text(json.dumps(_objective({
            "kind": "relative_distance", "id": "gap", "a": {"body": "finger"},
            "b": {"body": "block"}, "min_m": 0.30, "window": [3.2, 3.7],
        })), encoding="utf-8")
        for path, code in ((passing, 0), (failing, 1)):
            with self.subTest(code=code):
                stream = io.StringIO()
                with contextlib.redirect_stdout(stream):
                    status = evaluator_main(["--run-dir", str(target), "--objective",
                                             str(path), "--no-write"])
                payload = json.loads(stream.getvalue())
                self.assertEqual(status, code)
                self.assertEqual(payload["verdict"], "pass" if code == 0 else "fail")


class ObjectiveBoundaryTests(unittest.TestCase):
    def assert_code(self, objective, code="objective_invalid"):
        with self.assertRaises(EvaluationError) as caught:
            evaluate_run(RUNS["carry"], objective)
        self.assertEqual(caught.exception.code, code)

    def test_malformed_objectives_are_rejected_before_any_run_is_read(self):
        cases = {
            "unknown kind": {"kind": "teleport"},
            "unknown key": {"kind": "stability", "body": "block", "hold_s": 1.0,
                            "max_displacement_m": 0.01, "bogus": 1},
            "composite mix": {"all": [{"kind": "no_physics_warning"}], "kind": "any"},
            "empty composite": {"all": []},
            "duplicate ids": {"assertions": [
                {"kind": "no_physics_warning", "id": "dup"},
                {"kind": "no_physics_warning", "id": "dup"}]},
            "assertions with all": {"assertions": [], "all": [
                {"kind": "no_physics_warning"}]},
            "reversed window": {"kind": "body_pose", "body": "block",
                                 "euler": [0, 0, 0], "euler_tolerance_rad": 0.1,
                                 "window": [2.0, 1.0]},
            "body and site": {"kind": "relative_distance", "a": {"body": "finger"},
                              "b": {"body": "block", "site": "tip"}, "min_m": 0.1},
            "no distance limit": {"kind": "relative_distance", "a": {"body": "finger"},
                                  "b": {"body": "block"}},
            "bad contact mode": {"kind": "contact_invariant", "mode": "maybe",
                                 "bodies": ["finger", "block"]},
            "two metrics": {"kind": "body_pose", "body": "block"},
            "bad robustness rate": {"kind": "robustness_matrix", "min_pass_rate": 1.5,
                                    "cases": [{"id": "a"}]},
            "empty robustness": {"kind": "robustness_matrix", "cases": []},
            "duplicate case ids": {"kind": "robustness_matrix", "cases": [
                {"id": "a"}, {"id": "a"}]},
        }
        for label, objective in cases.items():
            with self.subTest(label):
                self.assert_code(objective)

    def test_schema_mismatch_is_its_own_code(self):
        self.assert_code({"schema": "trylo-embodiment-objective/2",
                          "assertions": [{"kind": "no_physics_warning"}]},
                         "objective_schema")


if __name__ == "__main__":
    unittest.main()
