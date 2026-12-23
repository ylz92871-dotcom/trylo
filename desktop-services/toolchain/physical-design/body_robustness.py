"""One-factor MuJoCo perturbations of an already selected, fixed assembly."""
from body_choice import plan
from body_inputs import normalize
from body_model import judge
from body_observation import Bench, to_drives


STOCK_FIELDS = {"axes": "axes", "span_mm": "spans_mm", "opening_mm": "openings_mm",
                "grip_force_n": "grip_forces_n", "pad_friction": "pad_frictions"}
MASS_FACTOR = 1.25
FRICTION_DIVISOR = 5
_METRICS = ("samples", "contact_samples", "peak_bottom_mm", "min_rim_clearance_mm", "min_margin_mm",
            "hold_ms", "min_carry_finger_n")


def _inputs(task, body, world):
    if not isinstance(body, dict) or body.keys() != {*STOCK_FIELDS, "rail_y_mm"}:
        raise ValueError("invalid_fixed_body")
    rail = body["rail_y_mm"]
    # Task Y may be +/-1000 mm, corrected for up to 8 mm of tool displacement.
    if (type(rail) not in (int, float) or not -1008 <= rail <= 1008
            or (body["axes"] == "xyz" and rail != 0)):
        raise ValueError("invalid_rail_y_mm")
    stock = {part: [body[field]] for field, part in STOCK_FIELDS.items()}
    task, stock, world = normalize(dict(task=task, stock=stock, world=world))
    fixed = {field: stock[part][0] for field, part in STOCK_FIELDS.items()}
    return task, dict(fixed, rail_y_mm=rail), world


def _perturbations(task, world):
    # Clip only at the supported simulator domain and expose the actual test value.
    yield "mass_g", task["mass_g"], min(200, task["mass_g"] * MASS_FACTOR)
    yield "friction_scale", world["friction_scale"], max(.01, world["friction_scale"] / FRICTION_DIVISOR)
    yield "reverse_x", world["reverse_x"], not world["reverse_x"]


def _trial(task, body, world, kind, before, after):
    trial = dict(kind=kind, before=before, after=after)
    if before == after:
        return dict(trial, after=None, verdict="unknown", reason="at_domain_limit", metrics={})

    actual = dict(task, mass_g=after) if kind == "mass_g" else task
    environment = world if kind == "mass_g" else {**world, kind: after}
    return dict(trial, **_measure(task, body, actual, environment))


def _measure(task, body, actual, environment):
    metrics = {}
    bench = Bench(actual, environment)
    try:
        xml = bench.assemble(body)
        calibration, _ = bench.probe(xml, body)
        metrics["axis_sign_x"] = calibration["axis_sign"]["x"]
        # The payload change is unannounced. The controller receives the original
        # task and fresh measurements, never the changed mass or contact parameters.
        commands = to_drives(plan(task, body, calibration), calibration)
        _, observations, _ = bench.execute(xml, commands)
        result = judge(actual, observations, require_load=True)
    except ValueError as error:
        # A failed calibration, plan or integration is not an observed grasp failure.
        return dict(verdict="unknown", reason=str(error), metrics=metrics)
    metrics.update({k: result["metrics"][k] for k in _METRICS if result["metrics"].get(k) is not None})
    return dict(verdict=result["verdict"], reason=result["reason"], metrics=metrics)


def check_nominal(task, body, world):
    """Measure this exact mounting once, with no fallback or part substitution."""
    task, fixed, world = _inputs(task, body, world)
    trial = _measure(task, fixed, task, world)
    return dict(verdict=trial["verdict"], reason=trial["reason"])


def check_design(task, body, world):
    """Retest in fresh worlds without searching, changing the rail or updating learning."""
    task, fixed, world = _inputs(task, body, world)
    trials = [_trial(task, fixed, world, *change) for change in _perturbations(task, world)]
    outcomes = [trial["verdict"] for trial in trials]
    verdict = "fail" if "fail" in outcomes else "unknown" if "unknown" in outcomes else "pass"
    return dict(body=fixed, verdict=verdict, passed=outcomes.count("pass"), trials=trials)
