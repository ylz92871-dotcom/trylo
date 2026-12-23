"""Check a batch of body-synthesis experiments: stock, attempts, frames and models.

The checker joins four offline pieces that already exist:

  stock_cases  deterministic inventory cases with declared expectations
  campaign     runs a UTF-8 JSONL batch and writes one record per case
  pose_audit   recomputes every sampled pose from the measured joints
  model_audit  compares a model receipt with an independent capture

It adds the cross-case view: each finding names the case, the attempt and, where
the evidence carries a frame, the sample time. A failure that the case declared
in advance is a pass. Checks that could not be exercised are listed separately;
they never masquerade as success.

Output (all paths relative to --out):

  cases.jsonl        the evaluated case rows, one line per input
  run/summary.jsonl  the campaign records, one line per case
  run/traces/        one trace file per attempt
  summary.json       the machine-readable report
  index.md           a readable index with the same findings

Modes:

  --cases FILE       evaluate this JSONL instead of stock_cases
  --baseline DIR     append the recorded cases in DIR and compare them with
                     their model receipt and a fresh local run
  --recheck DIR      re-evaluate an existing output directory without running
                     the simulator again; recorded baselines are read back from
                     sources.json, freshly audited models are then uncovered

Exit codes: 0 no findings, 1 findings, 2 usage or IO error.
"""
import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import sys

TOOLCHAIN = Path(__file__).resolve().parents[2] / "toolchain" / "physical-design"
SCRIPT = Path(__file__).resolve().parent
for directory in (TOOLCHAIN, SCRIPT):
    if str(directory) not in sys.path:
        sys.path.insert(0, str(directory))

import campaign
import model_audit
import pose_audit
import stock_cases
from body_topology import inputs as normalize_inputs

SCHEMA = "trylo-body-check/1"
MIN_CUT_MM = stock_cases.MIN_CUT_MM
SAMPLE_MS = 10
ID_LENGTH = 20
ID_CHARS = frozenset("0123456789abcdef")
EPSILON = 1e-9
ASSEMBLY_FIELDS = frozenset(("base_mm", "links_mm", "stroke_mm", "grip_force_n",
                             "pad_friction", "opening_mm"))
ATTEMPT_FIELDS = frozenset(("id", "choice", "verdict", "reason", "metrics", "assembly", "final_mm"))
ATTEMPT_CHOICES = frozenset(("minimum_actuators", "change_chain", "increase_grip", "next_untried"))
ATTEMPT_VERDICTS = frozenset(("pass", "fail", "unknown"))
STATUSES = ("ok", "invalid", "error")
TRACE_NAME = "line_%04d_attempt_%02d_%s.json"
RUN_SUMMARY = "summary.jsonl"
SOURCES_FILE = "sources.json"
SOURCES_SCHEMA = "trylo-body-check-sources/1"
TRACES = "traces"
CASE_FILE = "cases.jsonl"


def _number(value):
    return type(value) in (int, float) and value == value and abs(value) != float("inf")


def _mapping(value):
    return value if isinstance(value, dict) else {}


def _list(value):
    return value if isinstance(value, list) else []


def _identity(value):
    return (isinstance(value, str) and len(value) == ID_LENGTH
            and set(value) <= ID_CHARS)


def _relative(path, out):
    """Evidence is always referenced from the report directory, never absolute."""
    try:
        value = os.path.relpath(str(path), str(out))
    except ValueError:
        return str(path)
    return value.replace("\\", "/")


def _frame_evidence(path, frame_ms):
    """Point at the sample inside the trace file, not only at the file."""
    if path and type(frame_ms) is int and frame_ms >= 0:
        return "%s#frames[%d]" % (path, frame_ms // SAMPLE_MS)
    return path


def _issue(check, detail, expected=None, observed=None, attempt=None, frame_ms=None,
           evidence=None):
    return {"check": check, "detail": detail, "expected": expected, "observed": observed,
            "attempt": attempt, "frame_ms": frame_ms, "evidence": evidence}


def _number_list(value, length):
    return (isinstance(value, list) and len(value) == length
            and all(map(_number, value)))


def _close(left, right, tolerance=EPSILON):
    return _number(left) and _number(right) and abs(left - right) <= tolerance


# ---------------------------------------------------------------- rows and runs

def stock_rows():
    """Every stock case, numbered as it will be written to cases.jsonl."""
    rows = []
    for index, case in enumerate(stock_cases.stock_cases(), 1):
        rows.append({"key": case["key"], "line": index, "input": case["input"],
                     "expect": case["expect"], "source": "stock"})
    return rows


def load_cases(path):
    """Read a UTF-8 JSONL case file, keeping the physical line of every case.

    A line that cannot be parsed stays in the list as an error row, so the batch
    runner still reports its number and the remaining cases keep running.
    """
    rows = []
    text = Path(path).read_text(encoding="utf-8")
    for number, line in enumerate(text.splitlines(), 1):
        if not line.strip():
            continue
        try:
            document = json.loads(line)
        except (ValueError, RecursionError) as error:
            rows.append({"key": None, "line": number, "input": None, "expect": None,
                         "source": "cases", "raw": line,
                         "load_error": "invalid_json: %s" % error})
            continue
        if not isinstance(document, dict):
            rows.append({"key": None, "line": number, "input": None, "expect": None,
                         "source": "cases", "raw": line,
                         "load_error": "invalid_line: expected an object"})
            continue
        rows.append({"key": document.get("key"), "line": number,
                     "input": document.get("input"), "expect": document.get("expect"),
                     "source": "cases", "raw": line})
    return rows


def _case_problem(key, check, detail, observed=None):
    """A case that could not even be loaded is still a visible failed case."""
    return {"key": key, "line": None, "source": "baseline", "status": None,
            "verdict": None, "reason": None, "selected_id": None, "attempts": 0,
            "frames": 0, "outcome": "fail", "expected": None, "consumption": [],
            "pose": [], "model": None, "reproduce": None, "traces": [],
            "issues": [_issue(check, detail, observed=observed)],
            "uncovered": [], "not_applicable": []}


def load_baselines(directory):
    """Read the recorded case directory.

    Returns rows that can run, a source map used to compare recordings, and a
    list of cases whose files could not be read at all. A recorded file whose
    hash or index entry disagrees is kept and carries the finding.
    """
    directory = Path(directory)
    index_path = directory / "index.json"
    if not index_path.is_file():
        raise ValueError("no index.json in %s" % directory)
    try:
        index = json.loads(index_path.read_text(encoding="utf-8"))
    except (OSError, ValueError, RecursionError) as error:
        raise ValueError("invalid index.json: %s" % error) from error
    if not isinstance(index, dict):
        raise ValueError("index.json must be an object")

    rows, sources, problems = [], {}, []
    for name, entry in index.items():
        if not isinstance(name, str) or not name or any(char in name for char in "/\\"):
            problems.append(_case_problem(str(name), "baseline.name",
                                          "case name is not a plain file name", name))
            continue
        path = directory / (name + ".json")
        try:
            raw = path.read_bytes()
        except OSError as error:
            problems.append(_case_problem(name, "baseline.load", str(error)))
            continue
        try:
            document = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, ValueError, RecursionError) as error:
            problems.append(_case_problem(name, "baseline.load", "invalid json: %s" % error))
            continue
        if not isinstance(document, dict) or not isinstance(document.get("input"), dict):
            problems.append(_case_problem(name, "baseline.load", "missing input object"))
            continue

        issues = []
        digest = sha256(raw).hexdigest()
        recorded = entry.get("sha256") if isinstance(entry, dict) else None
        if digest != recorded:
            issues.append(_issue("baseline.sha256", "recorded file hash mismatch",
                                 expected=recorded, observed=digest, evidence=name + ".json"))
        if not isinstance(document.get("view"), dict):
            issues.append(_issue("baseline.load", "missing view recording", evidence=name + ".json"))
        rows.append({"key": name, "input": document["input"], "expect": None,
                     "source": "baseline", "line": None, "pre_issues": issues})
        sources[name] = {"document": document, "path": str(path.resolve()),
                         "sha256": digest, "entry": entry if isinstance(entry, dict) else {}}
    return rows, sources, problems


def write_sources(sources, out):
    """Keep enough of each recording for a later --recheck without the run.

    Paths are absolute so a copied campaign can still find its recordings; the
    report only ever prints paths relative to its own directory.
    """
    payload = {"schema": SOURCES_SCHEMA, "baselines": {}}
    for key, value in sorted(sources.items()):
        path = Path(value["path"]).resolve()
        payload["baselines"][key] = {
            "path": str(path),
            "sha256": value.get("sha256") or sha256(path.read_bytes()).hexdigest(),
            "entry": value.get("entry") or {},
        }
    target = Path(out) / SOURCES_FILE
    target.write_text(json.dumps(payload, ensure_ascii=False, indent=1) + "\n",
                      encoding="utf-8", newline="\n")
    return target


def read_sources(out):
    """Read back write_sources. An absent manifest is an older run, not an error."""
    path = Path(out) / SOURCES_FILE
    if not path.is_file():
        return {}
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError, RecursionError) as error:
        raise ValueError("invalid %s: %s" % (SOURCES_FILE, error)) from error
    if not isinstance(payload, dict) or payload.get("schema") != SOURCES_SCHEMA:
        raise ValueError("%s has another schema" % SOURCES_FILE)
    recorded = payload.get("baselines")
    if not isinstance(recorded, dict):
        raise ValueError("%s has no baseline map" % SOURCES_FILE)
    sources = {}
    for key, item in recorded.items():
        if not isinstance(item, dict) or not isinstance(item.get("path"), str):
            raise ValueError("%s entry %r has no path" % (SOURCES_FILE, key))
        source = Path(item["path"])
        try:
            raw = source.read_bytes()
        except OSError as error:
            raise ValueError("cannot read baseline %s: %s" % (key, error)) from error
        digest = sha256(raw).hexdigest()
        if digest != item.get("sha256"):
            raise ValueError("baseline %s changed since the run" % key)
        try:
            document = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, ValueError, RecursionError) as error:
            raise ValueError("invalid baseline %s: %s" % (key, error)) from error
        sources[key] = {"document": document, "path": str(source),
                        "entry": item.get("entry") if isinstance(item.get("entry"), dict) else {}}
    return sources


def _number_rows(rows, start=1):
    """Assign consecutive physical lines to rows that can be written."""
    number = start
    for row in rows:
        row["line"] = number
        number += 1
    return rows


def build_cases(rows, out):
    """Write cases.jsonl at the exact lines the runner will report."""
    out = Path(out)
    lines = [""] * max((row["line"] for row in rows if row.get("line")), default=0)
    for row in rows:
        number = row.get("line")
        if not number:
            continue
        raw = row.get("raw")
        if raw is None:
            payload = {"key": row.get("key"), "input": row.get("input")}
            if row.get("expect") is not None:
                payload["expect"] = row["expect"]
            raw = json.dumps(payload, ensure_ascii=False, allow_nan=False)
        lines[number - 1] = raw
    path = out / CASE_FILE
    path.write_text("\n".join(lines) + "\n", encoding="utf-8", newline="\n")
    return path


def run_batch(lines, run_dir):
    """Run the campaign and write its summary as the batch proceeds."""
    run_dir = Path(run_dir)
    run_dir.mkdir(parents=True, exist_ok=True)
    summary_path = run_dir / RUN_SUMMARY
    with summary_path.open("w", encoding="utf-8", newline="\n") as summary:
        def emit(record):
            summary.write(json.dumps(record, ensure_ascii=False, allow_nan=False) + "\n")
            summary.flush()

        campaign.run_cases(lines, emit, trace_dir=run_dir / TRACES)
    return summary_path


def load_run(run_dir, out):
    """Read a campaign summary. A broken line is a finding, never a crash."""
    run_dir = Path(run_dir)
    path = run_dir / RUN_SUMMARY
    evidence = _relative(path, out)
    records, findings = {}, []
    try:
        text = path.read_text(encoding="utf-8")
    except OSError as error:
        return records, [_issue("records.file", str(error), evidence=evidence)]
    for number, line in enumerate(text.splitlines(), 1):
        if not line.strip():
            continue
        try:
            record = json.loads(line)
        except (ValueError, RecursionError) as error:
            findings.append(_issue("record.json", "invalid record line: %s" % error,
                                   evidence=evidence))
            continue
        if not isinstance(record, dict):
            findings.append(_issue("record.json", "record line is not an object",
                                   evidence=evidence))
            continue
        claimed = record.get("line")
        if type(claimed) is not int or claimed < 1:
            findings.append(_issue("record.line", "record has no usable case line",
                                   observed=claimed, evidence=evidence))
            continue
        if claimed in records:
            findings.append(_issue("record.duplicate_line",
                                   "another record already claimed this case line",
                                   observed=claimed, evidence=evidence))
            continue
        records[claimed] = record
    return records, findings


def _trace_path(run_dir, record, index, identity):
    return Path(run_dir) / TRACES / (TRACE_NAME % (record["line"], index, identity))


def load_traces(run_dir, record, attempts, out):
    """Load one trace per attempt, in attempt order, with evidence paths."""
    traces, paths, issues = [], [], []
    for index, attempt in enumerate(attempts, 1):
        identity = attempt.get("id") if isinstance(attempt, dict) else None
        if not _identity(identity):
            traces.append(None)
            paths.append(None)
            issues.append(_issue("trace.missing", "attempt has no usable identity",
                                 attempt=index, evidence=_relative(run_dir / RUN_SUMMARY, out)))
            continue
        path = _trace_path(run_dir, record, index, identity)
        evidence = _relative(path, out)
        paths.append(evidence)
        try:
            document = json.loads(path.read_text(encoding="utf-8"))
        except OSError:
            traces.append(None)
            issues.append(_issue("trace.missing", "trace file is absent",
                                 attempt=index, evidence=evidence))
            continue
        except (ValueError, RecursionError) as error:
            traces.append(None)
            issues.append(_issue("trace.json", "trace file is not valid json: %s" % error,
                                 attempt=index, evidence=evidence))
            continue
        if not isinstance(document, dict) or not isinstance(document.get("frames"), list):
            traces.append(None)
            issues.append(_issue("trace.meta", "trace has no frames", attempt=index,
                                 evidence=evidence))
            continue
        expected = (record.get("key"), record.get("line"), index, identity)
        observed = (document.get("key"), document.get("line"), document.get("attempt"),
                    document.get("id"))
        if observed != expected:
            issues.append(_issue("trace.meta", "trace envelope disagrees with the summary",
                                 expected=list(expected), observed=list(observed),
                                 attempt=index, evidence=evidence))
        traces.append(document)
    return traces, paths, issues


# ---------------------------------------------------------------- case checks

def _finish(case):
    if case["issues"]:
        case["outcome"] = "fail"
    elif case["uncovered"]:
        case["outcome"] = "uncovered"
    else:
        case["outcome"] = "pass"
    return case


def _case_report(row, record, run_dir, out, source, audit_model_fn, reference_environment,
                 context):
    case = {"key": row.get("key"), "line": row.get("line"),
            "source": row.get("source", "cases"), "status": None, "verdict": None,
            "reason": None, "selected_id": None, "attempts": 0, "frames": 0,
            "outcome": "pass", "expected": row.get("expect"), "consumption": [],
            "pose": [], "model": None, "reproduce": None, "traces": [], "issues": [],
            "uncovered": [], "not_applicable": []}
    case["issues"].extend(row.get("pre_issues") or [])

    if row.get("load_error"):
        case["issues"].append(_issue("cases.line", row["load_error"],
                                     evidence=context["cases"]))
        return _finish(case)
    if not isinstance(row.get("input"), dict):
        case["issues"].append(_issue("cases.input", "case has no input object",
                                     evidence=context["cases"]))
        return _finish(case)
    if record is None:
        case["issues"].append(_issue("record.missing", "the batch produced no record for this case",
                                     evidence=context["records"]))
        return _finish(case)
    case["status"] = record.get("status")

    _check_record(row, record, context, case["issues"])
    _check_environment(record, reference_environment, context, case["issues"])
    _check_expect(row, record, context, case["issues"])

    if record.get("status") == "ok":
        task, parts, error = _normalized(row)
        if error is not None:
            case["issues"].append(_issue("resources.input", "input is not valid for the tool",
                                         observed=error, evidence=context["records"]))
        _check_result(row, record, run_dir, out, task, parts, source, audit_model_fn, case,
                      context)
    return _finish(case)


def _evidence_context(evidence, run_dir, out):
    defaults = {"cases": CASE_FILE,
                "records": _relative(Path(run_dir) / RUN_SUMMARY, out)}
    supplied = evidence or {}
    return {"cases": supplied.get("cases", defaults["cases"]),
            "records": supplied.get("records", defaults["records"])}


def _check_record(row, record, context, issues):
    evidence = context["cases"]
    if record.get("key") != row.get("key"):
        issues.append(_issue("record.key", "record key differs from the case",
                             expected=row.get("key"), observed=record.get("key"),
                             evidence=evidence))
    if record.get("line") != row.get("line"):
        issues.append(_issue("record.line", "record line differs from the case",
                             expected=row.get("line"), observed=record.get("line"),
                             evidence=evidence))
    if record.get("status") not in STATUSES:
        issues.append(_issue("record.status", "unknown record status",
                             observed=record.get("status"), evidence=evidence))
    environment = record.get("environment")
    valid = (isinstance(environment, dict)
             and all(isinstance(environment.get(name), str)
                     for name in ("python", "mujoco", "numpy")))
    if not valid:
        issues.append(_issue("record.environment", "record carries no complete environment",
                             observed=environment, evidence=evidence))
    try:
        digest = campaign.fingerprint(row.get("input"))
    except (ValueError, TypeError, RecursionError):
        issues.append(_issue("record.input_sha256", "input cannot be fingerprinted",
                             evidence=evidence))
        return
    if record.get("input_sha256") != digest:
        issues.append(_issue("record.input_sha256", "record was produced from another input",
                             expected=digest, observed=record.get("input_sha256"),
                             evidence=evidence))


def _check_environment(record, reference, context, issues):
    if not isinstance(reference, dict) or not isinstance(record.get("environment"), dict):
        return
    for name in ("python", "mujoco", "numpy"):
        if record["environment"].get(name) != reference.get(name):
            issues.append(_issue("environment.consistency",
                                 "record was produced by a different engine",
                                 expected=reference.get(name),
                                 observed=record["environment"].get(name),
                                 evidence=context["records"]))
            return


def _normalized(row):
    value = row["input"]
    try:
        task, parts, _environment = normalize_inputs(value.get("task"), value.get("resources"),
                                                     value.get("world"))
    except (ValueError, TypeError, KeyError, AttributeError) as error:
        return None, None, str(error) or type(error).__name__
    return task, parts, None


def _check_expect(row, record, context, issues):
    expect = row.get("expect")
    evidence = context["records"]
    if expect is None:
        if record.get("status") != "ok":
            issues.append(_issue("record.status", "an undeclared case must run",
                                 expected="ok", observed=record.get("status"),
                                 evidence=evidence))
        return
    if not isinstance(expect, dict):
        issues.append(_issue("expect", "expect must be an object",
                             observed=expect, evidence=evidence))
        return

    if expect.get("status") == "invalid":
        if record.get("status") != "invalid":
            issues.append(_issue("expect.status", "declared refusal did not happen",
                                 expected="invalid", observed=record.get("status"),
                                 evidence=evidence))
        if record.get("error") != expect.get("reason"):
            issues.append(_issue("expect.reason", "refusal code differs from the declaration",
                                 expected=expect.get("reason"), observed=record.get("error"),
                                 evidence=evidence))
        if "result" in record:
            issues.append(_issue("expect.result", "a refused case must not carry a result",
                                 evidence=evidence))
        return

    if record.get("status") != "ok":
        issues.append(_issue("expect.status", "declared run did not produce a result",
                             expected="ok", observed=record.get("status"),
                             evidence=evidence))
        return
    result = record.get("result")
    if not isinstance(result, dict):
        issues.append(_issue("expect.result", "record has no result object", evidence=evidence))
        return
    for field in ("verdict", "reason"):
        if field in expect and result.get(field) != expect[field]:
            issues.append(_issue("expect." + field, "result differs from the declaration",
                                 expected=expect[field], observed=result.get(field),
                                 evidence=evidence))
    for index, attempt in enumerate(_list(result.get("attempts")), 1):
        body = _mapping(attempt.get("assembly"))
        links = body.get("links_mm")
        if not isinstance(links, list):
            continue
        if "max_links" in expect and len(links) > expect["max_links"]:
            issues.append(_issue("expect.max_links", "attempt uses more links than declared",
                                 expected=expect["max_links"], observed=len(links),
                                 attempt=index, evidence=evidence))
        if "links" in expect and len(links) != expect["links"]:
            issues.append(_issue("expect.links", "attempt link count differs from the declaration",
                                 expected=expect["links"], observed=len(links),
                                 attempt=index, evidence=evidence))
        if "min_link_mm" in expect:
            short = next((length for length in links
                          if _number(length) and length < expect["min_link_mm"] - EPSILON), None)
            if short is not None:
                issues.append(_issue("expect.min_link_mm", "a cut is shorter than declared",
                                     expected=expect["min_link_mm"], observed=short,
                                     attempt=index, evidence=evidence))
        if "stroke_mm" in expect and body.get("stroke_mm") != expect["stroke_mm"]:
            issues.append(_issue("expect.stroke_mm", "attempt stroke differs from the declaration",
                                 expected=expect["stroke_mm"], observed=body.get("stroke_mm"),
                                 attempt=index, evidence=evidence))


def _check_result(row, record, run_dir, out, task, parts, source, audit_model_fn, case,
                  context):
    result = record.get("result")
    issues = case["issues"]
    evidence = context["records"]
    if not isinstance(result, dict):
        issues.append(_issue("identity.result", "ok record has no result object",
                             evidence=evidence))
        return

    case["verdict"] = result.get("verdict")
    case["reason"] = result.get("reason")
    case["selected_id"] = result.get("selected_id")
    if result.get("scope") != "simulation":
        issues.append(_issue("identity.scope", "result is not a simulation result",
                             expected="simulation", observed=result.get("scope"),
                             evidence=evidence))
    if task is not None and result.get("task") != task:
        issues.append(_issue("identity.task", "result task is not the normalized input task",
                             expected=task, observed=result.get("task"), evidence=evidence))

    attempts = _list(result.get("attempts"))
    case["attempts"] = len(attempts)
    _check_attempts(attempts, issues, evidence)
    _check_selection(result, attempts, issues, evidence)

    traces, paths, trace_issues = load_traces(run_dir, record, attempts, out)
    case["traces"] = [path for path in paths if path]
    issues.extend(trace_issues)
    total = 0
    for index, attempt in enumerate(attempts):
        metrics = _mapping(attempt.get("metrics")) if isinstance(attempt, dict) else {}
        samples = metrics.get("samples")
        if type(samples) is int and samples > 0:
            total += samples
        trace = traces[index] if index < len(traces) else None
        if trace is not None:
            _check_trace_pair(attempt, trace, index + 1, issues, paths[index])

    _check_resources(parts, attempts, case)
    _check_pose(result, attempts, traces, paths, case)
    source_evidence = _relative(source.get("path"), out) if source is not None else None
    _check_model(row, attempts, source, audit_model_fn, case, source_evidence)
    if source is not None:
        _check_recorded(source, attempts, issues, source_evidence)
        case["reproduce"] = _check_reproduce(source, result, traces, issues, out,
                                             report=not case["issues"])
    case["frames"] = total


def _check_attempts(attempts, issues, evidence):
    seen = set()
    for index, attempt in enumerate(attempts, 1):
        if not isinstance(attempt, dict):
            issues.append(_issue("identity.attempt", "attempt is not an object",
                                 attempt=index, evidence=evidence))
            continue
        missing = sorted(ATTEMPT_FIELDS - set(attempt))
        if missing:
            issues.append(_issue("identity.attempt", "attempt misses fields",
                                 observed=missing, attempt=index, evidence=evidence))
        identity = attempt.get("id")
        if not _identity(identity):
            issues.append(_issue("identity.attempt_id", "attempt id is not 20 lowercase hex",
                                 observed=identity, attempt=index, evidence=evidence))
        elif identity in seen:
            issues.append(_issue("identity.attempt_unique", "attempt id repeats in this case",
                                 observed=identity, attempt=index, evidence=evidence))
        else:
            seen.add(identity)
        if attempt.get("choice") not in ATTEMPT_CHOICES:
            issues.append(_issue("identity.choice", "unknown attempt choice",
                                 observed=attempt.get("choice"), attempt=index,
                                 evidence=evidence))
        if attempt.get("verdict") not in ATTEMPT_VERDICTS:
            issues.append(_issue("identity.verdict", "unknown attempt verdict",
                                 observed=attempt.get("verdict"), attempt=index,
                                 evidence=evidence))
        if not isinstance(attempt.get("reason"), str) or not attempt.get("reason"):
            issues.append(_issue("identity.reason", "attempt reason is empty",
                                 observed=attempt.get("reason"), attempt=index,
                                 evidence=evidence))
        metrics = attempt.get("metrics")
        if not isinstance(metrics, dict):
            issues.append(_issue("identity.metrics", "attempt metrics are missing",
                                 attempt=index, evidence=evidence))
        else:
            if type(metrics.get("samples")) is not int or metrics["samples"] < 1:
                issues.append(_issue("identity.samples", "sample count is not a positive integer",
                                     observed=metrics.get("samples"), attempt=index,
                                     evidence=evidence))
            if metrics.get("sample_ms") != SAMPLE_MS:
                issues.append(_issue("identity.sample_ms", "sample base is not 10 ms",
                                     expected=SAMPLE_MS, observed=metrics.get("sample_ms"),
                                     attempt=index, evidence=evidence))
        if not _number_list(attempt.get("final_mm"), 3):
            issues.append(_issue("identity.final_mm", "final position is not a Vec3",
                                 observed=attempt.get("final_mm"), attempt=index,
                                 evidence=evidence))
        body = attempt.get("assembly")
        if not isinstance(body, dict) or set(body) != ASSEMBLY_FIELDS:
            issues.append(_issue("resources.assembly", "assembly does not carry exactly the six fields",
                                 observed=sorted(body) if isinstance(body, dict) else body,
                                 attempt=index, evidence=evidence))


def _check_selection(result, attempts, issues, evidence):
    verdict = result.get("verdict")
    selected = result.get("selected_id")
    if verdict == "pass":
        last = attempts[-1] if attempts else None
        if (not isinstance(last, dict) or last.get("verdict") != "pass"
                or last.get("reason") != "verified"):
            issues.append(_issue("identity.selection",
                                 "a pass must end on a verified attempt",
                                 observed=[item.get("reason") for item in attempts
                                           if isinstance(item, dict)], evidence=evidence))
        elif selected != last.get("id"):
            issues.append(_issue("identity.selected_id",
                                 "selection is not the last verified attempt",
                                 expected=last.get("id"), observed=selected,
                                 attempt=len(attempts), evidence=evidence))
    elif verdict in ("fail", "unknown"):
        if selected is not None:
            issues.append(_issue("identity.selected_id",
                                 "a failed or unknown result must select nothing",
                                 expected=None, observed=selected, evidence=evidence))
    else:
        issues.append(_issue("identity.verdict", "unknown result verdict",
                             observed=verdict, evidence=evidence))


def _check_trace_pair(attempt, trace, index, issues, evidence):
    identity = attempt.get("id") if isinstance(attempt, dict) else None
    if trace.get("id") != identity:
        issues.append(_issue("identity.trace_id", "trace does not belong to this attempt",
                             expected=identity, observed=trace.get("id"),
                             attempt=index, evidence=evidence))
    metrics = _mapping(attempt.get("metrics")) if isinstance(attempt, dict) else {}
    frames = _list(trace.get("frames"))
    if metrics.get("samples") != len(frames):
        issues.append(_issue("identity.samples", "sample count differs from the trace",
                             expected=metrics.get("samples"), observed=len(frames),
                             attempt=index, evidence=evidence))
    if not frames:
        return
    last = _mapping(frames[-1]).get("block_mm")
    final = attempt.get("final_mm") if isinstance(attempt, dict) else None
    # The attempt summary carries the observed position, which is rounded to 0.1 mm;
    # the trace keeps the raw simulator position. Compare at the protocol precision.
    rounded = [round(value, 1) for value in last] if _number_list(last, 3) else last
    if final != rounded:
        frame = _mapping(frames[-1]).get("t_ms")
        issues.append(_issue("identity.final_mm", "attempt final position differs from its last frame",
                             expected=final, observed=last, attempt=index,
                             frame_ms=frame if type(frame) is int else None,
                             evidence=_frame_evidence(evidence, frame)))


def _check_resources(parts, attempts, case):
    if not attempts:
        case["not_applicable"].append({"check": "resources", "reason": "no_attempts"})
        return
    if parts is None:
        return
    for index, attempt in enumerate(attempts, 1):
        body = _mapping(attempt.get("assembly")) if isinstance(attempt, dict) else {}
        links = body.get("links_mm")
        stroke = body.get("stroke_mm")
        grip = body.get("grip_force_n")
        total = (sum(links) if isinstance(links, list) and all(map(_number, links)) else None)
        consumption = {"attempt": index, "id": attempt.get("id") if isinstance(attempt, dict) else None,
                       "links_mm": links, "links_total_mm": total,
                       "bar_mm": parts.get("bar_mm"),
                       "bar_remaining_mm": (parts["bar_mm"] - total - stroke
                                            if total is not None and _number(stroke) else None),
                       "hinges": parts.get("hinges"),
                       "hinges_used": len(links) if isinstance(links, list) else None,
                       "stroke_mm": stroke, "stroke_limit_mm": parts.get("stroke_mm"),
                       "grip_force_n": grip, "grip_options_n": parts.get("grip_forces_n")}
        case["consumption"].append(consumption)
        issues = case["issues"]
        if not _number_list(body.get("base_mm"), 2) or not all(
                _close(left, right) for left, right in zip(body["base_mm"], parts["base_mm"])):
            issues.append(_issue("resources.base_mm", "mount point differs from the resource",
                                 expected=parts["base_mm"], observed=body.get("base_mm"),
                                 attempt=index))
        if not isinstance(links, list) or not all(map(_number, links)):
            issues.append(_issue("resources.links_mm", "links are not a list of lengths",
                                 observed=links, attempt=index))
            continue
        if len(links) > parts["hinges"]:
            issues.append(_issue("resources.hinges", "attempt uses more hinges than available",
                                 expected=parts["hinges"], observed=len(links), attempt=index))
        if total + (stroke if _number(stroke) else 0) > parts["bar_mm"] + EPSILON:
            issues.append(_issue("resources.bar_mm", "attempt consumes more bar stock than available",
                                 expected=parts["bar_mm"], observed=total + (stroke or 0),
                                 attempt=index))
        short = next((length for length in links if length < MIN_CUT_MM - EPSILON), None)
        if short is not None:
            issues.append(_issue("resources.min_cut_mm", "cut is shorter than the minimum",
                                 expected=MIN_CUT_MM, observed=short, attempt=index))
        long = next((length for length in links if length > parts["max_link_mm"] + EPSILON), None)
        if long is not None:
            issues.append(_issue("resources.max_link_mm", "cut is longer than the stock allows",
                                 expected=parts["max_link_mm"], observed=long, attempt=index))
        if not _number(stroke) or stroke > parts["stroke_mm"] + EPSILON:
            issues.append(_issue("resources.stroke_mm", "attempt stroke exceeds the resource",
                                 expected=parts["stroke_mm"], observed=stroke, attempt=index))
        options = parts["grip_forces_n"]
        if not _number(grip) or not any(_close(grip, option) for option in options):
            issues.append(_issue("resources.grip_force_n", "attempt grip force is not offered",
                                 expected=options, observed=grip, attempt=index))
        if not _close(body.get("pad_friction"), parts["pad_friction"]):
            issues.append(_issue("resources.pad_friction", "attempt friction differs from the resource",
                                 expected=parts["pad_friction"], observed=body.get("pad_friction"),
                                 attempt=index))
        if not _close(body.get("opening_mm"), parts["opening_mm"]):
            issues.append(_issue("resources.opening_mm", "attempt opening differs from the resource",
                                 expected=parts["opening_mm"], observed=body.get("opening_mm"),
                                 attempt=index))


def _check_pose(result, attempts, traces, paths, case):
    if not attempts:
        case["not_applicable"].append({"check": "pose", "reason": "no_attempts"})
        return
    offset = [0.0, 0.0, 0.0]
    calibration = _mapping(result.get("calibration"))
    if _number_list(calibration.get("offset_mm"), 3):
        offset = [float(value) for value in calibration["offset_mm"]]
    elif calibration:
        case["issues"].append(_issue("pose.offset", "calibration offset is not a Vec3",
                                     observed=calibration.get("offset_mm")))
    else:
        case["uncovered"].append({"check": "pose.offset", "reason": "missing_calibration"})

    for index, attempt in enumerate(attempts, 1):
        if not isinstance(attempt, dict):
            continue
        trace = traces[index - 1] if index - 1 < len(traces) else None
        path = paths[index - 1] if index - 1 < len(paths) else None
        if trace is None:
            case["uncovered"].append({"check": "pose", "reason": "missing_trace"})
            continue
        try:
            audit = pose_audit.audit_pose(attempt.get("assembly"), trace, offset)
        except (ValueError, TypeError, KeyError) as error:
            case["issues"].append(_issue("pose.audit", "pose audit refused the evidence",
                                         observed=str(error), attempt=index, evidence=path))
            continue
        summary = {"attempt": index, "id": attempt.get("id"), "usable": audit["usable"],
                   "samples": audit["samples"], "encoder_max_mm": audit["encoder_max_mm"],
                   "tcp_max_mm": audit["tcp_max_mm"], "wrist_max_deg": audit["wrist_max_deg"],
                   "worst_field": audit["worst_field"], "worst_ms": audit["worst_ms"],
                   "axis_order": audit["axis_order"],
                   "within_tolerance": audit["within_tolerance"]}
        case["pose"].append(summary)
        if not audit["usable"]:
            case["issues"].append(_issue("pose.usable", "frames cannot be recomputed",
                                         observed=audit["reason"], attempt=index, evidence=path))
            continue
        if not audit["axis_order"]:
            case["issues"].append(_issue("pose.axis_order", "trace axes are not the assembly order",
                                         expected=pose_audit.axis_names(attempt.get("assembly")),
                                         observed=trace.get("axes"), attempt=index, evidence=path))
        metrics = _mapping(attempt.get("metrics"))
        if metrics.get("samples") != audit["samples"]:
            case["issues"].append(_issue("pose.samples", "audited frame count differs from metrics",
                                         expected=metrics.get("samples"), observed=audit["samples"],
                                         attempt=index, evidence=path))
        if audit["first_ms"] != 0:
            case["issues"].append(_issue("pose.first_ms", "trace does not start at zero",
                                         expected=0, observed=audit["first_ms"],
                                         attempt=index, evidence=path))
        expected_last = (audit["samples"] - 1) * SAMPLE_MS
        if audit["last_ms"] != expected_last:
            case["issues"].append(_issue("pose.last_ms", "trace does not end on the 10 ms grid",
                                         expected=expected_last, observed=audit["last_ms"],
                                         attempt=index, evidence=path))
        tolerance = pose_audit.TOLERANCE_MM
        if audit["encoder_max_mm"] is not None and audit["encoder_max_mm"] > tolerance:
            case["issues"].append(_issue("pose.encoder_mm", "measured encoder pose disagrees with FK",
                                         expected="<=%.6g" % tolerance,
                                         observed=audit["encoder_max_mm"],
                                         attempt=index, frame_ms=audit["encoder_worst_ms"],
                                         evidence=_frame_evidence(path, audit["encoder_worst_ms"])))
        if audit["tcp_max_mm"] is not None and audit["tcp_max_mm"] > tolerance:
            case["issues"].append(_issue("pose.tcp_mm", "measured tool pose disagrees with FK",
                                         expected="<=%.6g" % tolerance,
                                         observed=audit["tcp_max_mm"],
                                         attempt=index, frame_ms=audit["tcp_worst_ms"],
                                         evidence=_frame_evidence(path, audit["tcp_worst_ms"])))
        if audit["wrist_max_deg"] is not None and audit["wrist_max_deg"] > pose_audit.TOLERANCE_DEG:
            case["issues"].append(_issue("pose.wrist_deg", "wrist heading disagrees with FK",
                                         expected="<=%.6g" % pose_audit.TOLERANCE_DEG,
                                         observed=audit["wrist_max_deg"],
                                         attempt=index, frame_ms=audit["wrist_worst_ms"],
                                         evidence=_frame_evidence(path, audit["wrist_worst_ms"])))


def _check_model(row, attempts, source, audit_model_fn, case, source_evidence):
    if source is not None:
        document = source.get("document") or {}
        mcp, view = document.get("mcp"), document.get("view")
        if not isinstance(mcp, dict) or not isinstance(view, dict):
            case["uncovered"].append({"check": "model", "reason": "missing_recording"})
            return
        try:
            report = model_audit.compare_runs(mcp, view)
        except (ValueError, TypeError, KeyError, IndexError) as error:
            case["issues"].append(_issue("model.error", "model comparison refused the recording",
                                         observed=str(error), evidence=source_evidence))
            return
        _collect_model(report, attempts, case, evidence=source_evidence, kind="recorded")
        return

    if not attempts:
        case["not_applicable"].append({"check": "model", "reason": "no_attempts"})
        return
    if audit_model_fn is None:
        case["uncovered"].append({"check": "model", "reason": "not_audited"})
        return
    try:
        report = audit_model_fn(row["input"])
    except Exception as error:  # One case must never stop the batch; keep the failure named.
        case["issues"].append(_issue("model.error", "model audit raised",
                                     observed="%s: %s" % (type(error).__name__, error)))
        return
    _collect_model(report, attempts, case, evidence=None, kind="fresh")


def _collect_model(report, attempts, case, evidence, kind):
    if not isinstance(report, dict):
        case["issues"].append(_issue("model.report", "model audit returned no report",
                                     evidence=evidence))
        return
    issues = _list(report.get("issues"))
    case["model"] = {"kind": kind, "comparable": report.get("comparable"),
                     "attempt_id": report.get("attempt_id"), "issues": len(issues)}
    expected_id = attempts[-1].get("id") if attempts and isinstance(attempts[-1], dict) else None
    if report.get("attempt_id") != expected_id:
        case["issues"].append(_issue("model.attempt_id", "model names another attempt",
                                     expected=expected_id, observed=report.get("attempt_id"),
                                     attempt=len(attempts), evidence=evidence))
    if attempts and report.get("comparable") is not True:
        case["issues"].append(_issue("model.comparable", "model and capture are not comparable",
                                     expected=True, observed=report.get("comparable"),
                                     evidence=evidence))
    for item in issues:
        if not isinstance(item, dict):
            continue
        field = item.get("field")
        check = "model." + (field if isinstance(field, str) and field else "unknown")
        attempt, frame_ms = _locate(field)
        case["issues"].append(_issue(check, item.get("detail", "model receipt mismatch"),
                                     expected=item.get("expected"),
                                     observed=item.get("observed"),
                                     attempt=attempt, frame_ms=frame_ms, evidence=evidence))


def _locate(field):
    """Map a model-audit field path to the attempt and sample time it names."""
    if not isinstance(field, str):
        return None, None
    attempt = frame = None
    found = re.search(r"(?:traces|attempts)\[(\d+)\]", field)
    if found:
        attempt = int(found.group(1)) + 1
    found = re.search(r"frames\[(\d+)\]", field)
    if found:
        frame = int(found.group(1)) * SAMPLE_MS
    return attempt, frame


def _check_recorded(source, attempts, issues, evidence):
    """The recorded model receipt and view must describe the same run."""
    document = source.get("document") or {}
    entry = source.get("entry") or {}
    view = _mapping(document.get("view"))
    if not isinstance(view.get("result"), dict):
        return
    recorded = view["result"]
    mcp = document.get("mcp")
    if isinstance(mcp, dict) and "last_model" in mcp and not attempts:
        issues.append(_issue("model.last_model", "recorded model exists without any attempt",
                             evidence=evidence))
    recorded_attempts = _list(recorded.get("attempts"))
    if entry:
        if entry.get("verdict") != recorded.get("verdict"):
            issues.append(_issue("baseline.index.verdict", "index verdict differs from the recording",
                                 expected=entry.get("verdict"), observed=recorded.get("verdict"),
                                 evidence=evidence))
        if entry.get("reason") != recorded.get("reason"):
            issues.append(_issue("baseline.index.reason", "index reason differs from the recording",
                                 expected=entry.get("reason"), observed=recorded.get("reason"),
                                 evidence=evidence))
        listed = _list(entry.get("attempts"))
        if len(listed) != len(recorded_attempts):
            issues.append(_issue("baseline.index.attempts", "index attempt count differs",
                                 expected=len(listed), observed=len(recorded_attempts),
                                 evidence=evidence))
        for index, (left, right) in enumerate(zip(listed, recorded_attempts), 1):
            if not isinstance(left, dict):
                continue
            body = _mapping(right.get("assembly"))
            pairs = (("id", right.get("id")), ("choice", right.get("choice")),
                     ("reason", right.get("reason")), ("links", body.get("links_mm")),
                     ("frames", _mapping(right.get("metrics")).get("samples")))
            for name, value in pairs:
                if left.get(name) != value:
                    issues.append(_issue("baseline.index.attempts[%d].%s" % (index, name),
                                         "index entry differs from the recording",
                                         expected=left.get(name), observed=value,
                                         attempt=index, evidence=evidence))


def _check_reproduce(source, result, traces, issues, out, report=True):
    """A fresh run must reproduce the recorded view without a tolerance.

    When the direct checks already named a root cause, the same drift is not
    repeated as a second finding; a recording that drifts on its own still is.
    """
    document = source.get("document") or {}
    view = _mapping(document.get("view"))
    recorded = view.get("result")
    if not isinstance(recorded, dict):
        return None
    target = issues if report else []
    start = len(target)
    evidence = _relative(source.get("path"), out)
    # Bound one case's list: the first concrete leaf already locates the regression.
    for path, expected, observed in _differences(recorded, result)[:20]:
        attempt, _frame = _locate(path)
        target.append(_issue("reproduce." + path, "fresh result differs from the recording",
                             expected=expected, observed=observed, attempt=attempt,
                             evidence=evidence))

    recorded_traces = _list(view.get("traces"))
    if len(recorded_traces) != len(traces):
        target.append(_issue("reproduce.traces", "fresh run has another trace count",
                             expected=len(recorded_traces), observed=len(traces),
                             evidence=evidence))
    for index, (expected, observed) in enumerate(zip(recorded_traces, traces)):
        attempt = index + 1
        if not isinstance(expected, dict) or not isinstance(observed, dict):
            continue
        if expected.get("id") != observed.get("id"):
            target.append(_issue("reproduce.traces[%d].id" % index,
                                 "fresh trace id differs from the recording",
                                 expected=expected.get("id"), observed=observed.get("id"),
                                 attempt=attempt, evidence=evidence))
        if expected.get("axes") != observed.get("axes"):
            target.append(_issue("reproduce.traces[%d].axes" % index,
                                 "fresh axes differ from the recording",
                                 expected=expected.get("axes"), observed=observed.get("axes"),
                                 attempt=attempt, evidence=evidence))
        left, right = _list(expected.get("frames")), _list(observed.get("frames"))
        if len(left) != len(right):
            target.append(_issue("reproduce.traces[%d].frames" % index,
                                 "fresh frame count differs from the recording",
                                 expected=len(left), observed=len(right), attempt=attempt,
                                 evidence=evidence))
            continue
        differing = [offset for offset, (a, b) in enumerate(zip(left, right)) if a != b]
        if not differing:
            continue
        offset = differing[0]
        found = _differences(left[offset], right[offset])
        path, expected_value, observed_value = found[0] if found else ("frames", None, None)
        frame_ms = _mapping(right[offset]).get("t_ms")
        target.append(_issue("reproduce.traces[%d].frames[%d].%s" % (index, offset, path),
                             "fresh frame differs from the recording (first of %d)"
                             % len(differing),
                             expected=expected_value, observed=observed_value,
                             attempt=attempt,
                             frame_ms=frame_ms if type(frame_ms) is int else offset * SAMPLE_MS,
                             evidence=evidence))

    differences = len(target) - start
    frames = sum(len(_list(item.get("frames"))) for item in recorded_traces
                 if isinstance(item, dict))
    return {"result": "same" if differences == 0 else "different",
            "traces": len(recorded_traces), "frames": frames,
            "differences": differences}


def _differences(expected, observed, path=""):
    """First differing leaf per branch, with a stable path for the report."""
    if isinstance(expected, dict) and isinstance(observed, dict):
        found = []
        for key in sorted(set(expected) | set(observed)):
            if key not in expected or key not in observed:
                found.append(("%s.%s" % (path, key) if path else str(key),
                               expected.get(key), observed.get(key)))
                continue
            found.extend(_differences(expected[key], observed[key],
                                      "%s.%s" % (path, key) if path else str(key)))
        return found
    if isinstance(expected, list) and isinstance(observed, list):
        if len(expected) != len(observed):
            return [(path + ".length" if path else "length", len(expected), len(observed))]
        found = []
        for index, (left, right) in enumerate(zip(expected, observed)):
            found.extend(_differences(left, right, "%s[%d]" % (path, index)))
        return found
    if expected != observed:
        return [(path or "value", expected, observed)]
    return []


# ---------------------------------------------------------------- report

def evaluate(rows, run_dir, out, sources=None, audit_model_fn=None, mode="run",
             evidence=None, problems=None):
    """Evaluate a completed run directory against the case rows.

    rows     order, input and declared expectations; line numbers must match
    run_dir  directory holding summary.jsonl and traces/
    out      report directory, used to make every evidence path relative
    sources  key -> {document, path, entry} for recorded baseline cases
    """
    sources = sources or {}
    records, findings = load_run(run_dir, out)
    environments = [record.get("environment") for record in records.values()
                    if isinstance(record.get("environment"), dict)]
    reference = environments[0] if environments else {}
    context = _evidence_context(evidence, run_dir, out)

    cases = []
    for row in rows:
        record = records.get(row.get("line"))
        try:
            cases.append(_case_report(row, record, Path(run_dir), Path(out), sources.get(row.get("key")),
                                      audit_model_fn, reference, context))
        except Exception as error:  # A defective case must stay local; later cases keep running.
            case = _case_problem(row.get("key"), "case.internal",
                                 "%s: %s" % (type(error).__name__, error))
            case["line"] = row.get("line")
            cases.append(case)
    for case in problems or []:
        cases.append(case)

    used = {row.get("line") for row in rows if row.get("line")}
    for line in sorted(set(records) - used):
        findings.append(_issue("record.unexpected_line", "record has no matching case",
                               observed=line, evidence=context["records"]))

    failures = []
    uncovered = []
    not_applicable = []
    for case in cases:
        for issue in case["issues"]:
            failures.append(dict(issue, case=case["key"], line=case["line"]))
        for item in case["uncovered"]:
            uncovered.append(dict(item, case=case["key"], line=case["line"]))
        for item in case["not_applicable"]:
            not_applicable.append(dict(item, case=case["key"], line=case["line"]))
    for issue in findings:
        failures.append(dict(issue, case=None, line=None))

    counts = {
        "cases": len(cases),
        "passed": sum(1 for case in cases if case["outcome"] == "pass"),
        "failed": sum(1 for case in cases if case["outcome"] == "fail"),
        "batch_failures": sum(1 for issue in failures if issue["case"] is None),
        "uncovered": len(uncovered),
        "uncovered_cases": sum(1 for case in cases if case["outcome"] == "uncovered"),
        "not_applicable": len(not_applicable),
        "issues": len(failures),
        "attempts": sum(case["attempts"] for case in cases),
        "frames": sum(case["frames"] for case in cases),
        "statuses": {name: sum(1 for case in cases if case["status"] == name)
                     for name in STATUSES},
    }
    counts["statuses"]["missing"] = sum(1 for case in cases if case["status"] is None)

    return {"schema": SCHEMA, "mode": mode,
            "environment": reference,
            "sources": {"stock": sum(1 for row in rows if row.get("source") == "stock"),
                        "cases": sum(1 for row in rows if row.get("source") == "cases"),
                        "baselines": sum(1 for row in rows if row.get("source") == "baseline")},
            "evidence": evidence or {"cases": CASE_FILE,
                                     "records": _relative(Path(run_dir) / RUN_SUMMARY, out),
                                     "traces": _relative(Path(run_dir) / TRACES, out),
                                     "baselines": {key: _relative(value.get("path"), out)
                                                   for key, value in sources.items()}},
            "counts": counts, "cases": cases, "failures": failures,
            "uncovered": uncovered, "not_applicable": not_applicable}


def _json_value(value, limit=160):
    try:
        text = json.dumps(value, ensure_ascii=False, allow_nan=False)
    except (TypeError, ValueError):
        text = repr(value)
    return text if len(text) <= limit else text[:limit - 1] + "…"


def _outcome_label(outcome):
    return {"pass": "通过", "fail": "失败", "uncovered": "未覆盖"}.get(outcome, outcome)


def _render_index(report):
    """Readable Chinese index. Every line that names evidence uses a relative path."""
    counts = report["counts"]
    environment = report["environment"] or {}
    lines = ["# 身体合成批量实验核对", ""]
    lines.append("- 模式：%s" % ("复检（未重跑仿真）" if report["mode"] == "recheck" else "实跑"))
    if environment:
        lines.append("- 环境：Python %s · MuJoCo %s · NumPy %s"
                     % (environment.get("python"), environment.get("mujoco"),
                        environment.get("numpy")))
    lines.append("- 案例：%d（通过 %d · 失败 %d · 批次失败 %d · 未覆盖 %d · 不适用项 %d）"
                 % (counts["cases"], counts["passed"], counts["failed"],
                    counts["batch_failures"], counts["uncovered_cases"],
                    counts["not_applicable"]))
    lines.append("- 尝试/帧：%d / %d" % (counts["attempts"], counts["frames"]))
    lines.append("- 证据：`%s` · `%s` · `%s`"
                 % (report["evidence"]["cases"], report["evidence"]["records"],
                    report["evidence"]["traces"]))
    lines.append("")

    lines.append("| 案例 | 来源 | 行 | 状态 | 判定/原因 | 尝试 | 帧 | 位姿最大偏差 mm | 杆料用量 mm | 复现 | 结果 |")
    lines.append("|---|---|---|---|---|---|---|---|---|---|---|")
    for case in report["cases"]:
        posed = [max(item["encoder_max_mm"] or 0, item["tcp_max_mm"] or 0)
                 for item in case["pose"]]
        pose = "%.6g" % max(posed) if posed else "—"
        stock = ", ".join(
            "%s/%s" % (_json_value(item["links_total_mm"]), _json_value(item["bar_mm"]))
            for item in case["consumption"]) if case["consumption"] else "—"
        verdict = ("%s / %s" % (case["verdict"], case["reason"])
                   if case["verdict"] is not None else "—")
        reproduced = case.get("reproduce")
        replay = ("一致" if reproduced["differences"] == 0
                  else "%d 差异" % reproduced["differences"]) if reproduced else "—"
        lines.append("| `%s` | %s | %s | %s | %s | %d | %d | %s | %s | %s | %s |"
                     % (case["key"], case["source"], case["line"] if case["line"] is not None else "—",
                        case["status"] or "—", verdict, case["attempts"], case["frames"],
                        pose, stock or "—", replay, _outcome_label(case["outcome"])))
    lines.append("")

    if report["failures"]:
        lines.append("## 失败（%d）" % len(report["failures"]))
        lines.append("")
        for issue in report["failures"]:
            where = "`%s`" % issue["case"] if issue["case"] is not None else "批次"
            if issue["line"] is not None:
                where += " · 第 %s 行" % issue["line"]
            if issue["attempt"] is not None:
                where += " · 尝试 %s" % issue["attempt"]
            if issue["frame_ms"] is not None:
                where += " · 第 %s ms 帧" % issue["frame_ms"]
            lines.append("### %s · `%s`" % (where, issue["check"]))
            lines.append("")
            lines.append("- %s" % issue["detail"])
            if issue["expected"] is not None or issue["observed"] is not None:
                lines.append("- 期望 `%s`，实测 `%s`"
                             % (_json_value(issue["expected"]), _json_value(issue["observed"])))
            if issue["evidence"]:
                lines.append("- 证据：`%s`" % issue["evidence"])
            lines.append("")
    else:
        lines.append("没有失败项。")
        lines.append("")

    if report["uncovered"]:
        lines.append("## 未覆盖（%d）" % len(report["uncovered"]))
        lines.append("")
        for item in report["uncovered"]:
            lines.append("- `%s` · %s：%s" % (item["case"], item["check"], item["reason"]))
        lines.append("")

    if report["not_applicable"]:
        names = {item["case"] for item in report["not_applicable"]}
        lines.append("## 不适用（%d 项 / %d 案例）"
                     % (len(report["not_applicable"]), len(names)))
        lines.append("")
        grouped = {}
        for item in report["not_applicable"]:
            names = grouped.setdefault(item["reason"], [])
            if item["case"] not in names:
                names.append(item["case"])
        for reason, names in grouped.items():
            lines.append("- %s：%s" % (reason, "、".join("`%s`" % name for name in names)))
        lines.append("")
    return "\n".join(lines).rstrip() + "\n"


def write_report(report, out):
    """Write both reports through a temporary file, so a failure keeps the old ones."""
    out = Path(out)
    out.mkdir(parents=True, exist_ok=True)
    summary = out / "summary.json"
    index = out / "index.md"
    summary_text = json.dumps(report, ensure_ascii=False, indent=1, allow_nan=False) + "\n"
    index_text = _render_index(report)
    for path, text in ((summary, summary_text), (index, index_text)):
        temporary = path.with_name(path.name + ".tmp")
        temporary.write_text(text, encoding="utf-8", newline="\n")
        os.replace(temporary, path)


def _print(text):
    try:
        print(text, flush=True)
    except UnicodeEncodeError:
        print(text.encode("ascii", "backslashreplace").decode("ascii"), flush=True)


def _digest(report, out):
    counts = report["counts"]
    batch = (", %d batch failure(s)" % counts["batch_failures"]
             if counts["batch_failures"] else "")
    _print("%d cases: %d pass, %d fail%s, %d uncovered, %d uncovered checks; "
           "%d attempts, %d frames"
           % (counts["cases"], counts["passed"], counts["failed"], batch,
              counts["uncovered_cases"], counts["uncovered"], counts["attempts"],
              counts["frames"]))
    for issue in report["failures"][:20]:
        _print("  FAIL %-20s %-28s attempt=%s frame=%s" %
               (issue["case"] or "<batch>", issue["check"], issue["attempt"], issue["frame_ms"]))
    if len(report["failures"]) > 20:
        _print("  ... %d more findings" % (len(report["failures"]) - 20))
    _print("summary: %s" % (Path(out) / "summary.json"))
    _print("index:   %s" % (Path(out) / "index.md"))


def main(argv=None):
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--out", required=True, type=Path,
                        help="fresh directory for summary.json, index.md and the run")
    parser.add_argument("--cases", type=Path, help="UTF-8 JSONL cases instead of stock cases")
    parser.add_argument("--baseline", type=Path,
                        help="recorded case directory whose inputs are appended")
    parser.add_argument("--recheck", type=Path,
                        help="existing output directory to re-evaluate without running")
    parser.add_argument("--no-model", action="store_true",
                        help="skip the fresh model audit; it is reported as uncovered")
    args = parser.parse_args(argv)

    out = args.out
    if (out / "summary.json").exists():
        parser.error("output directory already holds a report: %s" % out)
    if args.recheck is not None:
        if args.cases is not None or args.baseline is not None or args.no_model:
            parser.error("--recheck reads the recorded case list and run by itself")
        recheck = args.recheck
        cases_path = recheck / CASE_FILE
        run_dir = recheck / "run"
        if not cases_path.is_file():
            parser.error("no %s in %s" % (CASE_FILE, recheck))
        if not (run_dir / RUN_SUMMARY).is_file():
            parser.error("no run/%s in %s" % (RUN_SUMMARY, recheck))
        try:
            rows = load_cases(cases_path)
        except (OSError, UnicodeDecodeError) as error:
            parser.error("cannot read %s: %s" % (cases_path, error))
        try:
            sources = read_sources(recheck)
        except ValueError as error:
            parser.error(str(error))
        for row in rows:
            if row.get("key") in sources:
                row["source"] = "baseline"
        mode, audit_model_fn, problems = "recheck", None, None
        evidence = {"cases": _relative(cases_path, out),
                    "records": _relative(run_dir / RUN_SUMMARY, out),
                    "traces": _relative(run_dir / TRACES, out),
                    "baselines": {key: _relative(value["path"], out)
                                  for key, value in sources.items()}}
    else:
        if (out / "summary.json").exists() or (out / "run" / RUN_SUMMARY).exists():
            parser.error("output directory already holds a run: %s" % out)
        sources, problems = {}, []
        if args.cases is not None:
            if not args.cases.is_file():
                parser.error("no such case file: %s" % args.cases)
            try:
                rows = load_cases(args.cases)
            except (OSError, UnicodeDecodeError) as error:
                parser.error("cannot read %s: %s" % (args.cases, error))
        else:
            rows = stock_rows()
        if args.baseline is not None:
            try:
                extra, sources, problems = load_baselines(args.baseline)
            except (OSError, ValueError) as error:
                parser.error("cannot read baselines: %s" % error)
            start = max((row["line"] for row in rows if row.get("line")), default=0) + 1
            rows.extend(_number_rows(extra, start))
        out.mkdir(parents=True, exist_ok=True)
        write_sources(sources, out)
        cases_path = build_cases(rows, out)
        lines = cases_path.read_text(encoding="utf-8").splitlines()
        run_dir = out / "run"
        try:
            run_batch(lines, run_dir)
        except Exception as error:  # A broken batch is reported, not turned into a traceback.
            parser.error("batch failed: %s: %s" % (type(error).__name__, error))
        mode = "run"
        audit_model_fn = None if args.no_model else model_audit.audit_model
        evidence = {"cases": _relative(cases_path, out),
                    "records": _relative(run_dir / RUN_SUMMARY, out),
                    "traces": _relative(run_dir / TRACES, out),
                    "baselines": {key: _relative(value.get("path"), out)
                                  for key, value in sources.items()}}

    report = evaluate(rows, run_dir, out, sources=sources, audit_model_fn=audit_model_fn,
                      mode=mode, evidence=evidence, problems=problems)
    write_report(report, out)
    _digest(report, out)
    return 0 if not report["failures"] else 1


if __name__ == "__main__":
    sys.exit(main())
