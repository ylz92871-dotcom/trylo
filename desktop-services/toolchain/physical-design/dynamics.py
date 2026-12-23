"""Sample the inverse dynamics of the passive two-link MJCF geometry."""

from math import cos, isfinite, radians, sin


from body_spec import GRAVITY, ROD_KG_M, ELBOW_KG, SHOULDER_RANGE, ELBOW_RANGE

_INTERVALS = 200


def _number(value, name):
    if type(value) not in (float, int):
        raise ValueError(f"{name} must be a number")
    try:
        value = float(value)
    except OverflowError as exc:
        raise ValueError(f"{name} outside numeric range") from exc
    if not isfinite(value):
        raise ValueError(f"{name} must be a finite number")
    return value


def _pose(pair):
    if not isinstance(pair, (tuple, list)) or len(pair) != 2:
        raise ValueError("Each pose requires shoulder and relative elbow angles in degrees")
    q1 = _number(pair[0], "shoulder")
    q2 = _number(pair[1], "elbow")
    if not (SHOULDER_RANGE[0] <= q1 <= SHOULDER_RANGE[1] and ELBOW_RANGE[0] <= q2 <= ELBOW_RANGE[1]):
        raise ValueError(f"Pose exceeds joint ranges {SHOULDER_RANGE} and {ELBOW_RANGE}")
    return radians(q1), radians(q2)


def _inverse_dynamics(upper, forearm, payload):
    # First and second moments about each proximal joint, in SI units.
    m1, m2 = upper * ROD_KG_M, forearm * ROD_KG_M
    distal = ELBOW_KG + m2 + payload
    r1 = upper * (m1 / 2 + distal)
    r2 = forearm * (m2 / 2 + payload)
    i1 = upper * upper * (m1 / 3 + distal)
    i2 = forearm * forearm * (m2 / 3 + payload)
    coupling = upper * r2
    if not isfinite(i1 + i2) or min(i1, i2) <= 0:
        raise ValueError("Mass moments outside numeric range")

    def torques(q1, q2, v1, v2, a1, a2):
        c, s = coupling * cos(q2), coupling * sin(q2)
        gravity2 = GRAVITY * r2 * cos(q1 + q2)
        gravity1 = gravity2 + GRAVITY * r1 * cos(q1)
        shoulder = ((i1 + i2 + 2*c) * a1 + (i2 + c) * a2
                    - s * v2 * (2*v1 + v2) + gravity1)
        elbow = (i2 + c) * a1 + i2 * a2 + s * v1 * v1 + gravity2
        return shoulder, elbow

    return torques


def trajectory_loads(upper_mm: float, forearm_mm: float, payload_g: float,
                     poses_deg: list, segment_s: float) -> dict:
    """Return sampled absolute torque peaks, ordered shoulder then elbow."""
    upper = _number(upper_mm, "upper_mm") / 1000
    forearm = _number(forearm_mm, "forearm_mm") / 1000
    payload = _number(payload_g, "payload_g") / 1000
    duration = _number(segment_s, "segment_s")
    if min(upper, forearm, duration) <= 0 or payload < 0:
        raise ValueError("Lengths and segment duration must be positive, payload nonnegative")
    if not isinstance(poses_deg, (tuple, list)) or len(poses_deg) < 2:
        raise ValueError("At least two poses are required")
    poses = [_pose(pair) for pair in poses_deg]
    if not isfinite(duration * (len(poses) - 1)) or not isfinite(6 / duration / duration):
        raise ValueError("Segment timing outside numeric range")

    loads = _inverse_dynamics(upper, forearm, payload)
    peaks, times = [0., 0.], [0., 0.]
    for segment, (start, end) in enumerate(zip(poses, poses[1:])):
        d1, d2 = end[0] - start[0], end[1] - start[1]
        # Quintic joint interpolation, zero velocity and acceleration at each pose.
        for i in range(0 if segment == 0 else 1, _INTERVALS + 1):
            u = i / _INTERVALS
            position = u**3 * (10 + u * (-15 + 6*u))
            speed = 30 * u**2 * (1-u)**2 / duration
            accel = 60 * u * (1-u) * (1-2*u) / duration / duration
            torques = loads(start[0] + position*d1, start[1] + position*d2,
                            speed*d1, speed*d2, accel*d1, accel*d2)
            for axis, torque in enumerate(torques):
                if not isfinite(torque):
                    raise ValueError("Torque outside numeric range")
                if abs(torque) > peaks[axis]:
                    peaks[axis] = abs(torque)
                    times[axis] = (segment + u) * duration

    return {
        "peak_nm": peaks, "peak_time_s": times, "order": ["shoulder", "elbow"],
        "segment_s": duration, "sample_step_s": duration / _INTERVALS,
        "sample_count": (len(poses) - 1) * _INTERVALS + 1,
        "assumptions": {
            "plane": "XZ, zero along +X, rotation about -Y, relative elbow",
            "link_lengths_m": [upper, forearm], "link_density_kg_m": ROD_KG_M,
            "elbow_kg": ELBOW_KG, "tip_payload_kg": payload, "gravity_m_s2": GRAVITY,
            "trajectory": "Rest-to-rest quintic per joint and segment, sampled absolute peaks",
        },
        "limitations": "Ideal rigid links. No friction, collision, motor selection or safety assessment.",
    }
