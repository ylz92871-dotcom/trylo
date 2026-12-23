"""Independent kinematic and physical checks for the generated MJCF."""
import json
from pathlib import Path
import sys
import unittest

import mujoco as mj
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "toolchain" / "physical-design"))
from body_make import build_xml, describe


TASK = dict(start_mm=[-80, 0], target_mm=[80, 0], size_mm=30, mass_g=65,
            tray_inner_mm=90, rim_mm=12, hold_ms=400)
BODY = dict(axes="xz", span_mm=220, opening_mm=42, grip_force_n=6.0,
            pad_friction=1.1, rail_y_mm=0)
WORLD = dict(offset_mm=[0, 0, 0], friction_scale=1.0, blind=False)


def model_data(task=TASK, body=BODY, world=WORLD):
    model = mj.MjModel.from_xml_string(build_xml(task, body, world))
    data = mj.MjData(model)
    for name, value in dict(x=0, z=0.14, left=body["opening_mm"]/2000,
                            right=body["opening_mm"]/2000).items():
        data.joint(name).qpos[0] = value
        data.actuator(name).ctrl[0] = value
    mj.mj_forward(model, data)
    return model, data


def motion(model, data, duration_ms, **goals_mm):
    """Smooth controls only. The cube and joints evolve through the solver."""
    start = data.ctrl.copy()
    end = start.copy()
    for name, value in goals_mm.items():
        end[model.actuator(name).id] = value / 1000
    for step in range(1, duration_ms + 1):
        s = step / duration_ms
        data.ctrl[:] = start + (end - start) * (s**3 * (10 - 15*s + 6*s*s))
        mj.mj_step(model, data)
    mj.mj_forward(model, data)


def grip_contacts(model, data):
    pairs = []
    for c in data.contact:
        names = {model.geom(i).name for i in c.geom}
        if "block" in names and names.intersection({"finger_l", "finger_r"}):
            pairs.append(c)
    return pairs


def lift(force, scale):
    model, data = model_data(body=dict(BODY, grip_force_n=force),
                             world=dict(WORLD, friction_scale=scale))
    motion(model, data, 600, x=-80, z=95, left=19.2, right=19.2)
    motion(model, data, 560, z=15)
    motion(model, data, 400, left=7.5, right=7.5)
    mu = [c.friction[0] for c in grip_contacts(model, data)]
    motion(model, data, 560, z=95)
    return model, data, mu


def transfer(force, scale):
    model, data, mu = lift(force, scale)
    motion(model, data, 1000, x=80)
    lifted = data.body("block").xpos.copy() * 1000
    motion(model, data, 560, z=15)
    placed = data.body("block").xpos.copy() * 1000
    motion(model, data, 400, left=19.2, right=19.2)
    motion(model, data, 560, z=95)
    mj.mj_step(model, data, nstep=600)
    return model, data, mu, lifted, placed


class MakeTests(unittest.TestCase):
    def test_two_topologies_and_offset_preserve_encoder(self):
        for axes, rail in (("xz", 9), ("xyz", 0)):
            body = dict(BODY, axes=axes, rail_y_mm=rail)
            model, data = model_data(body=body, world=dict(WORLD, offset_mm=[6, -4, 2]))
            self.assertEqual(model.nu, 4 if axes == "xz" else 5)
            self.assertEqual(model.opt.timestep, 0.001)
            self.assertEqual(model.neq, 0)
            np.testing.assert_allclose(data.body("carriage").xpos * 1000, [0, rail, 140])
            np.testing.assert_allclose(data.site("tcp").xpos * 1000, [6, rail - 4, 142])
            for name, sign in (("finger_l", -1), ("finger_r", 1)):
                np.testing.assert_allclose(model.geom(name).size * 1000, [3, 8, 10])
                diff = data.geom(name).xpos - data.site("tcp").xpos
                np.testing.assert_allclose(diff * 1000, [sign * 24, 0, 0])
            self.assertEqual(json.loads(json.dumps(describe(body), allow_nan=False))["axes"], axes)

    def test_full_z_travel_is_clear_of_overhead_slides(self):
        for topology in ("xz", "xyz"):
            model, data = model_data(body=dict(BODY, axes=topology))
            motion(model, data, 500, z=180)
            contacts = [{model.geom(i).name for i in c.geom} for c in data.contact]
            self.assertTrue(all(pair == {"table", "block"} for pair in contacts), contacts)
            self.assertAlmostEqual(data.body("carriage").xpos[2], .18, delta=.0002)

    def test_nominal_light_grip_is_centered_before_opening(self):
        model, data, mu, lifted, placed = transfer(1, 1)
        self.assertTrue(mu)
        np.testing.assert_allclose(mu, 1.1)
        np.testing.assert_allclose(lifted, [80, 0, 95], atol=.6)
        np.testing.assert_allclose(placed, [80, 0, 15], atol=.6)
        self.assertFalse(grip_contacts(model, data))
        np.testing.assert_allclose(data.body("block").xpos * 1000, [80, 0, 15], atol=.6)

    def test_pad_friction_below_block_friction_can_fail_then_recover(self):
        for force in (1, 6):
            model, data, mu, lifted, _ = transfer(force, .22)
            self.assertTrue(mu)
            np.testing.assert_allclose(mu, 1.1 * .22)
            if force == 1:
                self.assertLess(lifted[2], 16)
                self.assertLess(data.body("block").xpos[0], 0)
            else:
                self.assertGreater(lifted[2], 85)
                np.testing.assert_allclose(data.body("block").xpos * 1000, [80, 0, 15], atol=1)
            self.assertFalse(grip_contacts(model, data))

    def test_friction_supports_weight_then_open_jaws_allow_free_fall(self):
        model, data, _ = lift(6, 1)
        mj.mj_step(model, data, nstep=120)
        mj.mj_forward(model, data)
        block = model.geom("block").id
        forces = {"finger_l": np.zeros(3), "finger_r": np.zeros(3)}
        for index, contact in enumerate(data.contact):
            if block not in contact.geom:
                continue
            first, second = contact.geom
            other = first if second == block else second
            # Contact coordinates give the wrench on geom 2 in the contact frame.
            wrench = np.zeros(6)
            mj.mj_contactForce(model, data, index, wrench)
            world = contact.frame.reshape(3, 3).T @ wrench[:3]
            forces[model.geom(other).name] += world if second == block else -world
        np.testing.assert_allclose(forces["finger_l"] + forces["finger_r"],
                                   [0, 0, .065 * 9.81], atol=1e-4)
        self.assertAlmostEqual(forces["finger_l"][0], 6, delta=.01)
        self.assertAlmostEqual(forces["finger_r"][0], -6, delta=.01)

        for name in ("left", "right"):
            data.actuator(name).ctrl[0] = .021
        mj.mj_step(model, data, nstep=40)
        self.assertFalse(grip_contacts(model, data))
        speed = data.joint("block").qvel[2]
        mj.mj_step(model, data, nstep=40)
        acceleration = (data.joint("block").qvel[2] - speed) / .04
        self.assertAlmostEqual(acceleration, -9.81, delta=.001)
        self.assertGreater(data.body("block").xpos[2], .05)
        mj.mj_step(model, data, nstep=300)
        self.assertAlmostEqual(data.body("block").xpos[2], .015, delta=.0002)

    def test_nominal_inventory_matches_compiled_assembly(self):
        for topology in ("xz", "xyz"):
            body = dict(BODY, axes=topology, span_mm=320, opening_mm=60, grip_force_n=14)
            model, _ = model_data(body=body)
            report = describe(body)
            expected = set(topology) | {"left", "right"}
            self.assertEqual({row["name"] for row in report["joints"]}, expected)
            self.assertEqual(report["modules"]["horizontal_slides"], len(topology)-1)
            self.assertEqual(report["span_mm"], 320)
            mass = model.body_mass.sum() - model.body("block").mass[0]
            self.assertAlmostEqual(report["moving_mass_g"], mass * 1000)
            for j in report["joints"]:
                index = model.joint(j["name"]).id
                drive = model.actuator(j["name"])
                self.assertTrue(drive.forcelimited[0])
                self.assertEqual(drive.trnid[0], index)
                self.assertEqual(drive.gainprm[0], j["kp_n_per_m"])
                self.assertEqual(-drive.biasprm[2], j["kv_ns_per_m"])
                self.assertEqual(model.dof_damping[model.jnt_dofadr[index]], j["damping_ns_per_m"])
                self.assertEqual(drive.forcerange[1], j["force_limit_n"])
                np.testing.assert_allclose(drive.ctrlrange * 1000, j["range_mm"])
                np.testing.assert_allclose(model.jnt_axis[index], j["axis"])
                np.testing.assert_allclose(model.jnt_range[index], drive.ctrlrange)

    def test_rim_stops_low_finger_instead_of_allowing_crossing(self):
        model, data = model_data()
        motion(model, data, 600, z=15)
        motion(model, data, 400, x=12)
        pairs = [{model.geom(i).name for i in c.geom} for c in data.contact]
        self.assertIn({"finger_r", "rim_x_min"}, pairs)
        outer_x = data.geom("finger_r").xpos[0] + model.geom("finger_r").size[0]
        self.assertLess(outer_x, .0315)

    def test_world_properties_and_offset_are_not_faked_by_controller(self):
        body = dict(BODY, axes="xyz", opening_mm=60, span_mm=320)
        task = dict(TASK, size_mm=40, mass_g=200, start_mm=[-130, -25],
                    target_mm=[104, 60], tray_inner_mm=78, rim_mm=18)
        world = dict(WORLD, offset_mm=[-8, 4, 7])
        self.assertEqual(build_xml(task, body, world),
                         build_xml(task, body, dict(world, blind=True)))
        model, data = model_data(task, body, world)
        block = model.body("block")
        self.assertEqual(model.nmocap, 0)
        self.assertEqual(model.joint("block").type[0], mj.mjtJoint.mjJNT_FREE)
        self.assertAlmostEqual(block.mass[0], .2)
        np.testing.assert_allclose(block.inertia, [.2 * .04**2 / 6] * 3)
        np.testing.assert_allclose(data.body("block").xpos * 1000, [-130, -25, 20])
        for axis, label in enumerate(("x", "y")):
            for sign, suffix in ((-1, "min"), (1, "max")):
                wall = model.geom(f"rim_{label}_{suffix}")
                self.assertAlmostEqual(wall.size[axis]*2000, 4)
                self.assertAlmostEqual(wall.pos[axis]*1000, task["target_mm"][axis]+sign*41)
                self.assertAlmostEqual(wall.size[2]*2000, 18)
        motion(model, data, 800, x=65, y=-42, z=90, left=19, right=19)
        # Compare the nominal center after settling both independent servos.
        mj.mj_step(model, data, nstep=150)
        mj.mj_forward(model, data)
        tcp = data.site("tcp").xpos
        center = (data.geom("finger_l").xpos + data.geom("finger_r").xpos) / 2
        np.testing.assert_allclose(tcp, center, atol=1e-7)
        np.testing.assert_allclose((tcp-data.body("carriage").xpos)*1000, world["offset_mm"])
        np.testing.assert_allclose(tcp*1000, [57, -38, 97], atol=.05)

    def test_bad_geometry_does_not_become_xml(self):
        for field, value in (("axes", "xy"), ("grip_force_n", -1), ("opening_mm", 0),
                             ("pad_friction", float("nan")), ("span_mm", True)):
            with self.subTest(field=field), self.assertRaises(ValueError):
                build_xml(TASK, {**BODY, field: value}, WORLD)
        with self.assertRaises(ValueError):
            build_xml(TASK, BODY, dict(WORLD, offset_mm=[0, 0, "bad"]))

    def test_free_block_and_force_limit(self):
        model, data = model_data()
        np.testing.assert_allclose(data.body("block").xpos, [-.08, 0, .015])
        np.testing.assert_allclose(data.body("block").xquat, [1, 0, 0, 0])
        self.assertAlmostEqual(model.body("block").mass[0], .065)
        for name in ("left", "right"):
            np.testing.assert_allclose(model.actuator(name).forcerange, [-6, 6])
            np.testing.assert_allclose(model.actuator(name).ctrlrange, [0, .021])
        self.assertEqual(model.nv, model.nu + 6)
        mj.mj_step(model, data, nstep=100)
        self.assertAlmostEqual(data.body("block").xpos[2], .015, delta=.0002)
        np.testing.assert_allclose(data.site("tcp").xpos, [0, 0, .14], atol=1e-6)
