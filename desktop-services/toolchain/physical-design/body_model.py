"""Translation calibration and independent sampled verification of a cube transfer."""

from math import isfinite, sqrt


SAMPLE_MS = 10
ERROR_MM = 0.15
EDGE_ERROR_MM = 2 * ERROR_MM  # Center plus projected half-extent.
SUPPORT_MM = 1.0  # Permitted departure from the compliant simulated floor.
PAD_PENETRATION_MM = 1.0  # Conservative soft-contact allowance per inner face.
STABLE_MM = 1.0  # Per-axis span over the entire requested interval.
FINGER_HALF_HEIGHT_MM = 10.0
FINGER_HALF_WIDTH_MM = 8.0
FINGER_THICKNESS_MM = 6.0
WALL_MM = 4.0


def _number(x):
    try:
        return type(x) in (int, float) and isfinite(x)
    except OverflowError:
        return False


def _point(p):
    return isinstance(p, list) and len(p) == 3 and all(map(_number, p))


def calibrate(probes):
    """Intersect per-axis translation intervals using carriage encoder coordinates."""
    if not isinstance(probes, list) or len(probes) < 2:
        raise ValueError("missing_probes")
    positions = set()
    deltas = []
    for probe in probes:
        if not isinstance(probe, dict):
            raise ValueError("invalid_probe")
        command = probe.get("command_mm")
        observed = probe.get("observed_mm")
        if not _point(command) or not _point(observed):
            raise ValueError("invalid_probe")
        positions.add(tuple(command))
        deltas.append([float(b)-float(a) for a, b in zip(command, observed)])
    if len(positions) < 2:
        raise ValueError("missing_probe_positions")

    offset, uncertainty = [], 0.
    for values in zip(*deltas):
        low = max(values) - ERROR_MM
        high = min(values) + ERROR_MM
        if not (isfinite(low) and isfinite(high)) or low > high + 1e-10:
            raise ValueError("inconsistent_probes")
        offset.append(low + (high-low)/2)
        uncertainty = max(uncertainty, (high-low)/2)
    return {"offset_mm": offset, "uncertainty_mm": uncertainty}


def _observed(row, expected):
    return (isinstance(row, dict) and row.get("valid") is True
            and _number(row.get("t_ms")) and row["t_ms"] == expected
            and _point(row.get("tcp_mm")) and _point(row.get("block_mm"))
            and _point(row.get("half_extent_mm"))
            and _number(row.get("gap_mm")) and row["gap_mm"] >= 0
            and type(row.get("touch")) is bool)


def _bottom(row):
    return row["block_mm"][2] - row["half_extent_mm"][2]


def _margin(row, center, half_width):
    return min(half_width - abs(row["block_mm"][j]-center[j]) - row["half_extent_mm"][j]
               for j in (0, 1))


def _contact_possible(row, separation):
    # The cube's AABB must overlap at least one finger. Contact itself is observed.
    dx, dy, dz = separation
    hx, hy, hz = row["half_extent_mm"]
    jaw_center = (row["gap_mm"] + FINGER_THICKNESS_MM)/2
    return (abs(dx-jaw_center) <= hx + FINGER_THICKNESS_MM/2 + 3.5*ERROR_MM
            and dy <= hy + FINGER_HALF_WIDTH_MM + 3*ERROR_MM
            and dz <= hz + FINGER_HALF_HEIGHT_MM + 3*ERROR_MM)


def _opposed_contact_possible(row, separation, half):
    # A rotated cube still contains its inscribed sphere. Use the furthest
    # possible pad offset in y,z to bound the chord it must accommodate.
    x, y, z = separation
    dy = max(0., y + 2*ERROR_MM - FINGER_HALF_WIDTH_MM)
    dz = max(0., z + 2*ERROR_MM - FINGER_HALF_HEIGHT_MM)
    radius = sqrt(max(0., half**2 - dy**2 - dz**2))
    # At the same half-gap the near face must clear the chord and the far
    # face must reach the envelope. Allow for errors in center, width and gap.
    dx = max(0., x - 2*ERROR_MM)
    hx = row["half_extent_mm"][0] + ERROR_MM
    clearance = max(0., radius - PAD_PENETRATION_MM)
    smallest = max(dx + clearance, (row["gap_mm"] - ERROR_MM)/2)
    largest = min(hx - dx, (row["gap_mm"] + ERROR_MM)/2)
    return smallest <= largest + 1e-10


def _rim_overlap(row, center, tray, margin):
    # Positive where the projected envelope meets the ring between the two squares.
    outer = min(tray + WALL_MM + row["half_extent_mm"][j]
                - abs(row["block_mm"][j]-center[j]) for j in (0, 1))
    return min(outer, -margin)


def _span(rows, key):
    return max(max(axis)-min(axis) for axis in zip(*(r[key] for r in rows)))


def _withdrawn(row):
    top = row["block_mm"][2] + row["half_extent_mm"][2]
    return (not row["touch"]
            and row["tcp_mm"][2] - FINGER_HALF_HEIGHT_MM > top + 3*ERROR_MM)


def _result(metrics, verdict, reason):
    return {"verdict": verdict, "reason": reason, "metrics": metrics}


def _geometry_issue(observations, heights, contacts, half, metrics):
    # Check the entire record, including approach and withdrawal. Account
    # for the uncertainty of each lower edge above the compliant table.
    block_floor = min(heights)
    finger_floor = min(row["tcp_mm"][2] for row in observations) - FINGER_HALF_HEIGHT_MM
    metrics.update(min_bottom_mm=block_floor, min_finger_bottom_mm=finger_floor)
    if block_floor < -SUPPORT_MM+EDGE_ERROR_MM or finger_floor < -SUPPORT_MM+ERROR_MM:
        metrics["evidence_issue"] = "floor_conflict"
        return _result(metrics, "unknown", "ambiguous")
    for i in contacts:
        row = observations[i]
        separation = [abs(t-b) for t, b in zip(row["tcp_mm"], row["block_mm"])]
        if not _contact_possible(row, separation):
            return _result(metrics, "unknown", "ambiguous")
        airborne = heights[i] > SUPPORT_MM+EDGE_ERROR_MM
        if airborne and not _opposed_contact_possible(row, separation, half):
            metrics.update(evidence_issue="opposed_contact_impossible", unsupported_at_ms=row["t_ms"])
            return _result(metrics, "unknown", "ambiguous")
    return None


def _crossing(task, observations, heights, margins, grasp, last, metrics):
    target = task["target_mm"]
    tray = task["tray_inner_mm"]/2
    rim = task["rim_mm"]
    crossing = []
    witnessed = False
    for i in range(grasp, last+1):
        overlap = _rim_overlap(observations[i], target, tray, margins[i])
        if overlap < -EDGE_ERROR_MM:
            continue
        clearance = heights[i] - rim
        crossing.append(clearance)
        if overlap > EDGE_ERROR_MM:
            witnessed = True
            if clearance < -EDGE_ERROR_MM:
                return _result(metrics, "fail", "outside")
    if not witnessed or min(crossing) <= EDGE_ERROR_MM:
        return _result(metrics, "unknown", "ambiguous")
    metrics["min_rim_clearance_mm"] = min(crossing)
    return None


def _settled(hold_ms, observations, heights, margins, release, metrics):
    # Measure the trailing interval, including both endpoints.
    if not _withdrawn(observations[-1]):
        return _result(metrics, "fail", "not_released")
    start = len(observations)-1
    while start > release and _withdrawn(observations[start-1]):
        start -= 1
    # Opening must have been visible by withdrawal. Later closing in free space is harmless.
    opening = max(row["gap_mm"] - 2*row["half_extent_mm"][0]
                  for row in observations[release:start+1])
    if opening < -3*ERROR_MM:
        return _result(metrics, "fail", "not_released")
    if opening <= 3*ERROR_MM:
        return _result(metrics, "unknown", "ambiguous")
    metrics["withdrawn_at_ms"] = observations[start]["t_ms"]
    metrics["withdrawn_ms"] = observations[-1]["t_ms"] - observations[start]["t_ms"]
    if metrics["withdrawn_ms"] < hold_ms:
        return _result(metrics, "unknown", "insufficient_dwell")
    intervals = (hold_ms + SAMPLE_MS - 1) // SAMPLE_MS
    left = len(observations) - 1 - intervals
    window = observations[left:]
    margin = min(margins[left:])
    floor_error = max(map(abs, heights[left:]))
    span = _span(window, "block_mm")
    shape_span = _span(window, "half_extent_mm")
    metrics.update(hold_ms=observations[-1]["t_ms"]-window[0]["t_ms"],
                   min_margin_mm=margin, support_error_mm=floor_error, drift_mm=span,
                   extent_drift_mm=shape_span)
    if floor_error > SUPPORT_MM+EDGE_ERROR_MM:
        return _result(metrics, "fail", "outside")
    if max(span, shape_span) > STABLE_MM+EDGE_ERROR_MM:
        return _result(metrics, "fail", "unstable")
    if floor_error > SUPPORT_MM-EDGE_ERROR_MM or max(span, shape_span) > STABLE_MM-EDGE_ERROR_MM:
        return _result(metrics, "unknown", "ambiguous")
    return _result(metrics, "pass", "verified")


def _load_issue(observations, heights, metrics):
    loaded = []
    for row, height in zip(observations, heights):
        pair = row.get("finger_n")
        if (not isinstance(pair, list) or len(pair) != 2
                or not all(_number(f) and f >= 0 for f in pair)):
            return _result(metrics, "unknown", "missing_observation")
        if not row["touch"] and any(pair):
            return _result(metrics, "unknown", "ambiguous")
        if height > SUPPORT_MM+EDGE_ERROR_MM:
            if min(pair) <= 0:
                metrics["unloaded_at_ms"] = row["t_ms"]
                return _result(metrics, "fail", "slip")
            loaded.append(min(pair))
    metrics.update(loaded_samples=len(loaded), min_carry_finger_n=min(loaded, default=None))
    return None


def judge(task, observations, *, require_load=False):
    """Use sampled tools, contact and object bounds only. Never infer missing motion."""
    metrics = {"sample_ms": SAMPLE_MS, "axis_error_mm": ERROR_MM}

    if not isinstance(observations, list) or not observations:
        return _result(metrics, "unknown", "missing_observation")
    first = observations[0]
    if not isinstance(first, dict) or first.get("t_ms") not in (0, SAMPLE_MS):
        return _result(metrics, "unknown", "missing_observation")
    for i, row in enumerate(observations):
        if not _observed(row, first["t_ms"] + i*SAMPLE_MS):
            metrics["missing_index"] = i
            return _result(metrics, "unknown", "missing_observation")

    half = task["size_mm"]/2
    target = task["target_mm"]
    tray = task["tray_inner_mm"]/2
    rim = task["rim_mm"]
    if any(not half-ERROR_MM <= x <= half*sqrt(3)+ERROR_MM
           for row in observations for x in row["half_extent_mm"]):
        return _result(metrics, "unknown", "ambiguous")
    initial = [*task["start_mm"], half]
    if any(abs(a-b) > ERROR_MM+1e-10 for a, b in zip(first["block_mm"], initial)):
        return _result(metrics, "fail", "wrong_start")

    heights = list(map(_bottom, observations))
    margins = [_margin(row, target, tray) for row in observations]
    contacts = [i for i, row in enumerate(observations) if row["touch"]]
    metrics.update(samples=len(observations), peak_bottom_mm=max(heights),
                   contact_samples=len(contacts), final_margin_mm=margins[-1])
    issue = _geometry_issue(observations, heights, contacts, half, metrics)
    if issue is not None:
        return issue
    if require_load or any("finger_n" in row for row in observations):
        issue = _load_issue(observations, heights, metrics)
        if issue is not None:
            return issue
    if not contacts:
        return _result(metrics, "fail", "no_grasp")
    grasp, last = contacts[0], contacts[-1]
    metrics.update(first_touch_ms=observations[grasp]["t_ms"],
                   last_touch_ms=observations[last]["t_ms"])
    source = observations[grasp]["block_mm"]
    if any(abs(a-b) > SUPPORT_MM+ERROR_MM for a, b in zip(source, initial)):
        return _result(metrics, "fail", "no_grasp")
    held_height = max(heights[i] for i in contacts)
    if held_height <= rim + EDGE_ERROR_MM:
        if held_height > rim - EDGE_ERROR_MM:
            return _result(metrics, "unknown", "ambiguous")
        return _result(metrics, "fail", "slip" if held_height > SUPPORT_MM else "no_grasp")

    # The first observed lift must be over the original footprint, not after a push.
    pickup = next((i for i in contacts if heights[i] > SUPPORT_MM+EDGE_ERROR_MM), None)
    if pickup is None:
        return _result(metrics, "fail", "no_grasp")
    displacement = max(abs(observations[pickup]["block_mm"][j]-initial[j]) for j in (0, 1))
    if displacement > half+ERROR_MM:
        return _result(metrics, "fail", "no_grasp")
    if displacement >= half-ERROR_MM:
        return _result(metrics, "unknown", "ambiguous")
    metrics["pickup_ms"] = observations[pickup]["t_ms"]
    lifted = next(i for i in contacts if heights[i] > rim + EDGE_ERROR_MM)
    metrics["lifted_ms"] = observations[lifted]["t_ms"]
    if any(not observations[i]["touch"] and heights[i] > SUPPORT_MM+EDGE_ERROR_MM
           for i in range(grasp, lifted)):
        return _result(metrics, "fail", "slip")
    if any(not row["touch"] for row in observations[lifted:last]):
        return _result(metrics, "fail", "slip")
    if observations[-1]["touch"]:
        return _result(metrics, "fail", "not_released")
    release = last+1
    # Bracket contact loss. A free fall ending on the tray is not supported release.
    release_error = max(abs(heights[last]), abs(heights[release]))
    metrics.update(release_ms=observations[release]["t_ms"], release_error_mm=release_error)
    if release_error > SUPPORT_MM+EDGE_ERROR_MM:
        return _result(metrics, "fail", "slip")
    if release_error > SUPPORT_MM-EDGE_ERROR_MM:
        return _result(metrics, "unknown", "ambiguous")
    minimum = min(margins[last:])
    if minimum < -EDGE_ERROR_MM:
        return _result(metrics, "fail", "outside")
    if minimum <= EDGE_ERROR_MM:
        return _result(metrics, "unknown", "ambiguous")
    if not any(margins[i] > EDGE_ERROR_MM and heights[i] > rim+EDGE_ERROR_MM
               for i in range(lifted, last+1)):
        return _result(metrics, "fail", "slip")

    issue = _crossing(task, observations, heights, margins, grasp, last, metrics)
    if issue is not None:
        return issue
    return _settled(task["hold_ms"], observations, heights, margins, release, metrics)
