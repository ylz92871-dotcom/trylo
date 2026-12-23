"""Redesign a slipped chain without more material, drives or grip force."""
from math import hypot, sqrt

import numpy as np

from body_model import ERROR_MM, SAMPLE_MS
from body_topology import MIN_CUT_MM, commands, plan_inputs


def _peak_acceleration(body, plan):
    """Kinematic proxy in m/s². Only a new observed trial can validate a cut."""
    i = next(i for i, row in enumerate(plan) if row["phase"] == "transfer")
    start = np.asarray(plan[i-1]["ctrl"])
    delta = np.asarray(plan[i]["ctrl"])-start
    steps = plan[i]["duration_ms"]//SAMPLE_MS
    u = np.linspace(0., 1., steps+1)
    progress = u**3 * (10 + u*(-15 + 6*u))
    lengths = body["links_mm"]
    yaw = np.zeros_like(u)
    x = np.zeros_like(u)
    y = np.zeros_like(u)
    for j, length in enumerate(lengths):
        yaw += start[j]+progress*delta[j]
        if j == len(lengths)-1 and body["stroke_mm"]:
            length = length+1000*(start[j+1]+progress*delta[j+1])
        x += length*np.cos(yaw)
        y += length*np.sin(yaw)
    # Include the stationary samples on both sides of the loaded move.
    dx = np.diff(np.pad(x, 1, mode="edge"), n=2)
    dy = np.diff(np.pad(y, 1, mode="edge"), n=2)
    return float(np.hypot(dx, dy).max())*1000/SAMPLE_MS**2


def _minimum(score, lo, hi, resolution):
    """Bounded golden-section search. Retain endpoints across duration rounding."""
    ratio = (sqrt(5)-1)/2
    a, b = hi-ratio*(hi-lo), lo+ratio*(hi-lo)
    left, right = score(a), score(b)
    best = min((score(lo), lo), (score(hi), hi), (left, a), (right, b))
    while hi-lo > resolution:
        if left <= right:
            hi, b, right = b, a, left
            a = hi-ratio*(hi-lo)
            left = score(a)
        else:
            lo, a, left = a, b, right
            b = lo+ratio*(hi-lo)
            right = score(b)
        best = min(best, (left, a), (right, b))
    return best


def _lost_during_carry(metrics, plan):
    lost = metrics.get("unloaded_at_ms")
    if lost is None:
        # Contact can break and resume between lift and release without
        # either finger reaching zero while the object is above the floor.
        return "lifted_ms" in metrics
    elapsed = 0
    for row in plan:
        elapsed += row["duration_ms"]
        if elapsed >= lost:
            return row["phase"] in ("transfer", "lower")
    return False


def recut(task, parts, calibration, attempt, plan):
    """Explore linear tapers only after the measured load has slipped."""
    body = attempt["assembly"]
    links = body["links_mm"]
    if not _lost_during_carry(attempt["metrics"], plan):
        return None
    geometry = plan_inputs(task, parts, calibration)
    near = min(hypot(*p) for p in geometry[0])
    # The smallest reachable radius of a serial chain is max(0, 2*longest-sum).
    mean = (links[0]+links[-1])/2
    span = min(mean-MIN_CUT_MM, parts["max_link_mm"]-mean, (sum(links)+near)/2-mean)
    if span < ERROR_MM:
        return None

    def rebuild(taper):
        n = len(links)
        cuts = [mean+taper*(1-2*i/(n-1)) for i in range(n)]
        candidate = dict(body, links_mm=cuts)
        return candidate, commands(task, candidate, *geometry)

    if links[0] != links[-1]:
        # A slow, low-acceleration motion can still slip. Backtrack toward
        # the equal split, stopping below sensor resolution.
        taper = (links[0]-links[-1])/4
        return rebuild(taper) if abs(taper) >= ERROR_MM else None

    baseline = _peak_acceleration(body, plan)

    def score(taper):
        return _peak_acceleration(*rebuild(taper)) if taper else baseline

    precision = max(ERROR_MM, calibration["uncertainty_mm"])
    peak, taper = min(_minimum(score, -span, 0., precision),
                      _minimum(score, 0., span, precision))
    return rebuild(taper) if abs(taper) >= precision and peak < baseline else None
