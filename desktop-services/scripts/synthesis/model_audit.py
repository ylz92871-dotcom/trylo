"""Audit a synthesized model receipt against an independent capture of the same request.

The audit regenerates one request twice in this interpreter: once with output="model"
and once through the desktop capture envelope. Only structures produced by those two
calls are parsed; a caller cannot supply a model, plan, XML or path.
"""
import sys
from collections import Counter
from math import isfinite
from pathlib import Path
from xml.etree import ElementTree

# Maintenance scripts import the toolchain modules in place, like the physical-design tests.
TOOLCHAIN = Path(__file__).resolve().parents[2] / "toolchain" / "physical-design"
if str(TOOLCHAIN) not in sys.path:
    sys.path.insert(0, str(TOOLCHAIN))

from body_synthesis import synthesize_body, synthesize_for_view

SAMPLE_MS = 10
TIMESTEP_MS = 1
KEYFRAME = "start"
PHASES = ("approach", "settle", "descend", "close", "lift", "transfer",
          "lower", "release", "retract", "observe")
VECTORS = ("command_si", "joints_si", "effort_si")
REQUEST_FIELDS = frozenset({"task", "resources", "world"})
ID_LENGTH = 20
ID_CHARS = frozenset("0123456789abcdef")
CTRL_TOLERANCE = 1e-9
MISSING = "<missing>"


def audit_model(request):
    """Generate both representations of one request and compare their receipts.

    request accepts only task, resources and world. Anything else, including a model,
    plan, XML, output switch or path, is refused before any simulation starts.
    """
    unexpected = _unexpected(request)
    if unexpected:
        return dict(comparable=False, attempt_id=None, checks=[],
                    issues=[dict(field="request", detail="unexpected_fields",
                                 expected=sorted(REQUEST_FIELDS), observed=unexpected)])
    try:
        model, capture = generate_pair(request)
    except ValueError as error:
        # Domain inputs are rejected before a trial exists; the message names the field.
        return dict(comparable=False, attempt_id=None, checks=[],
                    issues=[dict(field="request", detail="invalid_input", observed=str(error))])
    return compare_runs(model, capture)


def generate_pair(request):
    """Run one trusted request through the model and capture entry points."""
    return (synthesize_body(request.get("task"), request.get("resources"),
                            request.get("world"), output="model"),
            synthesize_for_view(dict(request)))


def compare_runs(model_result, capture_result):
    """Compare one model run with one capture run. Pure: no IO and no execution."""
    result = _mapping(capture_result.get("result"))
    traces = _list(capture_result.get("traces"))
    attempts = _list(result.get("attempts"))
    ids, trace_ids = _identities(attempts, traces)

    checks, issues = [], []
    _compare_summary(checks, issues, model_result, result)
    _compare_identity(checks, issues, ids, trace_ids, attempts, traces)
    _compare_selection(checks, issues, attempts, model_result.get("selected_id"))

    last = model_result.get("last_model")
    attempt_id = last.get("attempt_id") if isinstance(last, dict) else None
    if not attempts:
        _check(checks, issues, "last_model", False, isinstance(last, dict), "model_without_attempt")
        return dict(comparable=False, attempt_id=attempt_id, checks=checks, issues=issues)

    _check(checks, issues, "last_model", True, isinstance(last, dict), "missing_model")
    _check(checks, issues, "attempt_id", ids[-1], attempt_id, "last_model_identity")
    if isinstance(last, dict) and traces:
        _compare_model(checks, issues, last, _mapping(traces[-1]))
    comparable = ids == trace_ids
    return dict(comparable=comparable, attempt_id=attempt_id, checks=checks, issues=issues)


def _unexpected(request):
    if not isinstance(request, dict):
        return ["<not-a-mapping>"]
    return sorted(request.keys() - REQUEST_FIELDS)


def _compare_summary(checks, issues, model_result, result):
    summary = {key: value for key, value in model_result.items() if key != "last_model"}
    _match(checks, issues, "summary", summary, result, "summary_mismatch")


def _compare_identity(checks, issues, ids, trace_ids, attempts, traces):
    for index, value in enumerate(ids):
        valid = isinstance(value, str) and len(value) == ID_LENGTH and set(value) <= ID_CHARS
        _require(checks, issues, f"attempts[{index}].id", valid, "invalid_attempt_id", value)
    _require(checks, issues, "attempts.id_unique", len(ids) == len({v for v in ids if isinstance(v, str)}),
             "duplicate_attempt_id", ids)
    _check(checks, issues, "traces.count", len(ids), len(trace_ids), "trace_count_mismatch")
    for index, (expected, observed) in enumerate(zip(ids, trace_ids)):
        _check(checks, issues, f"traces[{index}].id", expected, observed, "trace_identity_mismatch")
    for index, trace in enumerate(traces):
        attempt = attempts[index] if index < len(attempts) else None
        frames = _list(_mapping(trace).get("frames"))
        _check(checks, issues, f"traces[{index}].samples", _samples(attempt),
               len(frames), "sample_count_mismatch")
        _check_samples(checks, issues, index, _list(_mapping(trace).get("axes")), frames)


def _check_samples(checks, issues, index, axes, frames):
    """Earlier failed attempts have no exported plan but still carry measurements."""
    path = f"traces[{index}]"
    if not _require(checks, issues, path + ".axes", bool(axes), "missing_axes"):
        return
    for i, row in enumerate(frames):
        frame = _mapping(row)
        prefix = f"{path}.frames[{i}]"
        if frame.get("valid") is not True or frame.get("t_ms") != i * SAMPLE_MS:
            _require(checks, issues, prefix, False, "invalid_sample", frame.get("t_ms"))
            return
        for name in VECTORS:
            vector = _list(frame.get(name))
            if len(vector) != len(axes):
                _check(checks, issues, prefix + "." + name, len(axes), len(vector), "vector_length_mismatch")
                return
            for axis, value in enumerate(vector):
                if not _number(value):
                    _require(checks, issues, f"{prefix}.{name}[{axis}]", False, "invalid_reading")
                    return
    _require(checks, issues, path + ".samples_valid", bool(frames), "missing_frames")


def _compare_selection(checks, issues, attempts, selected):
    # Only a pass with verified evidence may be selected, and only the last such attempt.
    verified = [attempt.get("id") for attempt in attempts
                if isinstance(attempt, dict) and attempt.get("verdict") == "pass"
                and attempt.get("reason") == "verified"]
    _check(checks, issues, "selected_id", verified[-1] if verified else None, selected,
           "selection_requires_last_verified_attempt")


def _compare_model(checks, issues, last, trace):
    root = _root(last.get("xml"), checks, issues)
    drives = _drives(root, checks, issues)
    axes = trace.get("axes")
    _check(checks, issues, "axes", drives, axes, "drive_name_sequence_mismatch")

    _compare_header(checks, issues, last, root, drives, trace)
    sample = last.get("sample_ms")
    sample = sample if type(sample) is int and sample > 0 else SAMPLE_MS
    plan = last.get("plan")
    total = _compare_plan(checks, issues, plan, drives, sample)
    _compare_frames(checks, issues, plan, total, sample, trace)


def _root(xml, checks, issues):
    if not isinstance(xml, str):
        _require(checks, issues, "xml", False, "missing_model_xml", xml)
        return None
    try:
        return ElementTree.fromstring(xml)
    except ElementTree.ParseError:
        # Local generation always emits valid XML; an unparsable receipt is a defect,
        # not a reason to abort the rest of the audit.
        _require(checks, issues, "xml", False, "unparsable_model_xml", len(xml))
        return None


def _drives(root, checks, issues):
    actuators = root.find("actuator") if root is not None else None
    names = [child.attrib.get("name") for child in actuators] if actuators is not None else []
    valid = bool(names) and all(isinstance(name, str) and name for name in names)
    _require(checks, issues, "actuator.names", valid, "missing_drives", names)
    return names


def _compare_header(checks, issues, last, root, drives, trace):
    _check(checks, issues, "keyframe", KEYFRAME, last.get("keyframe"), "unexpected_keyframe")
    _check(checks, issues, "timestep_ms", TIMESTEP_MS, last.get("timestep_ms"),
           "unexpected_timestep")
    _check(checks, issues, "sample_ms", SAMPLE_MS, last.get("sample_ms"), "unexpected_sample_time")

    key = None
    keyframe = root.find("keyframe") if root is not None else None
    if keyframe is not None:
        key = next((child for child in keyframe if child.attrib.get("name") == KEYFRAME), None)
    _require(checks, issues, "keyframe.start", key is not None, "missing_start_keyframe")
    if key is None:
        return

    ctrl = _floats(key.attrib.get("ctrl", ""))
    _check(checks, issues, "keyframe.ctrl_length", len(drives), len(ctrl),
           "keyframe_ctrl_length")
    frames = _list(trace.get("frames"))
    start = _mapping(frames[0]).get("command_si") if frames else None
    _close(checks, issues, "keyframe.ctrl", ctrl, _list(start), "keyframe_control_mismatch")


def _compare_plan(checks, issues, plan, drives, sample):
    if not isinstance(plan, list) or not plan:
        _require(checks, issues, "plan", False, "missing_plan", plan)
        return None

    total, phases = 0, []
    for index, segment in enumerate(plan):
        segment = _mapping(segment)
        phase = segment.get("phase")
        duration = segment.get("duration_ms")
        ctrl = segment.get("ctrl")
        phases.append(phase)
        _require(checks, issues, f"plan.segments[{index}].phase",
                 isinstance(phase, str) and bool(phase), "invalid_phase", phase)
        valid = type(duration) is int and duration > 0 and duration % sample == 0
        _require(checks, issues, f"plan.segments[{index}].duration_ms", valid,
                 "duration_off_sample_base", duration)
        if valid:
            total += duration
        _check(checks, issues, f"plan.segments[{index}].ctrl_length", len(drives),
               len(ctrl) if isinstance(ctrl, list) else None, "ctrl_length_mismatch")
        bad = next((position for position, value in enumerate(ctrl)
                    if not _number(value)), None) if isinstance(ctrl, list) else None
        _require(checks, issues, f"plan.segments[{index}].ctrl_values",
                 isinstance(ctrl, list) and bad is None, "non_finite_ctrl", bad)
    _check(checks, issues, "plan.phases", list(PHASES), phases, "unexpected_phase_sequence")
    return total


def _compare_frames(checks, issues, plan, total, sample, trace):
    frames = _list(trace.get("frames"))
    _require(checks, issues, "frames.present", bool(frames), "missing_frames", len(frames))
    if not frames:
        return

    if isinstance(total, int):
        _check(checks, issues, "frames.count", total // sample + 1, len(frames),
               "frame_count_mismatch")
        _check(checks, issues, "plan.duration_ms", total, _mapping(frames[-1]).get("t_ms"),
               "plan_duration_mismatch")

    start = _mapping(frames[0])
    _require(checks, issues, "frames.start",
             start.get("t_ms") == 0 and start.get("phase") == "initial",
             "start_frame_not_initial", [start.get("t_ms"), start.get("phase")])
    off = next((index for index, frame in enumerate(frames)
                if _mapping(frame).get("t_ms") != index * sample), None)
    _require(checks, issues, "frames.t_ms", off is None, "time_base_mismatch",
             None if off is None else [off, _mapping(frames[off]).get("t_ms")])

    counts = Counter(_mapping(frame).get("phase") for frame in frames
                     if isinstance(_mapping(frame).get("phase"), str))
    for segment in _list(plan):
        segment = _mapping(segment)
        phase, duration = segment.get("phase"), segment.get("duration_ms")
        if isinstance(phase, str) and type(duration) is int and duration % sample == 0:
            _check(checks, issues, f"frames.phase[{phase}]", duration // sample,
                   counts.get(phase, 0), "segment_sample_count_mismatch")
    _check_timeline(checks, issues, _list(plan), frames, sample)


def _check_timeline(checks, issues, plan, frames, sample):
    """Compare the planned quintic interpolation to commands, never measured joints."""
    previous = _list(_mapping(frames[0]).get("command_si"))
    cursor = 1
    for row in plan:
        segment = _mapping(row)
        duration = segment.get("duration_ms")
        target = _list(segment.get("ctrl"))
        # Structural defects have already been reported by the plan and frame checks.
        if (type(duration) is not int or duration <= 0 or duration % sample
                or len(previous) != len(target) or not all(map(_number, previous + target))):
            return
        for elapsed in range(sample, duration + 1, sample):
            if cursor >= len(frames):
                return
            frame = _mapping(frames[cursor])
            if frame.get("phase") != segment.get("phase"):
                _check(checks, issues, f"frames[{cursor}].phase", segment.get("phase"),
                       frame.get("phase"), "phase_order_mismatch")
                return
            u = elapsed / duration
            weight = 10 * u**3 - 15 * u**4 + 6 * u**5
            actual = _list(frame.get("command_si"))
            if len(actual) != len(target) or not all(map(_number, actual)):
                return
            for axis, (a, b, observed) in enumerate(zip(previous, target, actual)):
                expected = a + weight * (b - a)
                if abs(expected - observed) > CTRL_TOLERANCE:
                    _check(checks, issues, f"frames[{cursor}].command_si[{axis}]",
                           expected, observed, "plan_command_mismatch")
                    return
            cursor += 1
        previous = target
    _require(checks, issues, "frames.timeline", cursor == len(frames), "plan_frame_coverage", cursor)


def _identities(attempts, traces):
    return [_id(attempt) for attempt in attempts], [_id(trace) for trace in traces]


def _id(entry):
    return entry.get("id") if isinstance(entry, dict) else None


def _samples(attempt):
    metrics = attempt.get("metrics") if isinstance(attempt, dict) else None
    return metrics.get("samples") if isinstance(metrics, dict) else None


def _number(value):
    return type(value) in (int, float) and isfinite(value)


def _mapping(value):
    return value if isinstance(value, dict) else {}


def _list(value):
    return value if isinstance(value, list) else []


def _floats(text):
    try:
        return [float(item) for item in text.split()]
    except (AttributeError, ValueError):
        # Reported as an empty vector; the length comparison names the field.
        return []


def _check(checks, issues, field, expected, observed, detail="mismatch"):
    """Record a two-sided comparison and its failure as one field-level issue."""
    ok = expected == observed
    checks.append(dict(field=field, ok=ok, expected=expected, observed=observed))
    if not ok:
        issues.append(dict(field=field, detail=detail, expected=expected, observed=observed))
    return ok


def _require(checks, issues, field, ok, detail, observed=None):
    """Record a structural requirement; a failure carries the offending value."""
    checks.append(dict(field=field, ok=bool(ok)))
    if not ok:
        issues.append(dict(field=field, detail=detail, observed=observed))
    return bool(ok)


def _close(checks, issues, field, expected, observed, detail):
    """Compare numeric vectors within the precision stored in the model."""
    ok = (len(expected) == len(observed)
          and all(_number(left) and _number(right) and abs(left - right) <= CTRL_TOLERANCE
                  for left, right in zip(expected, observed)))
    checks.append(dict(field=field, ok=ok, expected=expected, observed=observed))
    if not ok:
        issues.append(dict(field=field, detail=detail, expected=expected, observed=observed))
    return ok


def _match(checks, issues, field, expected, observed, detail):
    """Compare whole structures and report the first differing leaf."""
    found = _difference(expected, observed, field)
    if found is None:
        checks.append(dict(field=field, ok=True, expected="match", observed="match"))
        return True
    path, left, right = found
    checks.append(dict(field=path, ok=False, expected=left, observed=right))
    issues.append(dict(field=path, detail=detail, expected=left, observed=right))
    return False


def _difference(expected, observed, path):
    """Locate the first differing leaf so a report names one concrete field."""
    if isinstance(expected, dict) and isinstance(observed, dict):
        for key in sorted(set(expected) | set(observed)):
            found = _difference(expected.get(key, MISSING), observed.get(key, MISSING),
                                f"{path}.{key}")
            if found is not None:
                return found
        return None
    if isinstance(expected, list) and isinstance(observed, list):
        if len(expected) != len(observed):
            return f"{path}.length", len(expected), len(observed)
        for index, (left, right) in enumerate(zip(expected, observed)):
            found = _difference(left, right, f"{path}[{index}]")
            if found is not None:
                return found
        return None
    if expected != observed:
        return path, expected, observed
    return None
