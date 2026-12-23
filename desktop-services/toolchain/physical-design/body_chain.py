"""Compile and run a generated chain. Joint commands use radians and metres."""
from math import isfinite
from xml.etree import ElementTree as ET

import mujoco as mj
import numpy as np

from body_execute import _compile, _Observer
from body_make import _box, _metres, _slider, _vec, make_scene, mount_tool, tool_axes, SLIDE
from body_model import SAMPLE_MS, calibrate
from body_observation import observe


def _yaw(parent, actuators, name, x, wrist=False):
    child = ET.SubElement(parent, "body", name=name, pos=_metres(x, 0, 0), gravcomp="1")
    ET.SubElement(child, "joint", name=name, type="hinge", axis="0 0 1",
                  damping=".05", armature=".001")
    # Continuous rotary shafts. A finite torque servo drives every pivot.
    limit = 4 if wrist else 18
    ET.SubElement(actuators, "position", name=name, joint=name,
                  kp="100" if wrist else "320", kv=".9" if wrist else "7",
                  forcelimited="true", forcerange=_vec(-limit, limit))
    return child


def assemble(task, body, world):
    """Overhead XY links on staggered planes, optional terminal slide, level tool."""
    links, stroke = body["links_mm"], body["stroke_mm"]
    extent = max(map(abs, body["base_mm"])) + sum(links) + stroke
    root, scene, actuators = make_scene(task, extent, "synthesized_transfer")
    parent = ET.SubElement(scene, "body", name="base", pos=_metres(*body["base_mm"], 0))
    x = 0.
    for i, length in enumerate(links):
        parent = _yaw(parent, actuators, f"turn_{i}", x)
        z = 350 + (len(links)-i)*20
        _box(parent, f"bar_{i}", (length/2, 0, z), (length, 16, 12),
             ".32 .42 .48 1", mass=str(.0008*length))
        x = length

    if stroke:
        _box(parent, "track", (x+stroke/2, 0, 350), (stroke, 18, 12), ".3 .4 .5 1",
             mass=str(.001*stroke))
        parent = _slider(parent, actuators, "reach", ((1, 0, 0), (0, stroke), SLIDE), (x, 0, 0))
        _box(parent, "runner", (0, 0, 332), (22, 24, 12), ".4 .5 .6 1", mass=".12")
        x = 0.
    if links:
        parent = _yaw(parent, actuators, "wrist", x, wrist=True)
        _box(parent, "wrist_plate", (0, 0, 318), (26, 26, 10), ".3 .35 .4 1", mass=".06")

    half = body["opening_mm"]/2
    axes = tool_axes(half, body["grip_force_n"])
    mount_tool(parent, actuators, body, axes, world["offset_mm"],
               body["pad_friction"]*world["friction_scale"])
    home = [0.]*(len(actuators)-3) + [.14, half/1000, half/1000]
    ET.SubElement(ET.SubElement(root, "keyframe"), "key", name="start", ctrl=_vec(*home))
    return ET.tostring(root, encoding="unicode")


def execute(xml, plan, *, capture=False):
    """Replay a trusted internal model. No external XML enters the tool protocol."""
    model = _compile(xml)
    data = mj.MjData(model)
    mj.mj_resetDataKeyframe(model, data, model.key("start").id)
    observer = _Observer(model, data, [model.joint(name).qposadr[0] for name in ("left", "right")])
    # Joint encoders, recorded in actuator order. Never display desired angles
    # as measured poses when a torque-limited joint lags behind its command.
    addresses = model.jnt_qposadr[model.actuator_trnid[:, 0]]

    def sample(time_ms, phase):
        frame = observer.sample(time_ms, phase)
        if capture:
            frame.update(joints_si=data.qpos[addresses].tolist(),
                         command_si=data.ctrl.tolist(), effort_si=data.actuator_force.tolist())
        return frame

    frames = [sample(0, "initial")]
    previous = data.ctrl.copy()
    low, high = model.actuator_ctrlrange.T
    t = 0
    for row in plan:
        target = np.asarray(row["ctrl"], dtype=float)
        ms = row["duration_ms"]
        if target.shape != previous.shape or not np.isfinite(target).all():
            raise ValueError("invalid_joint_targets")
        if np.any((model.actuator_ctrllimited != 0) & ((target < low-1e-12) | (target > high+1e-12))):
            raise ValueError("setpoint_out_of_range")
        if type(ms) is not int or ms <= 0 or ms % SAMPLE_MS:
            raise ValueError("invalid_duration")
        delta = target-previous
        for step in range(1, ms+1):
            u = step/ms
            data.ctrl[:] = previous + (u**3 * (10 + u*(-15 + 6*u))) * delta
            mj.mj_step(model, data)
            t += 1
            if t % SAMPLE_MS == 0:
                if not isfinite(data.time) or abs(data.time-t/1000) > 1e-7 or np.any(data.warning.number):
                    raise ValueError("invalid_physics_feedback")
                frames.append(sample(t, row["phase"]))
        previous = target
    return frames


def probe(task, parts, world):
    """Measure tool translation on an unloaded Z fixture before making any cuts."""
    fixture = dict(parts, links_mm=[], stroke_mm=0, grip_force_n=parts["grip_forces_n"][0])
    half = parts["opening_mm"]/2000
    steps = [dict(ctrl=[z, half, half], phase="probe", duration_ms=450) for z in (.128, .14)]
    rows = execute(assemble(task, fixture, world), steps)
    probes = []
    for row in rows[::450//SAMPLE_MS]:
        obs = observe(row, world["blind"])
        if not obs["valid"]:
            raise ValueError("missing_observation")
        probes.append(dict(command_mm=[round(x, 1) for x in row["encoder_mm"]],
                           observed_mm=obs["tcp_mm"]))
    estimate = calibrate(probes)
    estimate["offset_mm"] = [round(x, 6) for x in estimate["offset_mm"]]
    return estimate, probes
