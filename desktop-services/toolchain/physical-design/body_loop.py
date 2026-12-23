"""In-memory design, measurement, simulation, independent assessment and revision."""
from hashlib import sha256
from json import dumps

import body_choice
import body_learn
from body_inputs import normalize
from body_make import describe
from body_model import judge
from body_observation import Bench, to_drives
from body_robustness import STOCK_FIELDS, check_design

SCOPE = "MuJoCo simulation only. Fresh world per trial. No device or persistent learning."


def _fixture(stock):
    # This is an unloaded probe, independent of task reach and lifting capacity.
    return dict(axes=min(stock["axes"], key=len), span_mm=stock["spans_mm"][0],
                opening_mm=stock["openings_mm"][0], rail_y_mm=0,
                grip_force_n=stock["grip_forces_n"][0], pad_friction=stock["pad_frictions"][0])


def _digest(value):
    return sha256(dumps(value, sort_keys=True, allow_nan=False).encode()).hexdigest()


def _trial(bench, task, body, choice, index, capture):
    xml = bench.assemble(body)
    calibration, probes = bench.probe(xml, body)
    plan = to_drives(body_choice.plan(task, body, calibration), calibration)
    frames, observations, electrical = bench.execute(xml, plan)
    report = judge(task, observations, require_load=True)
    identity = _digest([task, body, plan, probes, observations])
    attempt = dict(report, id=f"{index}-{identity[:16]}", body=body, choice=choice,
                   calibration=calibration, probes=probes, final_mm=observations[-1].get("block_mm"),
                   motion=frames[-1]["motion_summary"], electrical=electrical)
    if capture:
        capture(dict(xml=xml, plan=plan, frames=frames, observations=observations,
                     attempt=attempt, probes=probes))
    return attempt


def run_episode(request, memory, capture=None):
    return _run(*normalize(request), memory, capture)


def _run(task, stock, world, memory, capture):
    bench = Bench(task, world)
    attempts = []
    result = dict(scope=SCOPE, task=task, attempts=attempts)
    nominal = dict(offset_mm=[0, 0, 0], uncertainty_mm=.15)
    if not all(stock.values()):
        return dict(result, verdict="fail", reason="no_feasible_body",
                    search=body_choice.explain(task, stock, nominal))
    try:
        fixture = _fixture(stock)
        estimate, probes = bench.probe(bench.assemble(fixture), fixture)
        result.update(probe_body=fixture, probes=probes, search=body_choice.explain(task, stock, estimate))
        feasible = body_choice.candidates(task, stock, estimate)
        while True:
            history = [dict(item, task=task) for item in attempts]
            action = body_learn.select(feasible, history, memory, task)
            body = action["body"]
            if body is None:
                return dict(result, verdict="fail", reason=action["reason"])
            if body not in feasible or any(a["body"] == body for a in attempts):
                raise ValueError("invalid_body_selection")
            item = _trial(bench, task, body, action["reason"],
                          len(memory) + len(attempts) + 1, capture)
            attempts.append(item)
            if item["verdict"] != "fail":
                return dict(result, verdict=item["verdict"], reason=item["reason"])
    except ValueError as error:
        # An aborted measurement or integration cannot justify another design.
        return dict(result, verdict="unknown", reason=str(error))


def _solid(task, body, frames):
    # The optional solid kernel is independent of the sampled motion verdict.
    try:
        from body_solid import audit
        return audit(task, body, frames)
    except (ImportError, OSError, RuntimeError, ValueError):
        return dict(engine="manifold3d", status="unavailable", samples=0,
                    peak_mm3=0., at_ms=None, pair=None)


def _export(row):
    return dict(
        xml=row["xml"], plan=row["plan"], attempt_id=row["attempt"]["id"],
        replay=dict(keyframe="start", timestep_ms=1, sample_ms=10,
                    control="Segment end positions in mm. Divide gap equally between jaws. "
                            "Convert to metres. Before every step interpolate controls "
                            "using 10u^3-15u^4+6u^5, u=step/duration_ms, step starts at 1."),
        assembly=describe(row["attempt"]["body"]))


def _trace(task, row):
    fields = ("t_ms", "phase", "tcp_mm", "encoder_mm", "gap_mm", "block_mm", "quat_wxyz", "finger_n", "touch")
    frames = []
    for raw in row["frames"]:
        frame = {key: raw[key] for key in fields}
        if "finger_offsets_mm" in raw:
            frame["finger_offsets_mm"] = raw["finger_offsets_mm"]
        frames.append(frame)
    solid = _solid(task, row["attempt"]["body"], row["frames"])
    return dict(id=row["attempt"]["id"], frames=frames, solid=solid)


def _measure(task, stock, world, output, verify):
    """One self-contained set of measurements, including its own replay data."""
    manual = output == "manual"
    extra = dict(traces=[]) if manual else {}
    last = None

    def collect(row):
        nonlocal last
        if manual:
            extra["traces"].append(_trace(task, row))
        else:
            last = row

    result = _run(task, stock, world, [], collect if verify or output != "summary" else None)
    if last and output == "model":
        extra["last_model"] = _export(last)
    if last and verify:
        extra["solid"] = _solid(task, last["attempt"]["body"], last["frames"])
    if verify and result["verdict"] == "pass":
        extra["robustness"] = check_design(task, result["attempts"][-1]["body"], world)
    return result, extra


def _selected_stock(task, stock, body):
    # Only the original inventory may supply parts. The installed rail is
    # recomputed by the planner and checked against the proposal after replay.
    units = {part: [body[field]] for field, part in STOCK_FIELDS.items()}
    _, units, _ = normalize(dict(task=task, stock=units))
    if type(body["rail_y_mm"]) not in (int, float) or any(v[0] not in stock[k] for k, v in units.items()):
        raise ValueError("candidate_not_in_stock")
    return units


def _reproduce(task, stock, world, output, report):
    selected = report["selected"]
    matching = [row for row in report["candidates"] if row["body"] == selected]
    if len(matching) != 1 or selected == report["baseline"]["body"]:
        raise ValueError("candidate_not_identified")
    candidate = matching[0]
    units = _selected_stock(task, stock, selected)
    result, extra = _measure(task, units, world, output, verify=True)
    if result["verdict"] != "pass" or len(result["attempts"]) != 1:
        raise ValueError("candidate_not_reproduced")
    attempt = result["attempts"][0]
    if attempt["body"] != selected or any(
            candidate["nominal"][key] != attempt[key] for key in ("verdict", "reason")):
        raise ValueError("candidate_nominal_mismatch")
    if extra["robustness"]["verdict"] != "pass" or extra["robustness"] != candidate["robustness"]:
        raise ValueError("candidate_verification_mismatch")
    attempt["choice"] = "robust_recovery"
    return result, extra


def _optimize(task, stock, world, output, result, extra):
    original = result["attempts"][-1]
    baseline = extra["robustness"]
    report = dict(baseline=baseline, baseline_id=original["id"], candidates=[])
    try:
        # Ordinary analysis and simulation do not import the optional search.
        from body_resilience import search_resilient
        decision = search_resilient(task, stock, world, original["body"], baseline)
        report.update({key: decision[key] for key in ("status", "selected", "candidates", "reason")})
        if report["status"] == "recovered":
            if baseline["verdict"] != "fail":
                raise ValueError("candidate_baseline_mismatch")
            # Publish the replay atomically. Never mix two successful designs.
            result, extra = _reproduce(task, stock, world, output, report)
        elif report["status"] == "already_robust":
            if baseline["verdict"] != "pass" or report["selected"] != original["body"]:
                raise ValueError("candidate_baseline_mismatch")
        elif report["status"] not in ("unknown", "unresolved") or report["selected"] is not None:
            raise ValueError("candidate_evidence_invalid")
    except (ImportError, OSError):
        report.update(status="unknown", selected=None, reason="resilience_unavailable")
    except (KeyError, TypeError, ValueError, RuntimeError) as error:
        reason = str(error) if isinstance(error, ValueError) else "candidate_evidence_invalid"
        report.update(status="unknown", selected=None, reason=reason)
    extra["resilience"] = report
    return result, extra


def _simulate(request, output, verify, optimize):
    if type(verify) is not bool:
        raise ValueError("invalid_verify")
    if type(optimize) is not bool:
        raise ValueError("invalid_optimize")
    task, stock, world = normalize(request)
    result, extra = _measure(task, stock, world, output, verify or optimize)
    if optimize and result["verdict"] == "pass":
        result, extra = _optimize(task, stock, world, output, result, extra)
    return dict(result=result, **extra) if output == "manual" else {**result, **extra}


def simulate_for_view(request, *, verify=False, optimize=False):
    """Manual desktop playback only. Keep dense traces out of MCP and conversation history."""
    return _simulate(request, "manual", verify, optimize)


def simulate_body(task, stock=None, world=None, output="summary", verify=False, optimize=False):
    if output not in ("summary", "model"):
        raise ValueError("invalid_output")
    request = dict(task=task, stock=stock if stock is not None else {},
                   world=world if world is not None else {})
    return _simulate(request, output, verify, optimize)


def study_bodies(episodes):
    if not isinstance(episodes, list) or not episodes:
        raise ValueError("episodes_required")
    memory, results = [], []
    for number, episode in enumerate(episodes, 1):
        if not isinstance(episode, dict):
            raise ValueError("invalid_episode")
        request = dict(episode)
        withdraw = request.pop("withdraw", [])
        if not isinstance(withdraw, list) or any(type(i) is not int or not 1 <= i < number for i in withdraw):
            raise ValueError("invalid_withdrawal")
        for row in memory:
            if row["episode"] in withdraw:
                row["revoked"] = True
        result = run_episode(request, memory)
        compact = []
        for item in result["attempts"]:
            memory.append(dict(item, task=result["task"], episode=number))
            compact.append({k: item[k] for k in ("id", "body", "choice", "verdict", "reason", "final_mm")})
        results.append(dict(episode=number, withdraw=withdraw, verdict=result["verdict"],
                            reason=result["reason"], attempts=compact))
    return dict(scope=SCOPE, episodes=results, learning=body_learn.summarize(memory))
