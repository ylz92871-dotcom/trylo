"""Serial planar kinematics and exposure-time lookup on unwrapped encoder logs."""
from bisect import bisect_left
from itertools import accumulate
import math


def finite(value):
    return type(value) in (int, float) and math.isfinite(value)


def vector(values, length):
    return isinstance(values, list) and len(values) == length and all(map(finite, values))


def forward(lengths_mm, relative_rad):
    angles = list(accumulate(relative_rad))
    return [math.fsum(link * fn(angle) for link, angle in zip(lengths_mm, angles, strict=True))
            for fn in (math.cos, math.sin)]


def ordered(row, field, joints):
    names = row.get("joint_names")
    if not isinstance(names, list) or not all(isinstance(n, str) and n.strip() for n in names):
        return None
    if len(set(names)) != len(names) or not set(joints).issubset(names):
        return None
    values = row.get(field)
    if not vector(values, len(names)):
        return None
    return [values[names.index(name)] for name in joints]


class Timeline:
    def __init__(self, rows, joints, max_gap_ms):
        if not isinstance(rows, list) or not finite(max_gap_ms) or max_gap_ms <= 0:
            raise ValueError("Expected encoder rows and positive max_gap_ms")
        self.times = []
        self.samples = []
        self.max_gap_ms = max_gap_ms
        self.issues = []
        for index, row in enumerate(rows):
            t = row.get("t_ms") if isinstance(row, dict) else None
            if not finite(t) or self.times and t <= self.times[-1]:
                raise ValueError(f"Invalid or nonincreasing encoder time at row {index}")
            if self.times and t - self.times[-1] > max_gap_ms:
                self.issues.append(dict(code="encoder_gap", start_ms=self.times[-1], end_ms=t))
            self.times.append(t)
            feedback = ordered(row, "feedback", joints)
            if feedback is None:
                self.issues.append(dict(code="invalid_feedback", row=index, t_ms=t))
            reference = ordered(row, "reference", joints)
            if "reference" in row and reference is None:
                self.issues.append(dict(code="invalid_reference", row=index, t_ms=t))
            self.samples.append(dict(feedback_rad=feedback, reference_rad=reference))

    def at(self, t):
        right = bisect_left(self.times, t)
        if right == len(self.times) or t < self.times[0]:
            return dict(issue="outside_encoder_log")
        left = right if self.times[right] == t else right - 1
        a, b = self.times[left], self.times[right]
        if b - a > self.max_gap_ms:
            return dict(issue="encoder_gap", bracket_ms=[a, b])
        alpha = (t - a) / (b - a) if a != b else 0
        result = dict(bracket_ms=[a, b], fraction=alpha)
        for key in ("feedback_rad", "reference_rad"):
            lo, hi = self.samples[left][key], self.samples[right][key]
            if lo is None or hi is None:
                result[key] = None
                if key == "feedback_rad":
                    result["issue"] = "invalid_feedback"
            else:
                result[key] = [(1 - alpha) * x + alpha * y for x, y in zip(lo, hi)]
        return result
