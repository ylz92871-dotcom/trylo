"""One-factor stress matrix over a frozen, verified chain and its final commands.

A case is a normal synthesis request plus a `variants` array. The original
condition is replayed first and must still verify. Each variant changes exactly
one of payload mass, friction scale, tool offset or blind observation. The frozen
assembly, control plan and grip force are never re-planned; both hashes must
match the baseline. Out-of-range values are recorded as invalid rows, never as
physical failures.
"""
import argparse
import json
from math import isfinite
from pathlib import Path
import sys

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import campaign
import fixed_trial

ROW_FIELDS = frozenset(("key", "input", "variants"))
VARIANT_FIELDS = frozenset(("key", "mass_g", "world"))
WORLD_FACTORS = ("friction_scale", "offset_mm", "blind")
STATUSES = ("ok", "invalid", "error")


def environment():
    """Record the engine versions that decide the numbers."""
    return campaign.environment()


def _key(value):
    if not isinstance(value, str) or not value:
        return None
    if any("\ud800" <= char <= "\udfff" for char in value):
        return None
    return value


def _reject_constant(name):
    raise ValueError("non-finite number: " + name)


def _reject_repeated(pairs):
    """A repeated member hides which value the variant meant, so it is not a case."""
    document = {}
    for name, value in pairs:
        if name in document:
            raise ValueError("duplicate member: " + name)
        document[name] = value
    return document


def _variant_specs(variants):
    """Validate the matrix shape before any simulation starts.

    A malformed variant rejects the whole case; a well-formed value outside the
    simulator domain is rejected later by fixed_trial and kept as an invalid row.
    """
    if not isinstance(variants, list):
        raise ValueError("expected an array")
    specs, keys = [], set()
    for index, item in enumerate(variants, 1):
        if not isinstance(item, dict):
            raise ValueError("variant %d: expected an object" % index)
        unknown = set(item) - VARIANT_FIELDS
        if unknown:
            raise ValueError("variant %d: unknown fields %s" % (index, sorted(unknown)))
        key = _key(item.get("key"))
        if key is None:
            raise ValueError("variant %d: invalid_key" % index)
        if key in keys:
            raise ValueError("variant %d: duplicate_key %s" % (index, key))
        keys.add(key)
        if ("mass_g" in item) == ("world" in item):
            raise ValueError("variant %d: expected exactly one factor" % index)
        if "mass_g" in item:
            specs.append(dict(key=key, factor="mass_g", after=item["mass_g"]))
            continue
        world = item["world"]
        if not isinstance(world, dict):
            raise ValueError("variant %d: invalid_world" % index)
        if len(world) != 1:
            raise ValueError("variant %d: expected exactly one world factor" % index)
        factor, after = next(iter(world.items()))
        if factor not in WORLD_FACTORS:
            raise ValueError("variant %d: unsupported factor %s" % (index, factor))
        specs.append(dict(key=key, factor=factor, after=after))
    return specs


def _before(factor, frozen):
    if factor == "mass_g":
        return frozen.task["mass_g"]
    if factor == "blind":
        return frozen.world["blind"]
    if factor == "offset_mm":
        return list(frozen.world["offset_mm"])
    return frozen.world["friction_scale"]


def _repeat_args(spec):
    if spec["factor"] == "mass_g":
        return {"mass_g": spec["after"]}
    return {"world": {spec["factor"]: spec["after"]}}


def _describe(error):
    return "%s: %s" % (type(error).__name__, error)


def _shown(value):
    """Keep a non-finite requested value visible without emitting invalid JSON."""
    if isinstance(value, float) and not isfinite(value):
        return "inf" if value > 0 else "-inf" if value < 0 else "nan"
    if isinstance(value, list):
        return [_shown(item) for item in value]
    if isinstance(value, dict):
        return {name: _shown(item) for name, item in value.items()}
    return value


def _require_hashes(result, baseline):
    for name in ("plan_sha256", "assembly_sha256"):
        if result.get(name) != baseline[name]:
            raise RuntimeError(name + "_mismatch")


def _failure(result):
    """The earliest failure event the judge recorded, with the event that dates it.

    A pass has no failure time. Missing observation dates the gap by its sample
    index; slip uses the first unloaded sample; contact loss without an explicit
    unload event falls back to the last observed touch. Reasons without a
    sampled event keep null rather than inventing a time.
    """
    if result["verdict"] == "pass":
        return dict(failure_ms=None, failure_basis=None)
    metrics = result["metrics"] or {}
    for name, basis in (("unloaded_at_ms", "unloaded"), ("unsupported_at_ms", "unsupported")):
        value = metrics.get(name)
        if type(value) in (int, float) and isfinite(value):
            return dict(failure_ms=value, failure_basis=basis)
    index = metrics.get("missing_index")
    if type(index) is int and index >= 0 and result["reason"] == "missing_observation":
        sample = metrics.get("sample_ms")
        if type(sample) not in (int, float) or not isfinite(sample) or sample <= 0:
            sample = 10
        return dict(failure_ms=index * sample, failure_basis="missing_observation")
    if result["verdict"] == "fail" and result["reason"] in ("slip", "no_grasp"):
        value = metrics.get("last_touch_ms")
        if type(value) in (int, float) and isfinite(value):
            return dict(failure_ms=value, failure_basis="last_touch")
    return dict(failure_ms=None, failure_basis=None)


def _baseline_entry(frozen, result):
    return dict(attempt_id=frozen.attempt_id,
                verdict=result["verdict"], reason=result["reason"],
                metrics=result["metrics"],
                plan_sha256=result["plan_sha256"],
                assembly_sha256=result["assembly_sha256"],
                task=frozen.task, assembly=frozen.assembly,
                calibration=frozen.calibration, world=frozen.world)


def _variant_entry(spec, frozen, baseline):
    entry = dict(key=spec["key"], factor=spec["factor"],
                 before=_before(spec["factor"], frozen), after=_shown(spec["after"]))
    # fixed_trial.repeat uses mass_g=None as "unchanged"; a null mass is not a value.
    if spec["factor"] == "mass_g" and spec["after"] is None:
        entry.update(status="invalid", reason="invalid_mass_g")
        return entry
    try:
        result = fixed_trial.repeat(frozen, **_repeat_args(spec))
    except ValueError as error:
        # fixed_trial validates mass and world at its boundary; the value was
        # outside the simulator domain, so it is not a physical failure.
        entry.update(status="invalid", reason=str(error))
        return entry
    except Exception as error:  # One broken row must not stop the remaining matrix.
        entry.update(status="error", reason=_describe(error))
        return entry

    try:
        _require_hashes(result, baseline)
    except RuntimeError as error:
        entry.update(status="error", reason=str(error),
                     plan_sha256=result.get("plan_sha256"),
                     assembly_sha256=result.get("assembly_sha256"))
        return entry
    entry.update(status="ok", verdict=result["verdict"], reason=result["reason"],
                 metrics=result["metrics"],
                 plan_sha256=result["plan_sha256"],
                 assembly_sha256=result["assembly_sha256"],
                 grip_force_n=frozen.assembly["grip_force_n"])
    entry.update(_failure(result))
    return entry


def _totals(entries):
    counts = {name: 0 for name in ("pass", "fail", "unknown", "invalid", "error")}
    for entry in entries:
        if entry["status"] == "ok":
            counts[entry["verdict"]] += 1
        else:
            counts[entry["status"]] += 1
    counts["measured"] = counts["pass"] + counts["fail"] + counts["unknown"]
    return counts


def stress(request, variants):
    """Replay the original condition, then one-factor perturbations of it.

    Returns the verified baseline, one entry per variant and pass/fail/unknown
    totals. A failing or observation-blind request cannot be frozen and raises
    the freeze reason instead of producing a matrix.
    """
    specs = _variant_specs(variants)
    frozen = fixed_trial.freeze(request)
    baseline = fixed_trial.repeat(frozen)
    if baseline["verdict"] != "pass" or baseline["reason"] != "verified":
        raise RuntimeError("baseline_not_reproduced: %s/%s"
                           % (baseline["verdict"], baseline["reason"]))
    _require_hashes(baseline, dict(plan_sha256=frozen.plan_sha256,
                                   assembly_sha256=frozen.assembly_sha256))
    entries = [_variant_entry(spec, frozen, baseline) for spec in specs]
    return dict(scope="simulation", baseline=_baseline_entry(frozen, baseline),
                variants=entries, totals=_totals(entries))


def _record(number, key, digest, engine, status, result=None, error=None):
    record = dict(key=key, line=number, input_sha256=digest, status=status,
                  environment=engine)
    if result is not None:
        record["result"] = result
    if error is not None:
        record["error"] = error
    return record


def _run(number, key, digest, value, variants, engine):
    try:
        result = stress(value, variants)
    except ValueError as error:
        # Refused requests and out-of-domain values never produce a fixed body.
        return _record(number, key, digest, engine, "invalid", error=str(error))
    except RuntimeError as error:
        return _record(number, key, digest, engine, "error", error=str(error))
    except Exception as error:
        return _record(number, key, digest, engine, "error", error=_describe(error))

    broken = [item for item in result["variants"] if item["status"] == "error"]
    if broken:
        return _record(number, key, digest, engine, "error", result=result,
                       error="variant %s: %s" % (broken[0]["key"], broken[0]["reason"]))
    return _record(number, key, digest, engine, "ok", result=result)


def _line(number, text, engine, claimed):
    try:
        document = json.loads(text, object_pairs_hook=_reject_repeated,
                              parse_constant=_reject_constant)
    except (ValueError, RecursionError) as error:
        return _record(number, None, None, engine, "invalid", error="invalid_json: %s" % error)
    if not isinstance(document, dict):
        return _record(number, None, None, engine, "invalid",
                       error="invalid_line: expected an object")

    key = _key(document.get("key"))
    try:
        digest = campaign.fingerprint(document["input"]) if "input" in document else None
    except UnicodeEncodeError:
        return _record(number, key, None, engine, "invalid", error="invalid_json: invalid Unicode")
    except (ValueError, RecursionError) as error:  # An infinite float has no fingerprint.
        return _record(number, key, None, engine, "invalid", error="invalid_json: %s" % error)
    if key is None:
        return _record(number, None, digest, engine, "invalid",
                       error="invalid_key: expected a non-empty string")
    if set(document) - ROW_FIELDS:
        return _record(number, key, digest, engine, "invalid",
                       error="invalid_line: unknown fields %s" % sorted(set(document) - ROW_FIELDS))

    first = claimed.get(key)
    if first is not None:
        return _record(number, key, digest, engine, "invalid",
                       error="duplicate_key: first used on line %d" % first)
    claimed[key] = number

    if "input" not in document:
        return _record(number, key, digest, engine, "invalid", error="invalid_input: missing")
    if not isinstance(document["input"], dict):
        return _record(number, key, digest, engine, "invalid",
                       error="invalid_input: expected an object")
    if "variants" not in document:
        return _record(number, key, digest, engine, "invalid", error="invalid_variants: missing")
    try:
        _variant_specs(document["variants"])
    except ValueError as error:
        return _record(number, key, digest, engine, "invalid",
                       error="invalid_variants: %s" % error)
    return _run(number, key, digest, document["input"], document["variants"], engine)


def run_cases(rows, emit):
    """Run UTF-8 JSONL text rows in order and emit one record per usable line."""
    engine = environment()
    claimed = {}
    records = []
    for number, row in enumerate(rows, 1):
        if isinstance(row, bytes):
            try:
                row = row.decode("utf-8-sig" if number == 1 else "utf-8")
            except UnicodeDecodeError as error:
                record = _record(number, None, None, engine, "invalid",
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


def _digest(record):
    if record["status"] == "ok":
        result = record["result"]
        totals = result["totals"]
        detail = "baseline %s/%s; %d pass, %d fail, %d unknown, %d invalid, %d error" % (
            result["baseline"]["verdict"], result["baseline"]["reason"],
            totals["pass"], totals["fail"], totals["unknown"],
            totals["invalid"], totals["error"])
    else:
        detail = record["error"]
    return "%4d  %-24s  %-7s  %s" % (record["line"], record["key"] or "-",
                                     record["status"], detail)


def _print(line):
    try:
        print(line, flush=True)
    except UnicodeEncodeError:
        print(line.encode("ascii", "backslashreplace").decode("ascii"), flush=True)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--input", required=True, type=Path, help="UTF-8 JSONL file of cases")
    parser.add_argument("--out", type=Path, help="fresh directory for this run's stress.jsonl")
    args = parser.parse_args(argv)

    if not args.input.is_file():
        parser.error("no such input file: %s" % args.input)
    out = args.out
    if out is not None and (out / "stress.jsonl").exists():
        parser.error("output directory already holds a run: %s" % out)

    summary = None
    if out is not None:
        out.mkdir(parents=True, exist_ok=True)
        summary = (out / "stress.jsonl").open("w", encoding="utf-8", newline="\n")

    def report(record):
        if summary is not None:
            summary.write(json.dumps(record, ensure_ascii=False, allow_nan=False) + "\n")
            summary.flush()
        _print(_digest(record))

    try:
        with args.input.open("rb") as handle:
            records = run_cases(handle, report)
    finally:
        if summary is not None:
            summary.close()

    counts = {status: sum(1 for record in records if record["status"] == status)
              for status in STATUSES}
    variants = {name: 0 for name in ("pass", "fail", "unknown", "invalid", "error")}
    for record in records:
        if "result" in record:
            for name in variants:
                variants[name] += record["result"]["totals"][name]
    _print("%d cases: %d ok, %d invalid, %d error; variants: %d pass, %d fail, %d unknown, "
           "%d invalid, %d error" % (len(records), counts["ok"], counts["invalid"],
                                     counts["error"], variants["pass"], variants["fail"],
                                     variants["unknown"], variants["invalid"],
                                     variants["error"]))
    if out is not None:
        _print("stress: %s" % (out / "stress.jsonl"))

    # A completed batch exits 0 only when every case ran; usage and IO errors exit 2.
    return 0 if records and counts["ok"] == len(records) else 1


if __name__ == "__main__":
    sys.exit(main())
