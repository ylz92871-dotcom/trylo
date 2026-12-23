"""Compare a locked retest with a fresh redesign on one endpoint pair.

Offline only. The source result is frozen with fixed_trial exactly as its
selected attempt recorded it: the locked route changes only payload mass and
the simulated world, never the structure, grip force or control timing. The
fresh route solves the target from scratch. Nothing here writes a learned rule,
a user file or a device command; the comparison only returns evidence.

Decision labels:
  compatible   both routes passed; only this case is compatible, not a rule
  withdraw     the locked plan failed; reuse is withdrawn for this target
  defer        a route returned unknown, so failure cannot be inferred
  reuse_held   the locked plan held while the fresh redesign failed
  incomparable endpoints, inventory or the source verdict made no pair

Row fingerprints, environment versions and the console fallback are shared
with campaign so transfer.jsonl lines compare directly with campaign summaries.
"""
import argparse
from collections import Counter
from copy import deepcopy
import json
from pathlib import Path
import sys

HERE = Path(__file__).resolve().parent
TOOLCHAIN = HERE.parents[1] / "toolchain" / "physical-design"
# -I keeps the script directory off sys.path; the sibling campaign module is
# part of this offline experiment package, not an installed dependency.
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))
if str(TOOLCHAIN) not in sys.path:
    sys.path.insert(0, str(TOOLCHAIN))

import campaign
from body_synthesis import synthesize_body
from body_topology import inputs
from fixed_trial import freeze, repeat

WORLD_FIELDS = ("offset_mm", "friction_scale", "blind")
TASK_FIELDS = ("size_mm", "mass_g", "tray_inner_mm", "rim_mm", "hold_ms",
               "start_mm", "target_mm")
ENDPOINTS = ("start_mm", "target_mm")
ROW_FIELDS = frozenset(("key", "source", "target"))
REQUEST_FIELDS = frozenset(("task", "resources", "world"))
STATUSES = ("ok", "invalid", "error")
VERDICTS = ("pass", "fail", "unknown")

_CLAIMS = {
    "compatible": "compatible_for_this_case",
    "withdraw": "reuse_withdrawn",
    "defer": "deferred",
    "reuse_held": "reuse_held",
    "incomparable": "incomparable",
}
_NOTES = {
    "compatible": "Both routes passed at the target. This is a case result, not a general transfer.",
    "withdraw": "The locked plan failed at the target; reuse is withdrawn for this case.",
    "defer": "A route returned unknown, so no failure or compatibility can be inferred.",
    "reuse_held": "The locked plan held while the fresh redesign failed; that failure is reported separately.",
    "incomparable": "The pair has no comparable target; no comparison route was run.",
}


def _request(value, role):
    """Normalize one public synthesis input; unknown fields are refused."""
    if not isinstance(value, dict) or value.keys() - REQUEST_FIELDS:
        raise ValueError("invalid_" + role)
    task, parts, environment = inputs(value.get("task"), value.get("resources"),
                                      value.get("world"))
    world = {name: environment[name] for name in WORLD_FIELDS}
    return {"task": task, "resources": parts, "world": world}


def _snapshot(value):
    """A caller-owned copy, so later edits cannot rewrite recorded evidence."""
    return {"task": deepcopy(value["task"]),
            "resources": deepcopy(value["resources"]),
            "world": deepcopy(value["world"])}


def _differences(source, target):
    """Only fields that can distinguish the pair, grouped by input section."""
    changed = {"task": {}, "resources": {}, "world": {}}
    for name in TASK_FIELDS:
        if source["task"][name] != target["task"][name]:
            changed["task"][name] = {"source": source["task"][name],
                                     "target": target["task"][name]}
    for name in source["resources"]:
        if source["resources"][name] != target["resources"][name]:
            changed["resources"][name] = {"source": source["resources"][name],
                                          "target": target["resources"][name]}
    for name in WORLD_FIELDS:
        if source["world"][name] != target["world"][name]:
            changed["world"][name] = {"source": source["world"][name],
                                      "target": target["world"][name]}
    return {section: fields for section, fields in changed.items() if fields}


def _ineligibility(source, target):
    """The target may change payload mass and world only; endpoints are fixed."""
    for name in ENDPOINTS:
        if source["task"][name] != target["task"][name]:
            return "endpoint_changed"
    for name in TASK_FIELDS:
        if name in ENDPOINTS or name == "mass_g":
            continue
        if source["task"][name] != target["task"][name]:
            return "task_changed"
    if source["resources"] != target["resources"]:
        return "stock_changed"
    return None


def _event(route, result):
    return {"route": route, "verdict": result["verdict"], "reason": result["reason"]}


def _ineligible(reason, source, target, source_evidence=None, failures=None, unknowns=None):
    evidence = {
        "scope": "offline_simulation_comparison",
        "comparable": False,
        "learning": "not_written",
        "source": source_evidence if source_evidence is not None else _snapshot(source),
        "target": _snapshot(target),
        "differences": _differences(source, target),
        "comparison": "not_run",
        "failures": failures or [],
        "unknowns": unknowns or [],
        "claim": _CLAIMS["incomparable"],
        "note": _NOTES["incomparable"] + " Reason: " + reason + ".",
    }
    return {"eligibility": {"status": "ineligible", "reason": reason},
            "locked": None, "fresh": None, "decision": "incomparable",
            "evidence": evidence}


def _source_evidence(frozen, source):
    return {"task": deepcopy(source["task"]),
            "resources": deepcopy(source["resources"]),
            "world": deepcopy(source["world"]),
            "verdict": "pass",
            "reason": "verified",
            "selected_id": frozen.attempt_id,
            "plan_sha256": frozen.plan_sha256,
            "assembly_sha256": frozen.assembly_sha256,
            "metrics": frozen.metrics,
            "assembly": frozen.assembly}


def _fresh_evidence(result):
    selected = result.get("selected_id")
    assembly = digest = None
    for attempt in result.get("attempts", []):
        if attempt.get("id") == selected:
            assembly = deepcopy(attempt.get("assembly"))
            digest = None if assembly is None else campaign.fingerprint(assembly)
            break
    return {"verdict": result["verdict"],
            "reason": result["reason"],
            "selected_id": selected,
            "assembly": assembly,
            "assembly_sha256": digest,
            "attempts": [deepcopy(campaign._attempt(item))
                         for item in result.get("attempts", [])]}


def _decision(locked, fresh):
    """Map the two verdicts onto the reuse-suitability labels.

    A locked failure always withdraws reuse, even when the fresh route also
    fails: the two failures stay visible in evidence.failures. An unknown
    route never becomes failure evidence, so it defers the decision.
    """
    for name, value in (("locked", locked), ("fresh", fresh)):
        if value not in VERDICTS:
            raise ValueError("invalid_%s_verdict" % name)
    if locked == "fail":
        return "withdraw"
    if locked == "unknown":
        return "defer"
    if fresh == "pass":
        return "compatible"
    if fresh == "unknown":
        return "defer"
    return "reuse_held"


def compare(source, target):
    """Run both routes once and return eligibility, results, decision and evidence.

    The comparison has no cross-call cache: freeze, repeat and the fresh solve
    all run on every call, so row order cannot leak a previous result. Only
    mass_g and world may differ between source and target; everything else is
    checked before any simulation starts.
    """
    src = _request(source, "source")
    dst = _request(target, "target")

    reason = _ineligibility(src, dst)
    if reason is not None:
        return _ineligible(reason, src, dst)

    try:
        frozen = freeze({"task": src["task"], "resources": src["resources"],
                         "world": src["world"]})
    except ValueError as error:
        if str(error) not in ("trial_unknown", "trial_not_verified"):
            raise
        # The source did not pass; one diagnostic solve names its verdict and
        # reason. No comparison route is run for an ineligible pair.
        detail = synthesize_body(src["task"], src["resources"], src["world"])
        source_evidence = dict(_snapshot(src),
                               verdict=detail["verdict"], reason=detail["reason"],
                               selected_id=detail.get("selected_id"),
                               attempts=len(detail.get("attempts", [])))
        event = _event("source", detail)
        failures = [event] if detail["verdict"] == "fail" else []
        unknowns = [event] if detail["verdict"] == "unknown" else []
        return _ineligible("source_not_passed", src, dst, source_evidence,
                           failures, unknowns)

    locked = repeat(frozen, mass_g=dst["task"]["mass_g"], world=dst["world"])
    fresh_result = synthesize_body(dst["task"], dst["resources"], dst["world"])
    fresh = _fresh_evidence(fresh_result)
    decision = _decision(locked["verdict"], fresh["verdict"])

    events = [("locked", locked), ("fresh", fresh)]
    failures = [_event(route, value) for route, value in events
                if value["verdict"] == "fail"]
    unknowns = [_event(route, value) for route, value in events
                if value["verdict"] == "unknown"]

    evidence = {
        "scope": "offline_simulation_comparison",
        "comparable": True,
        "learning": "not_written",
        "source": _source_evidence(frozen, src),
        "target": _snapshot(dst),
        "differences": _differences(src, dst),
        "comparison": "locked_%s_fresh_%s" % (locked["verdict"], fresh["verdict"]),
        "failures": failures,
        "unknowns": unknowns,
        "claim": _CLAIMS[decision],
        "note": _NOTES[decision],
    }
    locked_summary = {"attempt_id": frozen.attempt_id, **locked}
    return {"eligibility": {"status": "eligible", "reason": None},
            "locked": locked_summary, "fresh": fresh,
            "decision": decision, "evidence": evidence}


def _record(number, key, digest, source_digest, target_digest, engine, status,
            result=None, error=None):
    record = {"key": key,
              "line": number,
              "input_sha256": digest,
              "source_sha256": source_digest,
              "target_sha256": target_digest,
              "status": status,
              "environment": engine}
    if error is None:
        record["result"] = result
    else:
        record["error"] = error
    return record


def _safe_fingerprint(value):
    try:
        return campaign.fingerprint(value)
    except (UnicodeEncodeError, ValueError, RecursionError):
        return None


def _line(number, text, engine, claimed):
    try:
        document = json.loads(text, object_pairs_hook=campaign._reject_repeated,
                              parse_constant=campaign._reject_constant)
    except (ValueError, RecursionError) as error:
        return _record(number, None, None, None, None, engine, "invalid",
                       error="invalid_json: %s" % error)
    if not isinstance(document, dict):
        return _record(number, None, None, None, None, engine, "invalid",
                       error="invalid_line: expected an object")

    source = document.get("source")
    target = document.get("target")
    pair = ({"source": source, "target": target}
            if "source" in document and "target" in document else None)
    digest = _safe_fingerprint(pair) if pair is not None else None
    source_digest = _safe_fingerprint(source) if "source" in document else None
    target_digest = _safe_fingerprint(target) if "target" in document else None

    key = document.get("key")
    if not isinstance(key, str) or not key or any("\ud800" <= char <= "\udfff" for char in key):
        key = None
    if key is None:
        return _record(number, None, digest, source_digest, target_digest, engine,
                       "invalid", error="invalid_key: expected a non-empty string")
    if set(document) - ROW_FIELDS:
        return _record(number, key, digest, source_digest, target_digest, engine,
                       "invalid",
                       error="invalid_line: unknown fields %s" % sorted(set(document) - ROW_FIELDS))

    first = claimed.get(key)
    if first is not None:
        return _record(number, key, digest, source_digest, target_digest, engine,
                       "invalid", error="duplicate_key: first used on line %d" % first)
    claimed[key] = number

    for name, value in (("source", source), ("target", target)):
        if name not in document:
            return _record(number, key, digest, source_digest, target_digest, engine,
                           "invalid", error="invalid_%s: missing" % name)
        if not isinstance(value, dict):
            return _record(number, key, digest, source_digest, target_digest, engine,
                           "invalid", error="invalid_%s: expected an object" % name)

    try:
        result = compare(source, target)
    except ValueError as error:
        # A refused input names the field; a domain fail or unknown is a result.
        return _record(number, key, digest, source_digest, target_digest, engine,
                       "invalid", error=str(error))
    except Exception as error:  # One bad pair must never stop the batch.
        return _record(number, key, digest, source_digest, target_digest, engine,
                       "error", error="%s: %s" % (type(error).__name__, error))
    return _record(number, key, digest, source_digest, target_digest, engine,
                   "ok", result=result)


def run_pairs(rows, emit):
    """Run UTF-8 JSONL pair rows in order and emit one record per usable line."""
    engine = campaign.environment()
    claimed = {}
    records = []
    for number, row in enumerate(rows, 1):
        if isinstance(row, bytes):
            try:
                row = row.decode("utf-8-sig" if number == 1 else "utf-8")
            except UnicodeDecodeError as error:
                record = _record(number, None, None, None, None, engine, "invalid",
                                 error="invalid_utf8: %s" % error)
                records.append(record)
                emit(record)
                continue
        text = row.strip()
        if not text:
            continue
        record = _line(number, text, engine, claimed)
        records.append(record)
        emit(record)
    return records


def _show(value):
    if value is None:
        return "-"
    return "%s/%s" % (value["verdict"], value["reason"])


def _digest(record):
    if record["status"] == "ok":
        result = record["result"]
        if result["eligibility"]["status"] == "ineligible":
            detail = "incomparable  %s" % result["eligibility"]["reason"]
            source = result["evidence"].get("source") or {}
            if source.get("verdict"):
                detail += "  source=%s/%s" % (source["verdict"], source["reason"])
        else:
            detail = "%-12s locked=%s fresh=%s" % (
                result["decision"], _show(result["locked"]), _show(result["fresh"]))
    else:
        detail = record["error"]
    return "%4d  %-24s  %-7s  %s" % (record["line"], record["key"] or "-",
                                      record["status"], detail)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--input", required=True, type=Path,
                        help="UTF-8 JSONL file of source/target pairs")
    parser.add_argument("--out", type=Path,
                        help="fresh directory for this run's transfer.jsonl")
    args = parser.parse_args(argv)

    if not args.input.is_file():
        parser.error("no such input file: %s" % args.input)
    out = args.out
    if out is not None and (out / "transfer.jsonl").exists():
        parser.error("output directory already holds a run: %s" % out)

    summary = None
    if out is not None:
        out.mkdir(parents=True, exist_ok=True)
        summary = (out / "transfer.jsonl").open("w", encoding="utf-8", newline="\n")

    def report(record):
        if summary is not None:
            summary.write(json.dumps(record, ensure_ascii=False, allow_nan=False) + "\n")
            summary.flush()
        campaign._print(_digest(record))

    try:
        with args.input.open("rb") as handle:
            records = run_pairs(handle, report)
    finally:
        if summary is not None:
            summary.close()

    counts = {status: sum(1 for record in records if record["status"] == status)
              for status in STATUSES}
    campaign._print("%d pairs: %d ok, %d invalid, %d error" %
                    (len(records), counts["ok"], counts["invalid"], counts["error"]))
    decisions = Counter(record["result"]["decision"] for record in records
                        if record["status"] == "ok")
    if decisions:
        campaign._print("decisions: " + ", ".join("%s=%d" % item
                                                  for item in sorted(decisions.items())))
    if out is not None:
        campaign._print("transfer: %s" % (out / "transfer.jsonl"))

    # A completed batch exits 0 only when every pair produced a result;
    # usage and IO errors exit 2, refused or broken rows exit 1.
    return 0 if records and counts["ok"] == len(records) else 1


if __name__ == "__main__":
    sys.exit(main())
