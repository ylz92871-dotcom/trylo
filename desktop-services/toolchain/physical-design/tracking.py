"""Offline analysis of normalized ROS 2 JointTrajectoryControllerState samples."""

from math import isfinite


def _finite(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return False
    try:
        return isfinite(value)
    except OverflowError:
        return False


def _position_error(sample, joint):
    names = sample.get("joint_names")
    if not isinstance(names, list) or not all(isinstance(s, str) and s.strip() for s in names):
        raise ValueError("invalid_joint_names")
    if len(names) != len(set(names)):
        raise ValueError("duplicate_joint")
    if joint not in names:
        raise ValueError("missing_joint")

    for field in ("reference", "feedback"):
        values = sample.get(field)
        if not isinstance(values, list) or len(values) != len(names) or not all(map(_finite, values)):
            raise ValueError(f"invalid_{field}")

    index = names.index(joint)
    error = abs(sample["reference"][index] - sample["feedback"][index])
    if not _finite(error):
        raise ValueError("error_out_of_range")
    return error


def audit_tracking(samples: list, joint: str, tolerance_rad: float, max_gap_ms: float) -> dict:
    """Compare unwrapped reference.positions and feedback.positions in radians.

    Use header timestamps in milliseconds, in recorded order. Each interval spans
    only observed samples. An incomplete trace still yields its observed peak.
    """
    if not isinstance(samples, list):
        raise ValueError("samples must be a list")
    if not isinstance(joint, str) or not joint.strip():
        raise ValueError("joint must be a nonblank string")
    if not _finite(tolerance_rad) or tolerance_rad < 0:
        raise ValueError("tolerance_rad must be finite and nonnegative")
    if not _finite(max_gap_ms) or max_gap_ms <= 0:
        raise ValueError("max_gap_ms must be finite and positive")

    intervals, gaps, issues = [], [], []
    previous_ms = None
    exceeding = False
    peak = None
    valid_samples = 0
    for index, sample in enumerate(samples):
        t = sample.get("t_ms") if isinstance(sample, dict) else None
        if not _finite(t):
            issues.append({"row": index, "code": "invalid_time"})
            exceeding = False
            continue
        if previous_ms is not None and t <= previous_ms:
            issues.append({"row": index, "code": "nonincreasing_time"})
            exceeding = False
            continue

        if previous_ms is not None and t - previous_ms > max_gap_ms:
            gaps.append({"start_ms": previous_ms, "end_ms": t})
            exceeding = False
        previous_ms = t

        try:
            error = _position_error(sample, joint)
        except ValueError as exc:
            issues.append({"row": index, "t_ms": t, "code": str(exc)})
            exceeding = False
            continue

        valid_samples += 1
        peak = error if peak is None else max(peak, error)
        if error <= tolerance_rad:
            exceeding = False
        elif exceeding:
            intervals[-1]["end_ms"] = t
        else:
            intervals.append({"start_ms": t, "end_ms": t})
            exceeding = True

    return {
        "peak_error_rad": peak,
        "intervals": intervals,
        "gaps": gaps,
        "issues": issues,
        "valid_samples": valid_samples,
        "insufficient_evidence": valid_samples < 2 or bool(gaps or issues),
    }
