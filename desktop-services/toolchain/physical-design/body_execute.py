"""Run a trusted, in-memory body_make assembly. All observations share one MjData."""
from copy import deepcopy
from math import isfinite
from threading import Lock
from xml.etree import ElementTree

import mujoco as mj
import numpy as np


def _compile(xml):
    try:
        tree = ElementTree.fromstring(xml)
    except (ElementTree.ParseError, TypeError) as exc:
        raise ValueError("invalid_body_xml") from exc
    if any("file" in node.attrib or node.tag in ("include", "plugin") for node in tree.iter()):
        raise ValueError("external_asset")
    model = mj.MjModel.from_xml_string(xml)
    if model.opt.timestep != .001:
        raise ValueError("expected_1ms_timestep")
    return model


def _axes(model):
    names = ["x", "y", "z", "left", "right"]
    if mj.mj_name2id(model, mj.mjtObj.mjOBJ_JOINT, "y") < 0:
        names.remove("y")
    try:
        joints = [model.joint(name).id for name in names]
        drives = [model.actuator(name).id for name in names]
    except KeyError as exc:
        raise ValueError("missing_axis") from exc
    for joint, drive in zip(joints, drives):
        if (model.jnt_type[joint] != mj.mjtJoint.mjJNT_SLIDE
                or model.actuator_trntype[drive] != mj.mjtTrn.mjTRN_JOINT
                or model.actuator_trnid[drive, 0] != joint
                or not model.actuator_forcelimited[drive]
                or not model.actuator_ctrllimited[drive]):
            raise ValueError("invalid_axis_binding")
    return names, np.array(drives), model.jnt_qposadr[joints]


def _segments(plan, names, initial, bounds, rail_y):
    if not isinstance(plan, list) or not plan:
        raise ValueError("empty_plan")
    previous = initial
    segments = []
    for row in plan:
        if not isinstance(row, dict) or not isinstance(row.get("phase"), str) or not row["phase"]:
            raise ValueError("invalid_phase")
        duration = row.get("duration_ms")
        if type(duration) is not int or duration <= 0 or duration % 10:
            raise ValueError("invalid_duration")
        point, gap = row.get("tcp_mm"), row.get("gap_mm")
        if (not isinstance(point, list) or len(point) != 3
                or not all(type(v) in (int, float) and isfinite(v) for v in (*point, gap))):
            raise ValueError("invalid_setpoint")
        if "y" not in names and abs(point[1] - rail_y) > 1e-7:
            raise ValueError("fixed_rail_y")
        xyz = point if "y" in names else [point[0], point[2]]
        target = np.array([*xyz, gap / 2, gap / 2]) / 1000
        if np.any(target < bounds[:, 0] - 1e-12) or np.any(target > bounds[:, 1] + 1e-12):
            raise ValueError("setpoint_out_of_range")
        segments.append((row["phase"], duration, previous, target - previous))
        previous = target
    return segments


class _Observer:
    def __init__(self, model, data, qadr):
        self.model, self.data, self.qadr = model, data, qadr
        try:
            self.block = model.body("block").id
            self.carriage = model.body("carriage").id
            self.tcp = model.site("tcp").id
            self.fingers = {model.geom(name).id: side for side, name in enumerate(("finger_l", "finger_r"))}
        except KeyError as exc:
            raise ValueError("missing_observation_binding") from exc
        if (model.body_jntnum[self.block] != 1
                or model.jnt_type[model.body_jntadr[self.block]] != mj.mjtJoint.mjJNT_FREE):
            raise ValueError("expected_free_block")
        boxes = [i for i in range(model.ngeom) if model.geom_bodyid[i] == self.block
                 and model.geom_type[i] == mj.mjtGeom.mjGEOM_BOX]
        if len(boxes) != 1:
            raise ValueError("expected_block_box")
        self.box = boxes[0]

    def contact(self):
        touch, normal = False, [0., 0.]
        wrench = np.empty(6)
        for index, contact in enumerate(self.data.contact):
            a, b = contact.geom
            if ((a == self.box and b in self.fingers) or (b == self.box and a in self.fingers)):
                touch = True
                mj.mj_contactForce(self.model, self.data, index, wrench)
                side = self.fingers[b if a == self.box else a]
                normal[side] += float(wrench[0])
        return touch, normal

    def sample(self, time_ms, phase):
        d = self.data
        # mj_step integrates qpos after computing Cartesian poses. Refresh at this exact instant.
        mj.mj_forward(self.model, d)
        extent = np.abs(d.geom_xmat[self.box].reshape(3, 3)) @ self.model.geom_size[self.box]
        touch, loads = self.contact()
        # body_make's two slide origins are the inner pad faces. Commands
        # are symmetric, but inertia and contact act on each slide separately.
        jaws = d.qpos[self.qadr[-2:]]
        if (not all(map(isfinite, loads)) or not np.isfinite(extent).all()
                or not np.isfinite(d.xpos[self.carriage]).all()
                or not np.isfinite(d.site_xpos[self.tcp]).all()
                or not np.isfinite(d.geom_xpos[self.box]).all()
                or not np.isfinite(d.xquat[self.block]).all()
                or np.any(d.warning.number)):
            raise ValueError("invalid_observation")
        return dict(t_ms=time_ms, phase=phase, valid=True,
                    encoder_mm=(d.xpos[self.carriage] * 1000).tolist(),
                    tcp_mm=(d.site_xpos[self.tcp] * 1000).tolist(),
                    block_mm=(d.geom_xpos[self.box] * 1000).tolist(),
                    half_extent_mm=(extent * 1000).tolist(),
                    quat_wxyz=d.xquat[self.block].tolist(),
                    gap_mm=float(jaws.sum() * 1000),
                    finger_offsets_mm=[float(-jaws[0] * 1000), float(jaws[1] * 1000)],
                    touch=touch, contact_n=sum(loads), finger_n=loads)


class _Motion:
    """Measured actuator forces before each integration, independent of contact normal forces."""

    def __init__(self, model, names, drives):
        self.names = names
        self.drives = drives
        self.low, self.high = model.actuator_forcerange[drives].T
        self.peak = np.zeros(len(names))
        self.at_limit = np.zeros(len(names), dtype=np.int64)

    def record(self, data):
        forces = data.actuator_force[self.drives]
        if not np.isfinite(forces).all():
            raise ValueError("invalid_actuator_force")
        self.peak = np.maximum(self.peak, np.abs(forces))
        self.at_limit += (forces <= self.low) | (forces >= self.high)
        return forces

    def summary(self):
        def axes(values):
            return dict(zip(self.names, values.tolist()))

        return dict(peak_force_n=axes(self.peak), at_limit_ms=axes(self.at_limit),
                    force_limit_n=axes(np.maximum(-self.low, self.high)))


class _Drive:
    """Hypothetical direct linear drives. Accounting never feeds back into dynamics."""

    def __init__(self, names, step_s):
        self.names = names
        self.step_s = step_s
        self.ticks = 0
        # Assumed N/A and ohms per winding, independent of the assembly's force limits.
        jaw = np.array([name in ("left", "right") for name in names])
        self.constant = np.where(jaw, 6., 12.)
        self.resistance = np.where(jaw, 2., 1.2)
        self.last = np.zeros(len(names))
        self.peak = np.zeros(len(names))
        self.square_sum = np.zeros(len(names))
        self.work = np.zeros(len(names))

    def record(self, forces, velocity):
        # Consume the matched actuator-space values from mj_step, before sampling calls mj_forward.
        if not np.isfinite(velocity).all():
            raise ValueError("invalid_actuator_velocity")
        self.last = forces / self.constant
        self.peak = np.maximum(self.peak, np.abs(self.last))
        self.square_sum += self.last ** 2
        self.work += np.maximum(forces * velocity, 0.) * self.step_s
        self.ticks += 1

    def summary(self):
        loss = self.square_sum * self.resistance * self.step_s
        rms = np.sqrt(self.square_sum / self.ticks) if self.ticks else None
        axes = {}
        for i, name in enumerate(self.names):
            axes[name] = dict(force_constant_n_per_a=float(self.constant[i]),
                              resistance_ohm=float(self.resistance[i]),
                              last_current_a=float(self.last[i]) if self.ticks else None,
                              peak_current_a=float(self.peak[i]),
                              rms_current_a=float(rms[i]) if self.ticks else None,
                              copper_loss_j=float(loss[i]), positive_work_j=float(self.work[i]))
        return dict(axes=axes, duration_ms=self.ticks, step_ms=self.step_s * 1000,
                    copper_loss_j=float(loss.sum()), positive_work_j=float(self.work.sum()),
                    assumptions=[
                        "Hypothetical direct linear drives, constant force coefficients and winding resistance.",
                        "I=F/K, copper loss integrates I^2 R including holds. Work integrates max(F v, 0) per axis.",
                        "Actuator effort only. Excludes virtual gravity compensation, electronics and regeneration.",
                        "No supply power, temperature or hardware rating inferred.",
                    ])


class Simulation:
    """Single owner. Each step accepts the next absolute millisecond only."""

    def __init__(self, xml, plan):
        self._lock = Lock()
        m = self._model = _compile(xml)
        d = self._data = mj.MjData(m)
        names, self._drives, qadr = _axes(m)
        self._observer = _Observer(m, d, qadr)
        bounds = m.actuator_ctrlrange[self._drives]
        initial = np.zeros(len(names))
        initial[names.index("z")] = .14
        initial[-2:] = bounds[-2:, 1]
        if np.any(initial < bounds[:, 0]) or np.any(initial > bounds[:, 1]):
            raise ValueError("initial_position_out_of_range")
        d.qpos[qadr] = initial
        d.ctrl[self._drives] = initial
        self._frame = self._observer.sample(0, "initial")
        self._plan = _segments(plan, names, initial, bounds, self._frame["encoder_mm"][1])
        self._frame["phase"] = self._plan[0][0]
        self.duration_ms = sum(row[1] for row in self._plan)
        self._time = self._start = self._index = 0
        self._last_attempt = None
        self._state = "running"
        self._motion = _Motion(m, names, self._drives)
        self._drive = _Drive(names, m.opt.timestep)

    def query(self):
        """Last validated tick, last attempted write and last full sample are separate facts."""
        with self._lock:
            return dict(state=self._state, t_ms=self._time, last_attempt_ms=self._last_attempt,
                        frame=deepcopy(self._frame),
                        motion_summary=self._motion.summary(), electrical=self._drive.summary())

    def cancel(self):
        with self._lock:
            if self._state == "running":
                self._state = "cancelled"
            return self._state

    def _advance(self, t_ms, target):
        d = self._data
        # Compare a single step, avoiding cumulative floating point drift on long dwells.
        expected = d.time + self._model.opt.timestep
        self._last_attempt = t_ms
        d.ctrl[self._drives] = target
        mj.mj_step(self._model, d)
        if (not isfinite(d.time) or d.time != expected or np.any(d.warning.number)
                or not np.isfinite(d.qpos).all() or not np.isfinite(d.qvel).all()
                or not np.isfinite(d.qacc).all()):
            raise ValueError("invalid_physics_feedback")
        forces = self._motion.record(d)
        self._drive.record(forces, d.actuator_velocity[self._drives])

    def step(self, t_ms):
        """Return a detached sample on the 10 ms grid, otherwise None."""
        with self._lock:
            if self._state != "running":
                raise ValueError("simulation_" + self._state)
            # Commit back to running only after the control step and feedback checks succeeded.
            self._state = "outcome_unknown"
            if type(t_ms) is not int or t_ms != self._time + 1:
                raise ValueError("unexpected_step")
            phase, duration, start, delta = self._plan[self._index]
            u = (t_ms - self._start) / duration
            blend = u**3 * (10 + u * (-15 + 6 * u))
            self._advance(t_ms, start + blend * delta)
            frame = None
            if t_ms % 10 == 0:
                self._frame = self._observer.sample(t_ms, phase)
                if t_ms == self.duration_ms:
                    self._frame["motion_summary"] = self._motion.summary()
                frame = deepcopy(self._frame)
            if t_ms == self._start + duration:
                self._start = t_ms
                self._index += 1
            self._time = t_ms
            self._state = "completed" if self._index == len(self._plan) else "running"
            return frame


def simulate(xml, plan):
    """Completion here describes integration only. body_model judges the observed task."""
    return simulate_with_drive(xml, plan)[0]


def simulate_with_drive(xml, plan):
    """Return the unchanged frame list and separate estimates from the very same run."""
    sim = Simulation(xml, plan)
    frames = [sim.query()["frame"]]
    for t in range(1, sim.duration_ms + 1):
        sample = sim.step(t)
        if sample is not None:
            frames.append(sample)
    return frames, sim.query()["electrical"]
