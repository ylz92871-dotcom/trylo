"""Pure selection over feasible simulated bodies and observable task outcomes."""
from itertools import pairwise
from math import isfinite

from body_spec import GRAVITY

_CONTACT = {"no_grasp", "slip"}
_MISSING = {"missing_observation", "ambiguous", "insufficient_dwell"}


def _geometry(body):
    return body["axes"], body["span_mm"], body["opening_mm"], body["rail_y_mm"]


def _body_key(body):
    return _geometry(body), body["grip_force_n"], body["pad_friction"]


def _task_key(task):
    return (tuple(task["start_mm"]), tuple(task["target_mm"]), task["size_mm"],
            task["mass_g"], task["tray_inner_mm"], task["rim_mm"], task["hold_ms"])


def _margin(body, task):
    # Nominal two-pad support relative to weight. Actual friction is hidden.
    force, friction, mass = body["grip_force_n"], body["pad_friction"], task["mass_g"]
    if not all(type(x) in (int, float) and isfinite(x) and x > 0 for x in (force, friction, mass)):
        raise ValueError("invalid_contact_parameters")
    result = 2 * force * friction / (mass * .001 * GRAVITY)
    if not isfinite(result):
        raise ValueError("invalid_support_ratio")
    return result


def _missed_contact(row):
    return row["reason"] in _CONTACT and row["metrics"].get("contact_samples") == 0


def _contact_failure(row):
    return row["verdict"] == "fail" and row["reason"] in _CONTACT and not _missed_contact(row)


def _evidence(memory):
    # A withdrawn observation cannot be restored by replaying an older copy.
    history, withdrawn, disputed = {}, set(), set()
    for row in memory:
        key = row["id"]
        previous = history.setdefault(key, row)
        if row.get("revoked", False):
            withdrawn.add(key)
        fields = ("task", "body", "verdict", "reason", "metrics", "episode")
        if any(previous.get(field) != row.get(field) for field in fields):
            disputed.add(key)
    return list(history.values()), withdrawn, disputed - withdrawn


def _rules(history):
    # Pair before filtering so a retraction never joins unrelated trials.
    for failed, passed in pairwise(history):
        if not _contact_failure(failed) or passed["verdict"] != "pass":
            continue
        if (failed.get("episode") != passed.get("episode")
                or _task_key(failed["task"]) != _task_key(passed["task"])
                or _geometry(failed["body"]) != _geometry(passed["body"])):
            continue
        lower = _margin(failed["body"], failed["task"])
        upper = _margin(passed["body"], passed["task"])
        if lower < upper:
            yield dict(size_mm=passed["task"]["size_mm"], failed_ratio=lower,
                       recovered_ratio=upper, failure=failed["reason"],
                       source_ids=[failed["id"], passed["id"]])


def _contradicts(rule, row):
    if row["task"]["size_mm"] != rule["size_mm"]:
        return False
    ratio = _margin(row["body"], row["task"])
    if row["verdict"] == "pass":
        return ratio <= rule["failed_ratio"]
    # A higher-support design that still fails is a counterexample to the
    # recommendation. It does not identify the physical cause of that failure.
    return (row["verdict"] == "fail" and row["reason"] not in _MISSING
            and row["reason"] != "wrong_start" and ratio >= rule["recovered_ratio"])


def summarize(memory):
    """Project active advisory rules from chronological observations on each call."""
    history, withdrawn, disputed = _evidence(memory)
    rows = [row for row in history if row["id"] not in withdrawn and row["id"] not in disputed]
    rules, conflicts, revoked_pairs = [], [], []
    for rule in _rules(history):
        if withdrawn.intersection(rule["source_ids"]):
            revoked_pairs.append(rule["source_ids"])
            continue
        if disputed.intersection(rule["source_ids"]):
            continue
        contrary = [row["id"] for row in rows if _contradicts(rule, row)]
        if contrary:
            conflicts.append(dict(rule, counterexample_ids=contrary))
        else:
            rules.append(rule)
    return dict(advisory_only=True, rules=rules, conflicts=conflicts,
                revoked_ids=sorted(withdrawn), revoked_pairs=revoked_pairs,
                disputed_ids=sorted(disputed),
                evidence_ids=[row["id"] for row in rows],
                unknown_ids=[row["id"] for row in rows if row["verdict"] == "unknown"],
                scope="Adjacent contact failure and recovery with unchanged task and geometry. "
                      "Same cube size. Try the observed support ratio (2*pad_friction*force/weight) "
                      "only if the cheapest feasible body is at or below the failed ratio. "
                      "No calibration or authority transfers.")


def _first(choices, memory, task):
    baseline = _margin(choices[0], task)
    relevant = [rule for rule in summarize(memory)["rules"]
                if rule["size_mm"] == task["size_mm"] and baseline <= rule["failed_ratio"]]
    if relevant:
        target = min(rule["recovered_ratio"] for rule in relevant)
        for body in choices:
            if _margin(body, task) >= target:
                return dict(body=dict(body), reason="transfer_contact_recovery")
    return dict(body=dict(choices[0]), reason="lowest_feasible_cost")


def _upgrade(remaining, failed, task):
    # Preserve geometry for an informative comparison. Prefer the least
    # actuator effort, then the higher-friction pad, then existing cost order.
    prior = _margin(failed, task)
    stronger = [body for body in remaining if _margin(body, task) > prior]
    same = [body for body in stronger if _geometry(body) == _geometry(failed)]
    if not same:
        return stronger[0] if stronger else None
    return min(same, key=lambda body: (body["grip_force_n"], -body["pad_friction"]))


def select(candidates, attempts, memory, task):
    """Choose once. The caller owns execution, evidence collection and revocation."""
    tried = set()
    for row in attempts:
        if _task_key(row["task"]) != _task_key(task):
            raise ValueError("attempt_task_mismatch")
        if row["verdict"] == "pass":
            return dict(body=None, reason="already_succeeded")
        if row["verdict"] != "fail" or row["reason"] in _MISSING:
            return dict(body=None, reason="insufficient_evidence")
        if row["reason"] == "wrong_start":
            return dict(body=None, reason="wrong_start")
        tried.add(_body_key(row["body"]))

    remaining = [body for body in candidates if _body_key(body) not in tried]
    if not remaining:
        return dict(body=None, reason="exhausted" if tried else "no_feasible_body")
    if not attempts:
        return _first(remaining, memory, task)

    last = attempts[-1]
    if _missed_contact(last):
        for body in remaining:
            if body["opening_mm"] != last["body"]["opening_mm"]:
                return dict(body=dict(body), reason="change_opening_after_miss")
    if _contact_failure(last):
        next_body = _upgrade(remaining, last["body"], task)
        if next_body is not None:
            return dict(body=dict(next_body), reason="increase_support_after_" + last["reason"])
    # A failed recommendation cannot force a second recommendation in this task.
    return dict(body=dict(remaining[0]), reason="fallback_untried")
