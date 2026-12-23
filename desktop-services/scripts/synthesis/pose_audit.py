"""Independent forward kinematics for a synthesized chain, checked frame by frame.

The planner decides where the tool should go and body_chain replays it. This module
rebuilds every sampled pose from the measured joint readings alone, so a wrong
setpoint, a mislabelled axis or an edited frame cannot pass as a measured pose.
Only the standard library is used: no planner point, no simulator state and no
physical conclusion.
"""
from math import atan2, cos, degrees, hypot, isfinite, pi, remainder, sin

# One MuJoCo evaluation owns both readings, so a clean frame differs only by float
# ordering. These thresholds sit far below the 0.1 mm observation quantum and far
# above the 1e-13 mm residue a true pose leaves.
TOLERANCE_MM = 0.001
TOLERANCE_DEG = 0.01
DECIMALS = 6
# A lateral mount offset below this size cannot reveal the wrist heading in position.
WRIST_MIN_OFFSET_MM = 0.5
SAMPLE_MS = 10


def _number(value):
    return type(value) in (int, float) and isfinite(value)


def _tuple(values, length, reason):
    if (not isinstance(values, list) or len(values) != length
            or not all(map(_number, values))):
        raise ValueError(reason)
    return [float(value) for value in values]


def _assembly(assembly):
    """Only the fields that move a pose. Clamp force, friction and opening never do."""
    if not isinstance(assembly, dict):
        raise ValueError("invalid_assembly")
    base = _tuple(assembly.get("base_mm"), 2, "invalid_base_mm")
    stroke = assembly.get("stroke_mm")
    if not _number(stroke) or stroke < 0:
        raise ValueError("invalid_stroke_mm")
    links = assembly.get("links_mm")
    if not isinstance(links, list) or not all(_number(length) and length > 0 for length in links):
        raise ValueError("invalid_links_mm")
    return base, [float(length) for length in links], float(stroke)


def axis_names(assembly):
    """Actuator order of the synthesized MJCF: turns, reach, wrist, lift, fingers."""
    _, links, stroke = _assembly(assembly)
    turns = [f"turn_{index}" for index in range(len(links))]
    return (turns + (["reach"] if stroke else []) + (["wrist"] if links else [])
            + ["z", "left", "right"])


def expected_pose(assembly, joints, offset_mm):
    """Serial FK for one sample. Lengths are mm; turns and wrist are radians.

    body_make mounts the tool inside the lift carriage, and that carriage inherits
    the wrist heading. The mount offset therefore turns with the wrist, while its
    Z component stays world-vertical.
    """
    base, links, stroke = _assembly(assembly)
    names = axis_names(assembly)
    if not isinstance(joints, dict) or set(joints) != set(names):
        raise ValueError("invalid_joints")
    if not all(map(_number, joints.values())):
        raise ValueError("invalid_joints")
    offset = _tuple(offset_mm, 3, "invalid_offset_mm")

    x, y, phi = base[0], base[1], 0.
    for index, length in enumerate(links):
        phi += joints[f"turn_{index}"]
        x += length * cos(phi)
        y += length * sin(phi)
    if stroke:
        # The reach slider extends the last link along its own local +X.
        x += joints["reach"] * 1000 * cos(phi)
        y += joints["reach"] * 1000 * sin(phi)
    z = joints["z"] * 1000
    if links:
        phi += joints["wrist"]
    tcp = [x + cos(phi)*offset[0] - sin(phi)*offset[1],
           y + sin(phi)*offset[0] + cos(phi)*offset[1],
           z + offset[2]]
    # The lift encoder reads the carriage, which excludes the mounting offset.
    return dict(encoder_mm=[x, y, z], tcp_mm=tcp, wrist_rad=phi)


def _unusable(reason):
    """A trace that cannot be recomputed stays explicitly unavailable."""
    return dict(usable=False, reason=reason, encoder_max_mm=None, tcp_max_mm=None,
                worst_ms=None, samples=0, worst_field=None, encoder_worst_ms=None,
                tcp_worst_ms=None, wrist_max_deg=None, wrist_worst_ms=None,
                axis_order=None, first_ms=None, last_ms=None,
                tolerance_mm=TOLERANCE_MM, tolerance_deg=TOLERANCE_DEG,
                within_tolerance=None)


def _reading(position, values, names):
    return {name: float(values[position[name]]) for name in names}


def _scan(assembly, names, position, offset, frames):
    encoder_max = tcp_max = wrist_max = -1.
    encoder_at = tcp_at = wrist_at = None
    previous = None
    for frame in frames:
        if not isinstance(frame, dict) or frame.get("valid") is not True:
            raise ValueError("invalid_frame")
        time = frame.get("t_ms")
        if (type(time) is not int or time < 0
                or (previous is not None and time - previous != SAMPLE_MS)):
            raise ValueError("invalid_sample_time")
        previous = time
        readings = frame.get("joints_si")
        if (not isinstance(readings, list) or len(readings) != len(names)
                or not all(map(_number, readings))):
            raise ValueError("missing_joints")
        pose = expected_pose(assembly, _reading(position, readings, names), offset)
        encoder = _tuple(frame.get("encoder_mm"), 3, "missing_encoder")
        tcp = _tuple(frame.get("tcp_mm"), 3, "missing_tcp")

        error = max(abs(a-b) for a, b in zip(pose["encoder_mm"], encoder))
        if error > encoder_max:
            encoder_max, encoder_at = error, time
        error = max(abs(a-b) for a, b in zip(pose["tcp_mm"], tcp))
        if error > tcp_max:
            tcp_max, tcp_at = error, time
        if hypot(offset[0], offset[1]) >= WRIST_MIN_OFFSET_MM:
            heading = (atan2(tcp[1]-encoder[1], tcp[0]-encoder[0])
                       - atan2(offset[1], offset[0]))
            error = abs(degrees(remainder(heading - pose["wrist_rad"], 2*pi)))
            if error > wrist_max:
                wrist_max, wrist_at = error, time

    within = (encoder_max <= TOLERANCE_MM and tcp_max <= TOLERANCE_MM
              and (wrist_at is None or wrist_max <= TOLERANCE_DEG))
    worst = "tcp" if tcp_max > encoder_max else "encoder"
    encoder_max, tcp_max = round(encoder_max, DECIMALS), round(tcp_max, DECIMALS)
    wrist = None if wrist_at is None else round(wrist_max, DECIMALS)
    # A zero at the reported precision names no frame: the residue is float ordering,
    # not a defect. Only a deviation we can print gets a time.
    if max(encoder_max, tcp_max) == 0:
        field = None
    else:
        field = worst
    return dict(usable=True, reason=None, encoder_max_mm=encoder_max, tcp_max_mm=tcp_max,
                worst_ms={"encoder": encoder_at, "tcp": tcp_at, None: None}[field],
                samples=len(frames), worst_field=field,
                encoder_worst_ms=encoder_at if encoder_max else None,
                tcp_worst_ms=tcp_at if tcp_max else None,
                wrist_max_deg=wrist, wrist_worst_ms=wrist_at if wrist else None,
                axis_order=None, first_ms=frames[0]["t_ms"], last_ms=frames[-1]["t_ms"],
                tolerance_mm=TOLERANCE_MM, tolerance_deg=TOLERANCE_DEG,
                within_tolerance=within)


def audit_pose(assembly, trace, offset_mm):
    """Recompute every sampled pose from measured joints; report the worst deviation.

    Deviations are the per-frame maximum over the three axes, in millimetres. The
    wrist heading is compared only where a lateral mount offset makes it visible.
    Frames must be a contiguous 10 ms window; frame-count completeness belongs to
    the caller. Empty frames, a broken grid, missing joint readings and an axis list
    that does not name exactly this assembly are unusable, never a match. An invalid
    assembly or offset raises ValueError: that is a caller defect, not a trace fact.
    """
    names = axis_names(assembly)
    offset = _tuple(offset_mm, 3, "invalid_offset_mm")

    if not isinstance(trace, dict):
        return _unusable("invalid_trace")
    axes = trace.get("axes")
    if (not isinstance(axes, list) or len(axes) != len(names)
            or not all(isinstance(name, str) for name in axes)
            or sorted(axes) != sorted(names)):
        return _unusable("axis_mismatch")
    frames = trace.get("frames")
    if not isinstance(frames, list) or not frames:
        return _unusable("missing_frames")

    # Joints are read by their declared name, not by list position. A trace that
    # swaps both the labels and the values still describes the same physical pose.
    position = {name: axes.index(name) for name in names}
    try:
        result = _scan(assembly, names, position, offset, frames)
    except ValueError as error:
        result = _unusable(str(error))
    # The axis list itself was verified before the scan, so it always has an answer.
    result["axis_order"] = axes == names
    return result
