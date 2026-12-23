"""Task -> measured tool -> cut and connect -> actuate -> judge -> redesign."""
from hashlib import sha256
from json import dumps
from xml.etree import ElementTree

from body_chain import assemble, execute, probe
from body_model import judge
from body_observation import observe
from body_recut import recut
from body_topology import inputs, stock_search


def _choose(options, previous):
    if previous is None:
        return 0, "minimum_actuators"
    old = previous["assembly"]

    def same_chain(body):
        return (old["links_mm"], old["stroke_mm"]) == (body["links_mm"], body["stroke_mm"])

    for i, (body, _) in enumerate(options):
        if previous["reason"] in ("slip", "no_grasp"):
            if same_chain(body) and body["grip_force_n"] > old["grip_force_n"]:
                return i, "increase_grip"
        elif not same_chain(body):
            return i, "change_chain"
    # Change one variable at a time if the same clamp is still available.
    for i, (body, _) in enumerate(options):
        if not same_chain(body) and body["grip_force_n"] == old["grip_force_n"]:
            return i, "change_chain"
    return 0, "next_untried"


def synthesize_body(task, resources=None, world=None, output="summary"):
    return _search(task, resources, world, output, None)


def synthesize_for_view(request):
    """Private desktop envelope. MCP can request a model but never dense observations."""
    if not isinstance(request, dict) or request.keys() - {"task", "resources", "world"}:
        raise ValueError("invalid_synthesis_request")
    traces = []
    result = _search(request.get("task"), request.get("resources"), request.get("world"), "summary", traces)
    return dict(result=result, traces=traces)


def _search(task, resources, world, output, traces):
    if output not in ("model", "summary"):
        raise ValueError("invalid_output")
    task, parts, environment = inputs(task, resources, world)
    attempts = []
    result = dict(scope="simulation", task=task, attempts=attempts, selected_id=None)
    if not parts["grip_forces_n"]:
        return dict(result, verdict="fail", reason="missing_grip_forces_n")
    try:
        calibration, probes = probe(task, parts, environment)
        result.update(calibration=calibration, probes=probes)
        issue, options = stock_search(task, parts, calibration)
        if issue:
            return dict(result, verdict="fail", reason=issue)
        # Keep baseline candidates ahead of experimental cuts. An ambiguous
        # redesign must not suppress an already available stock solution.
        deferred = []
        while options or deferred:
            if not options:
                failed, motion = deferred.pop()
                revised = recut(task, parts, calibration, failed, motion)
                if not revised:
                    continue
                options.append(revised)
            index, choice = _choose(options, attempts[-1] if attempts else None)
            body, plan = options.pop(index)
            xml = assemble(task, body, environment)
            frames = execute(xml, plan, capture=traces is not None)
            observations = [observe(row, environment["blind"]) for row in frames]
            decision = judge(task, observations, require_load=True)
            fingerprint = dumps([task, body, xml, plan, observations], sort_keys=True, allow_nan=False)
            identity = sha256(fingerprint.encode()).hexdigest()[:20]
            attempts.append(dict(decision, id=identity, choice=choice, assembly=body,
                                 final_mm=observations[-1]["block_mm"]))
            if traces is not None:
                axes = [actuator.attrib["name"] for actuator in ElementTree.fromstring(xml).find("actuator")]
                traces.append(dict(id=identity, axes=axes, frames=frames))
            if output == "model":
                result["last_model"] = dict(xml=xml, plan=plan, attempt_id=identity,
                                            keyframe="start", timestep_ms=1, sample_ms=10,
                                            control="MJCF actuator order, radians and metres, quintic rest-to-rest")
            if decision["verdict"] == "pass":
                result["selected_id"] = identity
            if decision["verdict"] != "fail":
                return dict(result, verdict=decision["verdict"], reason=decision["reason"])
            if decision["reason"] == "slip" and len(body["links_mm"]) > 1:
                deferred.append((attempts[-1], plan))
    except ValueError as error:
        return dict(result, verdict="unknown", reason=str(error))
    return dict(result, verdict="fail", reason="exhausted")
