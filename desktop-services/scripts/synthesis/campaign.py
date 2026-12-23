"""Offline campaign: run the real synthesize_for_view over a UTF-8 JSONL file, in order.

Line:   {"key": "trial-1", "input": {...}, "expect": {...}}. Only key and input are read.
        expect belongs to the checker (WP-21) and never changes a run.
Record: key, line, input_sha256, status, environment, then result or error.
        ok = the tool answered, including domain fail and unknown;
        invalid = the line is not a usable case; error = the run raised.
        A bad line is reported with its line number and never stops the next one.
        input_sha256 is the contract fingerprint of the input exactly as written.
Keys are claimed in file order: a repeated key is invalid and is not run again.
Summaries hold no timestamp and no path, so two independent runs compare byte for byte.
Trace files are written only into an explicit --out directory and only with --traces.
"""
import argparse
from hashlib import sha256
import json
from pathlib import Path
import sys

TOOLCHAIN = Path(__file__).resolve().parents[2] / "toolchain" / "physical-design"
if str(TOOLCHAIN) not in sys.path:
    sys.path.insert(0, str(TOOLCHAIN))

ROW_FIELDS = frozenset(("key", "input", "expect"))
STATUSES = ("ok", "invalid", "error")


def fingerprint(value):
    """Canonical input identity from the collaboration contract."""
    text = json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False)
    return sha256(text.encode("utf-8")).hexdigest()


def environment():
    """Versions of the engine and libraries that decide the numbers."""
    import mujoco
    import numpy

    return {"python": "%d.%d.%d" % sys.version_info[:3],
            "mujoco": mujoco.__version__,
            "numpy": numpy.__version__}


def _attempt(attempt):
    return {"id": attempt["id"],
            "choice": attempt["choice"],
            "verdict": attempt["verdict"],
            "reason": attempt["reason"],
            "metrics": attempt["metrics"],
            "assembly": attempt["assembly"],
            "final_mm": attempt["final_mm"]}


def _summary(result):
    summary = {"scope": result["scope"],
               "task": result["task"],
               "verdict": result["verdict"],
               "reason": result["reason"],
               "selected_id": result["selected_id"],
               "attempts": [_attempt(item) for item in result["attempts"]]}
    for name in ("calibration", "probes"):
        if name in result:
            summary[name] = result[name]
    return summary


def _record(number, key, digest, engine, status, result=None, error=None):
    record = {"key": key,
              "line": number,
              "input_sha256": digest,
              "status": status,
              "environment": engine}
    if error is None:
        record["result"] = result
    else:
        record["error"] = error
    return record


def _check_traces(result, traces):
    """Check the entire pairing before accepting a summary or writing a file."""
    attempts = result["attempts"]
    if not isinstance(traces, list) or len(traces) != len(attempts):
        raise ValueError("trace_attempt_mismatch")
    for index, (attempt, trace) in enumerate(zip(attempts, traces), 1):
        identity = attempt["id"]
        if (not isinstance(identity, str) or len(identity) != 20
                or not set(identity) <= set("0123456789abcdef")
                or trace["id"] != identity or not isinstance(trace["frames"], list)
                or len(trace["frames"]) != attempt["metrics"]["samples"]):
            raise ValueError("trace_attempt_mismatch: attempt %d" % index)


def _write_traces(directory, number, key, traces):
    """One file per attempt, named by line and attempt so a key never becomes a path."""
    directory.mkdir(parents=True, exist_ok=True)
    for index, trace in enumerate(traces, 1):
        name = "line_%04d_attempt_%02d_%s.json" % (number, index, trace["id"])
        payload = {"key": key,
                   "line": number,
                   "attempt": index,
                   "id": trace["id"],
                   "axes": trace["axes"],
                   "frames": trace["frames"]}
        with (directory / name).open("w", encoding="utf-8", newline="\n") as handle:
            handle.write(json.dumps(payload, ensure_ascii=False, allow_nan=False) + "\n")


def _execute(value):
    """Same registry and capture branch as the product worker, not a private copy."""
    from worker import execute

    return execute({"name": "synthesize_body", "input": value, "capture": True})


def _run(number, key, digest, value, engine, trace_dir):
    try:
        envelope = _execute(value)
        result = envelope["result"]
        traces = envelope["traces"]
    except ValueError as error:
        # synthesize_for_view raises ValueError only when it refuses the request, either
        # the envelope or a field, so the tool itself names the reason (invalid_bar_mm).
        return _record(number, key, digest, engine, "invalid", error=str(error))
    except Exception as error:  # One case must never stop the batch; the record keeps the failure.
        return _record(number, key, digest, engine, "error", error="%s: %s" % (type(error).__name__, error))

    try:
        summary = _summary(result)
        _check_traces(summary, traces)
        if trace_dir is not None:
            _write_traces(trace_dir, number, key, traces)
    except (KeyError, TypeError, ValueError, OSError) as error:
        return _record(number, key, digest, engine, "error", error="invalid_evidence: %s" % error)
    return _record(number, key, digest, engine, "ok", result=summary)


def _reject_constant(name):
    raise ValueError("non-finite number: " + name)


def _reject_repeated(pairs):
    """A repeated member hides which value the case meant, so the line is not a case."""
    document = {}
    for name, value in pairs:
        if name in document:
            raise ValueError("duplicate member: " + name)
        document[name] = value
    return document


def _line(number, text, engine, claimed, trace_dir):
    try:
        document = json.loads(text, object_pairs_hook=_reject_repeated, parse_constant=_reject_constant)
    except (ValueError, RecursionError) as error:
        return _record(number, None, None, engine, "invalid", error="invalid_json: %s" % error)
    if not isinstance(document, dict):
        return _record(number, None, None, engine, "invalid", error="invalid_line: expected an object")

    key = document.get("key")
    if not isinstance(key, str) or not key or any("\ud800" <= char <= "\udfff" for char in key):
        key = None
    try:
        digest = fingerprint(document["input"]) if "input" in document else None
    except UnicodeEncodeError:
        return _record(number, key, None, engine, "invalid", error="invalid_json: invalid Unicode")
    except (ValueError, RecursionError) as error:  # An infinite float has no fingerprint.
        return _record(number, key, None, engine, "invalid", error="invalid_json: %s" % error)
    if key is None:
        return _record(number, None, digest, engine, "invalid", error="invalid_key: expected a non-empty string")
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
        return _record(number, key, digest, engine, "invalid", error="invalid_input: expected an object")
    return _run(number, key, digest, document["input"], engine, trace_dir)


def run_cases(rows, emit, trace_dir=None):
    """Run UTF-8 JSONL text rows in order and emit one record per usable line."""
    engine = environment()
    claimed = {}
    target = None if trace_dir is None else Path(trace_dir)
    records = []
    for number, row in enumerate(rows, 1):
        if isinstance(row, bytes):
            try:
                row = row.decode("utf-8-sig" if number == 1 else "utf-8")
            except UnicodeDecodeError as error:
                record = _record(number, None, None, engine, "invalid", error="invalid_utf8: %s" % error)
                records.append(record)
                emit(record)
                continue
        text = row.strip()
        if not text:
            continue
        record = _line(number, text, engine, claimed, target)
        records.append(record)
        emit(record)
    return records


def _digest(record):
    if record["status"] == "ok":
        result = record["result"]
        frames = sum(item["metrics"]["samples"] for item in result["attempts"])
        detail = "%s/%s attempts=%d frames=%d" % (result["verdict"], result["reason"],
                                                  len(result["attempts"]), frames)
    else:
        detail = record["error"]
    return "%4d  %-24s  %-7s  %s" % (record["line"], record["key"] or "-", record["status"], detail)


def _print(line):
    try:
        print(line, flush=True)
    except UnicodeEncodeError:
        print(line.encode("ascii", "backslashreplace").decode("ascii"), flush=True)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--input", required=True, type=Path, help="UTF-8 JSONL file of cases")
    parser.add_argument("--out", type=Path, help="fresh directory for this run's summary and traces")
    parser.add_argument("--traces", action="store_true", help="also write one trace file per attempt")
    args = parser.parse_args(argv)

    if args.traces and args.out is None:
        parser.error("--traces requires --out")
    if not args.input.is_file():
        parser.error("no such input file: %s" % args.input)
    out = args.out
    if out is not None and ((out / "summary.jsonl").exists() or (out / "traces").exists()):
        parser.error("output directory already holds a run: %s" % out)

    summary = None
    if out is not None:
        out.mkdir(parents=True, exist_ok=True)
        summary = (out / "summary.jsonl").open("w", encoding="utf-8", newline="\n")

    def report(record):
        if summary is not None:
            summary.write(json.dumps(record, ensure_ascii=False, allow_nan=False) + "\n")
            summary.flush()
        _print(_digest(record))

    trace_dir = out / "traces" if args.traces else None
    try:
        with args.input.open("rb") as handle:
            records = run_cases(handle, report, trace_dir=trace_dir)
    finally:
        if summary is not None:
            summary.close()

    counts = {status: sum(1 for record in records if record["status"] == status) for status in STATUSES}
    _print("%d cases: %d ok, %d invalid, %d error" % (len(records), counts["ok"], counts["invalid"],
                                                      counts["error"]))
    if out is not None:
        _print("summary: %s" % (out / "summary.jsonl"))
    if trace_dir is not None:
        _print("traces: %s" % trace_dir)

    # A completed batch exits 0 only when every case ran; usage and IO errors exit 2.
    return 0 if records and counts["ok"] == len(records) else 1


if __name__ == "__main__":
    sys.exit(main())
