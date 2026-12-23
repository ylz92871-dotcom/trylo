"""Retest one verified synthesis result with its assembly and final plan frozen.

Only an in-memory result produced here is accepted. Repeat rebuilds the same
world, installs the selected assembly and replays the original joint commands;
it never searches for candidates, re-plans or re-probes the fixture. A caller
may change payload mass or the simulated world, never the task endpoints or the
grip force.
"""
from copy import deepcopy
from hashlib import sha256
from json import dumps
from pathlib import Path
import sys
from weakref import WeakKeyDictionary

# Offline experiment scripts run from the repository without installing the
# toolchain; sibling modules keep their existing top-level import names.
_TOOLCHAIN = Path(__file__).resolve().parents[2] / "toolchain" / "physical-design"
if str(_TOOLCHAIN) not in sys.path:
    sys.path.append(str(_TOOLCHAIN))

from body_chain import assemble, execute
from body_inputs import normalize
from body_model import judge
from body_observation import observe
from body_synthesis import synthesize_body
from body_topology import inputs

WORLD_FIELDS = ("offset_mm", "friction_scale", "blind")
REQUEST_FIELDS = {"task", "resources", "world"}
_FROZEN = WeakKeyDictionary()


def _canonical(value):
    """The contract fingerprint encoding, also used for the frozen plan and assembly."""
    return dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False,
                 allow_nan=False).encode("utf-8")


def _digest(value):
    return sha256(_canonical(value)).hexdigest()


class FrozenTrial:
    """Read-only snapshot of a passing trial. repeat() rejects foreign objects.

    Properties return copies so a caller cannot alter the replay inputs or the
    hashes already recorded for this trial.
    """

    __slots__ = ("_task", "_assembly", "_plan", "_world", "_calibration", "_metrics",
                 "_attempt_id", "_plan_sha256", "_assembly_sha256", "__weakref__")

    def __init__(self, *, task, assembly, plan, world, calibration, metrics, attempt_id):
        self._task = deepcopy(task)
        self._assembly = deepcopy(assembly)
        self._plan = deepcopy(plan)
        self._world = deepcopy(world)
        self._calibration = deepcopy(calibration)
        self._metrics = deepcopy(metrics)
        self._attempt_id = attempt_id
        self._plan_sha256 = _digest(self._plan)
        self._assembly_sha256 = _digest(self._assembly)

    @property
    def task(self):
        return deepcopy(self._task)

    @property
    def assembly(self):
        return deepcopy(self._assembly)

    @property
    def plan(self):
        return deepcopy(self._plan)

    @property
    def world(self):
        return deepcopy(self._world)

    @property
    def calibration(self):
        return deepcopy(self._calibration)

    @property
    def metrics(self):
        return deepcopy(self._metrics)

    @property
    def attempt_id(self):
        return self._attempt_id

    @property
    def plan_sha256(self):
        return self._plan_sha256

    @property
    def assembly_sha256(self):
        return self._assembly_sha256

    def _identity(self):
        # Bind the complete replay inputs, not just the hashes displayed by
        # the caller. Nested Python lists can be changed even in a slots class.
        return _digest((self._task, self._world, self._assembly, self._plan,
                        self._calibration, self._attempt_id, self._metrics,
                        self._plan_sha256, self._assembly_sha256))


def _verified_attempt(result):
    """Return the last executed attempt of a pass/verified result, else raise."""
    selected = result.get("selected_id")
    attempts = result.get("attempts") or []
    if result.get("verdict") != "pass" or not selected or not attempts:
        raise ValueError("trial_unknown" if result.get("verdict") == "unknown"
                         else "trial_not_verified")
    attempt = attempts[-1]
    if (attempt.get("id") != selected or attempt.get("verdict") != "pass"
            or attempt.get("reason") != "verified"):
        raise ValueError("trial_not_verified")
    model = result.get("last_model") or {}
    if model.get("attempt_id") != selected or not model.get("plan"):
        raise ValueError("model_mismatch")
    return attempt, model["plan"]


def freeze(request):
    """Run the original synthesis once and freeze only its passing result.

    `request` accepts the public task/resources/world shape. Unknown fields,
    invalid values, failed and observation-blind results are rejected instead
    of producing a partial trial.
    """
    if not isinstance(request, dict) or request.keys() - REQUEST_FIELDS:
        raise ValueError("invalid_freeze_request")
    task, parts, environment = inputs(request.get("task"), request.get("resources"),
                                      request.get("world"))
    world = {name: environment[name] for name in WORLD_FIELDS}
    # Re-enter synthesis with canonical parts: the recorded normalized world
    # must be the one this run actually used.
    result = synthesize_body(task, parts, world, output="model")
    attempt, plan = _verified_attempt(result)
    frozen = FrozenTrial(task=result["task"], assembly=attempt["assembly"], plan=plan,
                         world=world, calibration=result["calibration"],
                         metrics=attempt["metrics"], attempt_id=attempt["id"])
    _FROZEN[frozen] = frozen._identity()
    return frozen


def _require_frozen(frozen):
    # Copies, dicts and objects constructed outside freeze() have no registry entry.
    if not isinstance(frozen, FrozenTrial) or frozen not in _FROZEN:
        raise ValueError("invalid_frozen_trial")
    if _FROZEN[frozen] != frozen._identity():
        raise ValueError("invalid_frozen_trial")


def _repeat_task(frozen, mass_g):
    task = dict(frozen._task)
    if mass_g is not None:
        task["mass_g"] = mass_g
    return normalize(dict(task=task))[0]


def _repeat_world(frozen, world):
    merged = dict(frozen._world)
    if world is not None:
        if not isinstance(world, dict) or world.keys() - set(WORLD_FIELDS):
            raise ValueError("invalid_chain_world")
        merged.update(world)
    _, _, environment = normalize(dict(task=frozen._task, world=merged))
    return {name: environment[name] for name in WORLD_FIELDS}


def repeat(frozen, *, mass_g=None, world=None):
    """Replay the frozen assembly and commands against fresh simulated conditions.

    Returns verdict, reason, metrics and both frozen hashes. Only payload mass
    and world fields may change; grip force, endpoints, chain, calibration and
    control timing stay exactly as recorded.
    """
    _require_frozen(frozen)
    task = _repeat_task(frozen, mass_g)
    environment = _repeat_world(frozen, world)
    xml = assemble(task, frozen._assembly, environment)
    hashes = dict(plan_sha256=frozen._plan_sha256, assembly_sha256=frozen._assembly_sha256)
    try:
        frames = execute(xml, frozen._plan)
        observations = [observe(row, environment["blind"]) for row in frames]
        decision = judge(task, observations, require_load=True)
    except ValueError as error:
        # Integration or observation failure is not a physical pass.
        return dict(verdict="unknown", reason=str(error), metrics={}, **hashes)
    return dict(verdict=decision["verdict"], reason=decision["reason"],
                metrics=decision["metrics"], **hashes)
