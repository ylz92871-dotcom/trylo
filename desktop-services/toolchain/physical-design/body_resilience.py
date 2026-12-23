"""Find one stocked assembly that survives the nominal task and all perturbations."""
from body_choice import candidates, plan
from body_model import SUPPORT_MM
from body_observation import Bench
from body_robustness import (
    FRICTION_DIVISOR, MASS_FACTOR, STOCK_FIELDS, check_design, check_nominal,
)


def _in_stock(body, stock):
    return all(body[key] in stock[part] for key, part in STOCK_FIELDS.items())


def _baseline_issue(nominal, baseline):
    trials = baseline.get("trials", [])
    kinds = {"mass_g", "friction_scale", "reverse_x"}
    if (baseline.get("body") != nominal or len(trials) != len(kinds)
            or {t.get("kind") for t in trials} != kinds):
        return "baseline_mismatch"
    outcomes = [row.get("verdict") for row in trials]
    if (not set(outcomes) <= {"pass", "fail", "unknown"}
            or baseline.get("passed") != outcomes.count("pass")):
        return "baseline_mismatch"
    for trial in trials:
        if trial["verdict"] == "unknown":
            return trial["reason"]
    expected = "fail" if "fail" in outcomes else "pass"
    if baseline.get("verdict") != expected:
        return "baseline_mismatch"
    return None


def _contact_factor(trials):
    """Use only observed failure classes and the public test protocol."""
    factors = {"friction_scale": FRICTION_DIVISOR, "mass_g": MASS_FACTOR}
    failed = [row for row in trials if row["verdict"] == "fail"]
    if not failed or any(row["reason"] not in ("slip", "no_grasp")
                         or row["kind"] not in factors for row in failed):
        return None
    return max(factors[row["kind"]] for row in failed)


def _support(body):
    return body["grip_force_n"] * body["pad_friction"]


def _grip_options(task, stock, calibration, nominal, factor):
    # For a load failure, vary the actuator/pad pair on the installed mount
    # first. Do not materialize its product with every unused slide length.
    parts = ("axes", "span_mm", "opening_mm")
    if all(nominal[k] in stock[STOCK_FIELDS[k]] for k in parts):
        stock = {**stock, **{STOCK_FIELDS[k]: [nominal[k]] for k in parts}}
    options = {}
    for body in candidates(task, stock, calibration):
        force, pad = body["grip_force_n"], body["pad_friction"]
        if force > nominal["grip_force_n"] or pad > nominal["pad_friction"]:
            options.setdefault((force, pad), body)

    # Prefer restoring the nominal margin under the public disturbance.
    # This orders trials and is never a passing verdict.
    target = _support(nominal) * factor
    return sorted(options.values(), key=lambda b: (_support(b) < target, abs(target - _support(b))))


def _never_lifted(check):
    # A missed approach is different from two pads making contact but
    # never lifting the block. Only the latter warrants a grip-only search.
    failures = [row for row in check["trials"] if row["verdict"] != "pass"]
    return all(row["reason"] == "no_grasp" and row["metrics"]["contact_samples"] > 0
               and row["metrics"]["peak_bottom_mm"] <= SUPPORT_MM for row in failures)


def _motion_key(task, body, calibration):
    # At a travel stop a change of stroke matters. Otherwise equivalent
    # trajectories on the same moving axes do not need another simulation.
    commands = plan(task, body, calibration)
    horizontal = len(body["axes"]) - 1
    peak = max(abs(x) for step in commands for x in step["tcp_mm"][:horizontal])
    near_stop = body["span_mm"] / 2 - peak <= calibration["uncertainty_mm"]
    return (body["axes"], body["rail_y_mm"], body["span_mm"] if near_stop else None,
            commands[0]["gap_mm"], commands[0]["duration_ms"],
            body["grip_force_n"], body["pad_friction"])


def _motion_options(task, stock, calibration, nominal, rows):
    # Slip during transport need not be monotone in grip force. Changing
    # moving mass, available aperture or actuator can change the outcome.
    feasible = candidates(task, stock, calibration)
    # Keep the first ranked grip that actually lifted the block before slipping.
    reference = next((r["body"] for r in rows if r["robustness"] and any(
        t["reason"] == "slip" and t["metrics"].get("peak_bottom_mm", 0) > SUPPORT_MM
        for t in r["robustness"]["trials"])), nominal)
    feasible.sort(key=lambda b: sum(b[k] != reference[k] for k in STOCK_FIELDS))
    tried = [nominal, *(row["body"] for row in rows)]
    seen = {_motion_key(task, b, calibration) for b in tried if b in feasible}
    for body in feasible:
        key = _motion_key(task, body, calibration)
        if key not in seen:
            seen.add(key)
            yield body


def _evaluate(task, world, options, attempts):
    for body in options:
        trial = check_nominal(task, body, world)
        check = check_design(task, body, world) if trial["verdict"] == "pass" else None
        attempts.append(dict(body=body, nominal=trial, robustness=check))
        issue = _baseline_issue(body, check) if check else None
        if trial["verdict"] == "unknown":
            issue = trial["reason"]
        if issue:
            if issue == "ambiguous":
                continue  # A different aperture or actuator can yield a clear witness.
            return "unknown", issue, None
        if check and check["verdict"] == "pass":
            return "recovered", "verified_all_conditions", body
    return None


def search_resilient(task, stock, world, nominal, baseline):
    """Search on measured failures. A winning design must pass four fresh trials."""
    attempts = []

    def finish(status, reason, selected=None):
        return dict(status=status, selected=selected, candidates=attempts, reason=reason)

    issue = _baseline_issue(nominal, baseline)
    if issue:
        return finish("unknown", issue)
    if not all(stock.values()):
        return finish("unresolved", "empty_stock")
    if baseline["verdict"] == "pass" and _in_stock(nominal, stock):
        return finish("already_robust", "baseline_verified", dict(nominal))

    # Probe an available tool without peeking at simulator-only offsets,
    # friction or drive signs. Each trial repeats calibration after assembly.
    fixture = {key: stock[part][0] for key, part in STOCK_FIELDS.items()}
    fixture["rail_y_mm"] = 0
    bench = Bench(task, world)
    try:
        calibration, _ = bench.probe(bench.assemble(fixture), fixture)
    except ValueError as error:
        return finish("unknown", str(error))

    factor = _contact_factor(baseline["trials"])
    if factor:
        options = _grip_options(task, stock, calibration, nominal, factor)
        result = _evaluate(task, world, options, attempts)
        if result:
            return finish(*result)
        if _never_lifted(baseline) and all(
                _never_lifted(r["robustness"]) if r["robustness"] else r["nominal"]["reason"] == "no_grasp"
                for r in attempts):
            return finish("unresolved", "alternatives_exhausted" if attempts else "no_grip_upgrade")

    options = _motion_options(task, stock, calibration, nominal, attempts)
    result = _evaluate(task, world, options, attempts)
    if result:
        return finish(*result)
    if any(r["nominal"]["verdict"] == "unknown" or
           (r["robustness"] and _baseline_issue(r["body"], r["robustness"])) for r in attempts):
        return finish("unknown", "ambiguous")
    return finish("unresolved", "alternatives_exhausted" if attempts else "no_alternative_body")
