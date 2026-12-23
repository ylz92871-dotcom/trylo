"""Planar XZ reach and gravity screen. Inputs are task points, not commands."""
import math

from body_spec import GRAVITY, ROD_KG_M, ELBOW_KG, SHOULDER_RANGE, ELBOW_RANGE


def finite(value):
    return type(value) in (int, float) and math.isfinite(value)


def _pose(a, b, x, z):
    radius = math.hypot(x, z)
    if radius > a + b:
        return None, {'reason': 'beyond_reach', 'shortfall_mm': radius - a - b}
    if radius < abs(a - b):
        return None, {'reason': 'inside_dead_zone', 'shortfall_mm': abs(a - b) - radius}

    c = (radius**2 - a**2 - b**2) / (2 * a * b)
    elbow = math.acos(max(-1., min(c, 1.)))
    shoulder = math.atan2(z, x) - math.atan2(b * math.sin(elbow), a + b * math.cos(elbow))
    q1 = math.remainder(math.degrees(shoulder), 360.)
    q2 = math.degrees(elbow)
    if not (SHOULDER_RANGE[0] <= q1 <= SHOULDER_RANGE[1] and ELBOW_RANGE[0] <= q2 <= ELBOW_RANGE[1]):
        return None, {'reason': 'joint_limit', 'required_deg': [q1, q2]}
    return [q1, q2], None


def _gravity(a, b, payload, pose):
    # SI units. Each mass contributes its weight times its horizontal lever arm.
    x1 = a * math.cos(math.radians(pose[0]))
    x2 = b * math.cos(math.radians(sum(pose)))
    distal = GRAVITY * x2 * (ROD_KG_M * b / 2 + payload)
    first = GRAVITY * x1 * (ROD_KG_M * (a / 2 + b) + ELBOW_KG + payload)
    return abs(first + distal), abs(distal)


def screen_arm(upper_mm, forearm_mm, payload_g, targets_mm):
    if not all(finite(v) for v in (upper_mm, forearm_mm, payload_g)):
        raise ValueError('Use finite numbers for dimensions and payload')
    if min(upper_mm, forearm_mm) <= 0 or payload_g < 0:
        raise ValueError('Lengths must be positive and payload non-negative')
    if not isinstance(targets_mm, list) or not targets_mm:
        raise ValueError('Provide at least one [x,z] target in mm')

    poses, rejected = [], []
    for index, point in enumerate(targets_mm):
        if not isinstance(point, list) or len(point) != 2 or not all(map(finite, point)):
            raise ValueError(f'Invalid XZ target at index {index}')
        pose, failure = _pose(upper_mm, forearm_mm, *point)
        if failure:
            rejected.append({'index': index, 'point_mm': point, **failure})
        else:
            poses.append(pose)

    peaks = None
    if not rejected:
        loads = [_gravity(upper_mm/1000, forearm_mm/1000, payload_g/1000, p) for p in poses]
        peaks = [max(column) for column in zip(*loads)]
    return {
        'reached': len(poses), 'targets': len(targets_mm), 'rejected': rejected,
        'poses_deg': None if rejected else poses, 'static_peak_nm': peaks,
        'moving_mass_g': ROD_KG_M * (upper_mm + forearm_mm) + ELBOW_KG * 1000 + payload_g,
        'scope': 'Planar point reach and static gravity only, no path or collision test.'
    }
