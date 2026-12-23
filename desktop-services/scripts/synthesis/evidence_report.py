"""Join the offline perturbation and reuse reports into one reviewable packet.

Reads the stress.jsonl of WP-19 and the transfer.jsonl of WP-20 and writes CSV plus
Chinese Markdown into --out. The reader follows the collaboration contract: key, line,
input_sha256, status and result or error; a transfer row also carries source_sha256
and target_sha256.

A stress result carries `baseline` (the re-check of the original condition) and
`variants`, one per changed condition: `{key, factor, before, after, status, verdict,
reason, failure_ms, failure_basis, plan_sha256, assembly_sha256}`. A transfer result
carries `eligibility:{status, reason}`, `locked`, `fresh`, `decision` and `evidence`. Each route holds
`verdict`, `reason` and optionally both hashes. The original-condition verdict must
be stated as `baseline`; a case-level verdict is never promoted to one. Line numbers
in the output are the physical lines of the input file.

Nothing here simulates, re-plans, re-freezes or learns. The report only counts the
samples it was given, so its numbers describe this batch and are never evidence of a
long-term learning gain or of real hardware.

Rows are kept instead of silently dropped: a repeated key, a status outside the
contract, a missing side, a missing field or an unreadable line is written with its
line number. A pass rate divides by decided outcomes (pass or fail); `unknown`
means the simulation could not conclude and is not a failure, and a missing value
means the row did not carry it. When nothing was decided the rate is left empty.
"""
import argparse
import csv
import json
from hashlib import sha256
from math import isfinite
from pathlib import Path
import re
import sys

STATUSES = ("ok", "invalid", "error")
VERDICTS = ("pass", "fail", "unknown")
FINGERPRINT = re.compile(r"[0-9a-f]{64}\Z")
CSV_FILES = ("summary.csv", "pairings.csv", "stress.csv", "transfer.csv", "join.csv")
MARKDOWN = "report.md"

# A text cell beginning with one of these is run as a formula by spreadsheet
# programs, so CSV output prefixes it with an apostrophe. Numeric cells are
# written as numbers and never need the prefix.
FORMULA_START = ("=", "+", "-", "@", "\t", "\r")

PAIRINGS = (
    ("compatible", "本例兼容"),
    ("withdrawn", "锁定失败、从头求解通过"),
    ("reuse_holds", "复用成立、重求失败"),
    ("both_fail", "两路均失败"),
    ("held", "至少一侧观测不足"),
    ("locked_missing", "缺少锁定侧"),
    ("fresh_missing", "缺少从头侧"),
    ("both_missing", "两侧均缺失"),
    ("ineligible", "不可比（不满足条件）"),
    ("unknown_eligibility", "不可比（资格未知）"),
    ("unusable", "行不可用"),
)


def fingerprint(value):
    """Contract identity of one JSON value, as written to input_sha256."""
    text = json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False,
                      allow_nan=False)
    return sha256(text.encode("utf-8")).hexdigest()


def _reject_constant(name):
    raise ValueError("non-finite number: " + name)


def _finite_float(token):
    value = float(token)
    if not isfinite(value):
        _reject_constant(token)
    return value


def _valid_key(value):
    return (isinstance(value, str) and bool(value)
            and not any("\ud800" <= char <= "\udfff" for char in value))


def _valid_fingerprint(value):
    return isinstance(value, str) and bool(FINGERPRINT.match(value))


def _text(value):
    """One cell as plain text; structures stay compact JSON."""
    if value is None:
        return ""
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (int, float)):
        return repr(value)
    if isinstance(value, (list, dict)):
        return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
    # A lone surrogate is legal JSON but cannot be encoded as UTF-8 text.
    text = str(value).encode("utf-8", "replace").decode("utf-8")
    return " ".join(text.replace("\t", " ").splitlines())


def _csv_cell(value):
    """Text for a CSV cell that a spreadsheet must not evaluate."""
    text = _text(value)
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        # A number is data, not a formula, even when it is negative.
        return text
    stripped = text.lstrip()
    if stripped.startswith(FORMULA_START):
        return "'" + text
    return text


def _md_cell(value):
    """Text for a Markdown table cell; pipes, HTML and code stay literal."""
    text = _text(value)
    if not text:
        return "—"
    for old, new in (("\\", "\\\\"), ("|", "\\|"), ("<", "&lt;"), (">", "&gt;"),
                     ("`", "\\`")):
        text = text.replace(old, new)
    return text


def _number_text(value, digits=4):
    return ("%." + str(digits) + "f") % value


def _lines(path):
    """Yield (line number, text, parse problem) for each non-blank physical line."""
    with Path(path).open("rb") as handle:
        for number, raw in enumerate(handle, 1):
            try:
                text = raw.decode("utf-8-sig" if number == 1 else "utf-8")
            except UnicodeDecodeError as error:
                yield number, "", "invalid_utf8: %s" % error
                continue
            text = text.strip()
            if text:
                yield number, text, None


def _parse(text):
    try:
        return json.loads(text, parse_constant=_reject_constant, parse_float=_finite_float), None
    except (ValueError, RecursionError) as error:
        return None, "invalid_json: %s" % error


def _case(kind, number, text, problem, claimed):
    """Normalize one input line; every defect is recorded instead of raised.

    `status` repeats the upstream status. `blocking` says whether the row still
    counts toward a rate; a repeated key keeps status ok but never counts twice.
    """
    case = {"kind": kind, "line": number, "key": None, "status": "invalid",
            "input_sha256": None, "result": None, "issue": [], "blocking": True,
            "pairing": "unusable"}
    blocked = False
    if problem:
        case["issue"].append(problem)
        return case

    document, problem = _parse(text)
    if problem:
        case["issue"].append(problem)
        return case
    if not isinstance(document, dict):
        case["issue"].append("invalid_line: expected an object")
        return case

    key = document.get("key")
    if _valid_key(key):
        case["key"] = key
        first = claimed.get(key)
        if first is not None:
            case["issue"].append("duplicate_key: first used on line %d" % first)
            blocked = True
        else:
            claimed[key] = number
    else:
        case["issue"].append("invalid_key: expected a non-empty string")
        return case

    digest = document.get("input_sha256")
    if _valid_fingerprint(digest):
        case["input_sha256"] = digest
    else:
        case["issue"].append("invalid_input_sha256: expected 64 lowercase hex characters")

    status = document.get("status")
    if status not in STATUSES:
        case["issue"].append("unknown_status: %s" % _text(status))
        return case
    case["status"] = status
    if status != "ok":
        case["issue"].append("upstream_%s: %s" % (status, _text(document.get("error"))))
        return case

    if document.get("error") is not None:
        case["issue"].append("error_with_ok_status")
    result = document.get("result")
    if not isinstance(result, dict):
        case["issue"].append("missing_result: expected an object")
        return case

    if kind == "transfer":
        # WP-20 fingerprints the original requests on the envelope. A result
        # from an older export may carry the hashes inside the result instead.
        for name in ("source_sha256", "target_sha256"):
            digest = document.get(name, result.get(name))
            if name in result and result[name] != digest:
                case["issue"].append("conflicting_" + name)
                digest = None
            case[name] = digest if _valid_fingerprint(digest) else None
    case["result"] = result
    case["blocking"] = blocked
    return case


def _arm(value, path=""):
    """Read one route or baseline record; absent or malformed fields stay None."""
    arm = {"present": isinstance(value, dict), "verdict": None, "reason": None,
           "plan_sha256": None, "assembly_sha256": None, "issue": []}
    if not arm["present"]:
        return arm

    verdict = value.get("verdict")
    if verdict in VERDICTS:
        arm["verdict"] = verdict
    else:
        arm["issue"].append("%s.verdict is not pass/fail/unknown: %s" % (path, _text(verdict)))
    reason = value.get("reason")
    if isinstance(reason, str) and reason:
        arm["reason"] = reason
    for name in ("plan_sha256", "assembly_sha256"):
        held = value.get(name)
        if _valid_fingerprint(held):
            arm[name] = held
    return arm


def _variant(value, index):
    """Read one changed-condition row from a stress result."""
    variant = {"key": None, "change": None, "verdict": None, "reason": None,
               "status": "invalid", "fail_ms": None, "failure_basis": None,
               "plan_sha256": None, "assembly_sha256": None,
               "issue": []}
    if not isinstance(value, dict):
        variant["issue"].append("variants[%d] is not an object" % index)
        return variant

    key = value.get("key")
    if _valid_key(key):
        variant["key"] = key
    else:
        variant["issue"].append("variants[%d].key is not a non-empty string" % index)

    change = value.get("change")
    if "factor" in value:
        change = {"field": value["factor"], "from": value.get("before"), "to": value.get("after")}
    if isinstance(change, dict):
        field = change.get("field")
        if not isinstance(field, str) or not field:
            variant["issue"].append("variants[%d].change.field is not a name" % index)
        variant["change"] = {"field": field if isinstance(field, str) and field else None,
                             "from": change.get("from"), "to": change.get("to")}
    else:
        variant["issue"].append("variants[%d].change is not an object" % index)

    reason = value.get("reason")
    if isinstance(reason, str) and reason:
        variant["reason"] = reason

    status = value.get("status", "ok")
    if status in STATUSES:
        variant["status"] = status
    if status != "ok":
        variant["issue"].append("variants[%d].status=%s %s" % (index, _text(status), _text(reason)))
        return variant
    verdict = value.get("verdict")
    if verdict in VERDICTS:
        variant["verdict"] = verdict
    else:
        variant["issue"].append("variants[%d].verdict is not pass/fail/unknown: %s"
                                % (index, _text(verdict)))

    variant["failure_basis"] = value.get("failure_basis")
    fail_ms = value.get("failure_ms", value.get("fail_ms"))
    metrics = value.get("metrics")
    if fail_ms is None and isinstance(metrics, dict):
        fail_ms = metrics.get("fail_ms")
    if fail_ms is not None:
        if isinstance(fail_ms, (int, float)) and not isinstance(fail_ms, bool):
            variant["fail_ms"] = fail_ms
        else:
            variant["issue"].append("variants[%d].fail_ms is not a number" % index)
    for name in ("plan_sha256", "assembly_sha256"):
        held = value.get(name)
        if _valid_fingerprint(held):
            variant[name] = held
    return variant


def _stress(case):
    result = case["result"]
    baseline = result.get("baseline")
    if isinstance(baseline, dict):
        case["baseline"] = _arm(baseline, "baseline")
    else:
        # The original condition must be stated by the producer; a case-level
        # verdict is not silently promoted to a baseline.
        case["baseline"] = _arm(None)
        case["issue"].append("missing_baseline")

    variants = result.get("variants")
    if not isinstance(variants, list):
        case["issue"].append("missing_variants: expected a list")
        case["variants"] = []
        return
    case["variants"] = [_variant(item, index) for index, item in enumerate(variants)]
    for variant in case["variants"]:
        if _hash_match(case["baseline"], variant) is False:
            variant["issue"].append("identity_mismatch")


def _transfer(case):
    result = case["result"]
    eligibility = result.get("eligibility")
    if isinstance(eligibility, dict):
        case["eligibility_reason"] = eligibility.get("reason")
        eligibility = eligibility.get("status")
    case["eligibility"] = eligibility if isinstance(eligibility, str) else None
    if case["eligibility"] is None:
        case["issue"].append("missing_eligibility")
    decision = result.get("decision")
    case["decision"] = decision if isinstance(decision, str) else None
    evidence = result.get("evidence")
    case["evidence"] = evidence if isinstance(evidence, dict) else {}
    case["locked"] = _arm(result.get("locked"), "locked")
    case["fresh"] = _arm(result.get("fresh"), "fresh")
    case["pairing"] = _pairing(case)


def _reason(evidence, names):
    for name in names:
        value = evidence.get(name)
        if isinstance(value, str) and value:
            return value
    return None


def _case_issues(case):
    """Row-level defects plus the defects of its recorded routes."""
    issues = list(case["issue"])
    for name in ("baseline", "locked", "fresh"):
        arm = case.get(name)
        if isinstance(arm, dict):
            issues.extend(arm["issue"])
    return issues


def _pairing(case):
    """Classify one pair from what both routes actually reported."""
    if case["blocking"] or case["status"] != "ok":
        return "unusable"
    eligibility = case["eligibility"]
    if eligibility == "ineligible":
        return "ineligible"
    if eligibility != "eligible":
        return "unknown_eligibility"

    locked, fresh = case["locked"], case["fresh"]
    if not locked["present"] and not fresh["present"]:
        return "both_missing"
    if not locked["present"]:
        return "locked_missing"
    if not fresh["present"]:
        return "fresh_missing"
    if "unknown" in (locked["verdict"], fresh["verdict"]):
        return "held"
    if locked["verdict"] is None or fresh["verdict"] is None:
        return "unusable"
    return {("pass", "pass"): "compatible",
            ("fail", "pass"): "withdrawn",
            ("pass", "fail"): "reuse_holds",
            ("fail", "fail"): "both_fail"}[(locked["verdict"], fresh["verdict"])]


def _withdraw_reason(case):
    if case["pairing"] == "withdrawn" or (case["decision"] == "withdraw"
                                          and case["locked"]["verdict"] == "fail"):
        given = _reason(case["evidence"], ("withdraw_reason", "withdrawn_reason", "reason"))
        if given:
            return given
        return "锁定方案在目标工况失败：" + _text(case["locked"]["reason"])
    if case["pairing"] == "held":
        route = case["locked"] if case["locked"]["verdict"] == "unknown" else case["fresh"]
        return "观测不足：" + _text(route["reason"])
    return None


def _incomparable_reason(case):
    pairing = case["pairing"]
    if pairing == "ineligible":
        given = _reason(case["evidence"], ("incomparable_reason", "reason"))
        return "不可比（不满足条件）：" + _text(case.get("eligibility_reason") or given
                                              or case["result"].get("reason"))
    if pairing == "unknown_eligibility":
        return "不可比：资格字段为 " + _text(case["eligibility"])
    if pairing in ("locked_missing", "fresh_missing", "both_missing"):
        return "不可比：配对记录缺少一侧或两侧"
    if pairing == "unusable":
        issues = "；".join(_case_issues(case))
        return "不可比：行不可用（" + issues + "）" if issues else "不可比：行不可用"
    return None


def _empty_counts():
    return {"pass": 0, "fail": 0, "unknown": 0, "missing": 0}


def _tally(counts, verdict):
    if verdict in ("pass", "fail", "unknown"):
        counts[verdict] += 1
    else:
        counts["missing"] += 1


def _group(section, name, counts):
    decided = counts["pass"] + counts["fail"]
    total = decided + counts["unknown"] + counts["missing"]
    return {"section": section, "group": name, "total": total, "pass": counts["pass"],
            "fail": counts["fail"], "unknown": counts["unknown"],
            "missing": counts["missing"], "decided": decided,
            "pass_rate": None if decided == 0 else counts["pass"] / decided}


def _field_name(variant):
    change = variant["change"]
    return change["field"] if change and change["field"] else "unknown"


def _hash_match(baseline, variant):
    # Both identities are needed: a plan hash alone cannot prove the assembly
    # and the grip force were frozen too.
    if not all((baseline["plan_sha256"], variant["plan_sha256"],
                baseline["assembly_sha256"], variant["assembly_sha256"])):
        return None
    return (baseline["plan_sha256"] == variant["plan_sha256"]
            and baseline["assembly_sha256"] == variant["assembly_sha256"])


def _summary(stress, transfer):
    baseline, variants, by_field = _empty_counts(), _empty_counts(), {}
    for case in stress:
        if case["blocking"]:
            continue
        _tally(baseline, case["baseline"]["verdict"])
        for variant in case["variants"]:
            # Keep the upstream observation in the detailed rows, but do not
            # attribute a different assembly or plan to the locked trial.
            verdict = None if _hash_match(case["baseline"], variant) is False else variant["verdict"]
            _tally(variants, verdict)
            _tally(by_field.setdefault(_field_name(variant), _empty_counts()), verdict)

    locked, fresh = _empty_counts(), _empty_counts()
    for case in transfer:
        if case["blocking"] or case["eligibility"] != "eligible":
            continue
        _tally(locked, case["locked"]["verdict"])
        _tally(fresh, case["fresh"]["verdict"])

    groups = [_group("stress", "baseline", baseline),
              _group("stress", "variant", variants)]
    for field in sorted(by_field):
        groups.append(_group("stress", "variant:" + field, by_field[field]))
    groups.append(_group("transfer", "locked", locked))
    groups.append(_group("transfer", "fresh", fresh))
    return groups


def _join(stress, transfer):
    """Relate the two files by key and then by the fingerprints each row declares."""
    rows, paired = [], set()
    index = {case["key"]: case for case in stress if not case["blocking"]}
    for case in transfer:
        if case["blocking"]:
            continue
        other = index.get(case["key"])
        if other is None:
            rows.append(dict(key=case["key"], stress_line=None, transfer_line=case["line"],
                             stress_sha256=None, source_sha256=None, target_sha256=None,
                             association="transfer_only"))
            continue
        paired.add(other["key"])
        source = case["source_sha256"]
        target = case["target_sha256"]
        digests = (other["input_sha256"], source, target)
        if not all(_valid_fingerprint(value) for value in digests):
            association = "fingerprint_missing"
        elif other["input_sha256"] in (source, target):
            association = "matched"
        else:
            association = "fingerprint_mismatch"
        rows.append(dict(key=case["key"], stress_line=other["line"],
                         transfer_line=case["line"], stress_sha256=other["input_sha256"],
                         source_sha256=source, target_sha256=target, association=association))
    for case in stress:
        if not case["blocking"] and case["key"] not in paired:
            rows.append(dict(key=case["key"], stress_line=case["line"], transfer_line=None,
                             stress_sha256=case["input_sha256"], source_sha256=None,
                             target_sha256=None, association="stress_only"))
    rows.sort(key=lambda row: (row["key"], row["transfer_line"] or 0, row["stress_line"] or 0))
    return rows


def build(stress_path, transfer_path):
    """Read both files and return the report data. No output is written here."""
    stress = _read(stress_path, "stress")
    transfer = _read(transfer_path, "transfer")
    for case in stress:
        if not case["blocking"]:
            _stress(case)
    for case in transfer:
        if not case["blocking"]:
            _transfer(case)

    counts = {name: 0 for name, _ in PAIRINGS}
    for case in transfer:
        counts[case["pairing"]] += 1

    return {"stress": stress, "transfer": transfer,
            "summary": _summary(stress, transfer),
            "pairings": [dict(pairing=name, label=label, total=counts[name])
                         for name, label in PAIRINGS],
            "join": _join(stress, transfer),
            "inputs": [dict(kind="stress", sha256=_file_digest(stress_path),
                            lines=len(stress)),
                       dict(kind="transfer", sha256=_file_digest(transfer_path),
                            lines=len(transfer))]}


def _file_digest(path):
    return sha256(Path(path).read_bytes()).hexdigest()


def _read(path, kind):
    claimed, cases = {}, []
    for number, text, problem in _lines(path):
        cases.append(_case(kind, number, text, problem, claimed))
    return cases


def _write_csv(path, header, rows):
    # A byte-order mark lets Excel and WPS read the Chinese columns as UTF-8.
    with path.open("w", encoding="utf-8-sig", newline="") as handle:
        writer = csv.writer(handle, lineterminator="\n")
        writer.writerow(header)
        for row in rows:
            writer.writerow([_csv_cell(value) for value in row])


def _stress_rows(report):
    rows = []
    for case in report["stress"]:
        baseline = case.get("baseline") or _arm(None)
        if case["blocking"]:
            rows.append([case["key"], case["line"], case["status"],
                         "；".join(_case_issues(case)),
                         case["input_sha256"], None, None, None, None, None,
                         None, None, None, None, None, None, None, None, None])
            continue
        rows.append([case["key"], case["line"], case["status"],
                     "；".join(_case_issues(case)),
                     case["input_sha256"], "baseline", None, None, None, None,
                     baseline["verdict"], baseline["reason"], baseline["verdict"],
                     baseline["reason"], None, baseline["plan_sha256"],
                     baseline["assembly_sha256"], _hash_match(baseline, baseline), None])
        for variant in case["variants"]:
            change = variant["change"] or {}
            rows.append([case["key"], case["line"], variant["status"],
                         "；".join(variant["issue"]), case["input_sha256"], "variant",
                         variant["key"], change.get("field"), change.get("from"),
                         change.get("to"), baseline["verdict"], baseline["reason"],
                         variant["verdict"], variant["reason"], variant["fail_ms"],
                         variant["plan_sha256"], variant["assembly_sha256"],
                         _hash_match(baseline, variant), variant["failure_basis"]])
    return rows


def _transfer_rows(report):
    rows = []
    for case in report["transfer"]:
        if case["blocking"]:
            rows.append([case["key"], case["line"], case["status"],
                         "；".join(_case_issues(case)),
                         case["input_sha256"], None, None, None, None, None, None,
                         None, None, "unusable", None, None, None, None])
            continue
        locked, fresh = case["locked"], case["fresh"]
        rows.append([case["key"], case["line"], case["status"],
                     "；".join(_case_issues(case)),
                     case["input_sha256"], case["source_sha256"],
                     case["target_sha256"], case["eligibility"], case["decision"],
                     locked["verdict"], locked["reason"], fresh["verdict"], fresh["reason"],
                     case["pairing"], _withdraw_reason(case), _incomparable_reason(case),
                     locked["plan_sha256"], fresh["plan_sha256"]])
    return rows


def _md_table(header, rows):
    lines = ["| " + " | ".join(_md_cell(item) for item in header) + " |",
             "|" + "|".join("---" for _ in header) + "|"]
    for row in rows:
        lines.append("| " + " | ".join(_md_cell(item) for item in row) + " |")
    return "\n".join(lines)


def _rate(row):
    if row["pass_rate"] is None:
        return "—"
    return "%s（%d/%d）" % (_number_text(row["pass_rate"] * 100, 1) + "%",
                           row["pass"], row["decided"])


def _summary_table(rows):
    body = [[row["group"], row["total"], row["pass"], row["fail"], row["unknown"],
             row["missing"], _rate(row)] for row in rows]
    return _md_table(("组", "样本", "通过", "失败", "未知", "缺失", "通过率"), body)


def _stress_table(report):
    body = []
    for case in report["stress"]:
        if case["blocking"]:
            body.append([case["key"], "—", "—", "—", "—", "—", "—", "—", "—",
                         "；".join(_case_issues(case))])
            continue
        baseline = case["baseline"]
        body.append([case["key"], "baseline", "—", "—", baseline["verdict"], "—",
                     "—", "—", baseline["reason"], "；".join(_case_issues(case))])
        for variant in case["variants"]:
            change = variant["change"] or {}
            span = "%s → %s" % (_text(change.get("from")) or "—", _text(change.get("to")) or "—")
            body.append([case["key"], variant["key"] or "—", change.get("field") or "—",
                         span, baseline["verdict"], variant["verdict"], variant["fail_ms"],
                         variant["failure_basis"], variant["reason"], "；".join(variant["issue"])])
    return _md_table(("案例", "变体", "改动字段", "原值 → 新值", "基线判定", "本次判定",
                      "证据时刻 ms", "时间依据", "理由", "问题"), body)


def _transfer_table(report):
    body = []
    for case in report["transfer"]:
        if case["blocking"]:
            body.append([case["key"], "—", "—", "不可用", "—", "—",
                         "；".join(_case_issues(case))])
            continue
        paired = "%s → %s" % (case["locked"]["verdict"] or "—",
                              case["fresh"]["verdict"] or "—")
        body.append([case["key"], case["locked"]["verdict"] or "—",
                     case["fresh"]["verdict"] or "—", case["pairing"], case["decision"] or paired,
                     _withdraw_reason(case) or "—", _incomparable_reason(case) or "—"])
    return _md_table(("案例", "锁定方案", "从头求解", "配对", "上游决定或配对差异", "撤回或暂缓依据",
                      "不可比原因"), body)


def _join_table(report):
    body = [[row["key"], row["stress_line"], row["transfer_line"], row["association"]]
            for row in report["join"]]
    return _md_table(("key", "扰动行", "复用行", "关联"), body)


def _input_table(report):
    body = [[item["kind"], item["sha256"], item["lines"]] for item in report["inputs"]]
    return _md_table(("报告", "文件 SHA-256", "记录"), body)


def _issues(report):
    rows = []
    for case in report["stress"] + report["transfer"]:
        issues = _case_issues(case)
        for variant in case.get("variants", []):
            issues.extend("%s %s" % (_text(variant["key"]), issue) for issue in variant["issue"])
        if issues:
            rows.append([case["kind"], case["key"], case["line"], "；".join(issues)])
    return _md_table(("报告", "key", "行", "问题"), rows) if rows else "无。"


def render_markdown(report):
    """Chinese review text; every claim is a count over the two input files."""
    summary = report["summary"]
    rows = {(row["section"], row["group"]): row for row in summary}
    stress_baseline = rows[("stress", "baseline")]
    stress_variant = rows[("stress", "variant")]
    locked = rows[("transfer", "locked")]
    fresh = rows[("transfer", "fresh")]
    pairs = {item["pairing"]: item["total"] for item in report["pairings"]}
    incomparable = sum(pairs[name] for name in
                       ("ineligible", "unknown_eligibility", "locked_missing",
                        "fresh_missing", "both_missing", "unusable"))

    lines = [
        "# 扰动与复用离线报告（仿真样本）",
        "",
        "以下统计来自两个本地仿真文件。报告保留原始判定，读取时不重跑仿真。",
        "",
        "## 输入",
        "",
        _input_table(report),
        "",
        "## 摘要",
        "",
        "- 扰动复测包含 %d 个案例基线和 %d 个变体。基线已判定 %d 个（通过 %d、失败 %d），"
        "变体已判定 %d 个（通过 %d、失败 %d）。"
        % (stress_baseline["total"], stress_variant["total"], stress_baseline["decided"],
           stress_baseline["pass"], stress_baseline["fail"], stress_variant["decided"],
           stress_variant["pass"], stress_variant["fail"]),
        "- 复用对比包含 %d 对。锁定方案已判定 %d 个（通过 %d），从头求解已判定 %d 个（通过 %d）。"
        % (pairs["compatible"] + pairs["withdrawn"] + pairs["reuse_holds"] + pairs["both_fail"]
           + pairs["held"] + incomparable,
           locked["decided"], locked["pass"], fresh["decided"], fresh["pass"]),
        "- 配对中有 %d 对均通过，%d 对仅从头求解通过，%d 对仅锁定方案通过，"
        "%d 对均失败，%d 对含未知结果，%d 对不可比。"
        % (pairs["compatible"], pairs["withdrawn"], pairs["reuse_holds"],
           pairs["both_fail"], pairs["held"], incomparable),
        "- 上游明确撤回复用 %d 对，详见各行撤回理由。"
        % sum(case.get("decision") == "withdraw" and case.get("eligibility") == "eligible"
              and not case["blocking"] for case in report["transfer"]),
        "",
        "## 一、锁定方案：固定结构与指令的扰动复测",
        "",
        "基线是原工况的复验，每个变体只改一项条件。未判定、无效输入和结构或指令指纹冲突的记录不进入通过率分母。"
        "证据时刻可指末次接触或观测中断，具体含义见时间依据。",
        "",
        _summary_table([row for row in summary if row["section"] == "stress"]),
        "",
        _stress_table(report),
        "",
        "## 二、从头求解与跨任务复用",
        "",
        "锁定方案是上次通过的机构与指令在目标工况的复测，从头求解是同一目标重新规划。"
        "两者只有在资格为 eligible 且条件可比时才配对。均通过只说明本例兼容。",
        "",
        _summary_table([row for row in summary if row["section"] == "transfer"]),
        "",
        _transfer_table(report),
        "",
        "## 三、配对类别、撤回与不可比",
        "",
        _md_table(("配对", "含义", "数量"),
                  [[item["pairing"], item["label"], item["total"]]
                   for item in report["pairings"]]),
        "",
        "固定方案在目标工况失败时，上游可以撤回复用。两路均失败的样本也保留撤回理由。"
        "配对类别单独比较两路结果。观测不足的一侧不计入失败，不可比项单列。",
        "",
        "## 四、跨报告关联",
        "",
        "两个文件先按 key 对齐，再核对指纹：扰动行的 input_sha256 必须等于复用行的 "
        "source_sha256 或 target_sha256。未配对的行保留在表中，不静默丢弃。",
        "",
        _join_table(report),
        "",
        "## 五、逐行问题",
        "",
        _issues(report),
        "",
        "## 六、样本声明与限制",
        "",
        "- 本报告是仿真样本的配对计数，只描述这两个文件覆盖的工况。",
        "- 样本内差异不构成长期学习收益，不能外推到真实设备、其他任务或未来版本。",
        "- 通过率的分母是已判定样本（pass 与 fail）。unknown 表示仿真无法下结论，"
        "缺失表示该行没有给出值；两者都不算失败，也不进入分母。分母为零时留空。",
        "- 重复 key、未知 status、单边缺失、空表和全失败组都按行保留并计数，"
        "报告不会用默认值补写上游缺项。",
        "- CSV 单元格以公式前缀开头时已转义，表格软件不会执行其中的文本。",
        "",
    ]
    return "\n".join(lines)


def write(report, out):
    """Write the six files into an empty output directory and return their paths."""
    out = Path(out)
    out.mkdir(parents=True, exist_ok=True)
    paths = {}

    paths["summary.csv"] = out / "summary.csv"
    _write_csv(paths["summary.csv"],
               ("section", "group", "total", "pass", "fail", "unknown", "missing",
                "decided", "pass_rate"),
               [[row["section"], row["group"], row["total"], row["pass"], row["fail"],
                 row["unknown"], row["missing"], row["decided"],
                 None if row["pass_rate"] is None else _number_text(row["pass_rate"])]
                for row in report["summary"]])

    paths["pairings.csv"] = out / "pairings.csv"
    _write_csv(paths["pairings.csv"], ("pairing", "count"),
               [[item["pairing"], item["total"]] for item in report["pairings"]])

    paths["stress.csv"] = out / "stress.csv"
    _write_csv(paths["stress.csv"],
               ("key", "line", "status", "issue", "input_sha256", "observed", "variant",
                "change_field", "from", "to", "baseline_verdict", "baseline_reason",
                "observed_verdict", "observed_reason", "fail_ms", "plan_sha256",
                "assembly_sha256", "hash_match", "failure_basis"),
               _stress_rows(report))

    paths["transfer.csv"] = out / "transfer.csv"
    _write_csv(paths["transfer.csv"],
               ("key", "line", "status", "issue", "input_sha256", "source_sha256",
                "target_sha256", "eligibility", "decision", "locked_verdict",
                "locked_reason", "fresh_verdict", "fresh_reason", "pairing",
                "withdraw_reason", "incomparable_reason", "locked_plan_sha256",
                "fresh_plan_sha256"),
               _transfer_rows(report))

    paths["join.csv"] = out / "join.csv"
    _write_csv(paths["join.csv"],
               ("key", "stress_line", "transfer_line", "stress_sha256", "source_sha256",
                "target_sha256", "association"),
               [[row["key"], row["stress_line"], row["transfer_line"], row["stress_sha256"],
                 row["source_sha256"], row["target_sha256"], row["association"]]
                for row in report["join"]])

    paths["report.md"] = out / MARKDOWN
    paths["report.md"].write_text(render_markdown(report), encoding="utf-8", newline="\n")
    return paths


def _print(line):
    try:
        print(line, flush=True)
    except UnicodeEncodeError:
        print(line.encode("ascii", "backslashreplace").decode("ascii"), flush=True)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--stress", required=True, type=Path, help="WP-19 stress.jsonl")
    parser.add_argument("--transfer", required=True, type=Path, help="WP-20 transfer.jsonl")
    parser.add_argument("--out", required=True, type=Path, help="fresh directory for the report")
    args = parser.parse_args(argv)

    for path in (args.stress, args.transfer):
        if not path.is_file():
            parser.error("no such input file: %s" % path)
    held = [name for name in CSV_FILES + (MARKDOWN,) if (args.out / name).exists()]
    if held:
        parser.error("output directory already holds a report: %s" % ", ".join(held))

    report = build(args.stress, args.transfer)
    paths = write(report, args.out)

    _print("stress %d rows, transfer %d rows" % (len(report["stress"]),
                                                 len(report["transfer"])))
    for row in report["pairings"]:
        if row["total"]:
            _print("  %-18s %d" % (row["pairing"], row["total"]))
    _print("report: %s" % paths["report.md"])
    _print("tables: %s" % ", ".join(paths[name].name for name in CSV_FILES))
    return 0


if __name__ == "__main__":
    sys.exit(main())
