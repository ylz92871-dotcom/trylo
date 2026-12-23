"""Evidence report: pairing counts, missing denominators, retained defects, CSV safety.

The fixture rows are hand-written in the shapes the collaboration contract assigns to
WP-19 and WP-20. No simulation runs here: the report only reads JSONL and writes text.
"""
import csv
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

import evidence_report as reports

SCRIPT = Path(__file__).resolve().parent / "evidence_report.py"
SCRATCH = Path(__file__).resolve().parents[3] / "_workspace" / "tmp" / "wp-22-tests"

PLAN_A, PLAN_B = "a" * 64, "b" * 64
ASM_A, ASM_B = "c" * 64, "d" * 64

TASK = {"start_mm": [-80, 0], "target_mm": [80, 0]}
BASE = {"task": TASK, "resources": {"grip_forces_n": [1], "hinges": 2},
        "world": {"friction_scale": 0.334}}
POLAR = {"task": TASK, "world": {"offset_mm": [4, -3, 2], "friction_scale": 0.22}}
BLIND = {"task": TASK, "world": {"blind": True}}
OTHER = {"task": {"start_mm": [-80, 10], "target_mm": [120, -34]},
         "world": {"offset_mm": [-2, 5, 0]}}

BASE_SHA = reports.fingerprint(BASE)
POLAR_SHA = reports.fingerprint(POLAR)
BLIND_SHA = reports.fingerprint(BLIND)
OTHER_SHA = reports.fingerprint(OTHER)


def arm(verdict, reason=None, plan=None, assembly=None):
    value = {"verdict": verdict}
    if reason:
        value["reason"] = reason
    if plan:
        value["plan_sha256"] = plan
    if assembly:
        value["assembly_sha256"] = assembly
    return value


def case(key, digest, result, status="ok", error=None):
    value = {"key": key, "input_sha256": digest, "status": status}
    if result is not None:
        value["result"] = result
    if error is not None:
        value["error"] = error
    return value


def variant(key, field, old, new, verdict, reason=None, fail_ms=None, plan=None,
            assembly=None):
    value = {"key": key, "change": {"field": field, "from": old, "to": new},
             "verdict": verdict}
    if reason:
        value["reason"] = reason
    if fail_ms is not None:
        value["fail_ms"] = fail_ms
    if plan:
        value["plan_sha256"] = plan
    if assembly:
        value["assembly_sha256"] = assembly
    return value


def pair(key, source, target, locked=None, fresh=None, eligibility="eligible",
         decision=None, evidence=None):
    result = {"eligibility": eligibility, "source_sha256": source,
              "target_sha256": target}
    if locked is not None:
        result["locked"] = locked
    if fresh is not None:
        result["fresh"] = fresh
    if decision is not None:
        result["decision"] = decision
    if evidence is not None:
        result["evidence"] = evidence
    return case(key, source, result)


STRESS = [
    case("retry", BASE_SHA, {
        "baseline": arm("pass", "verified", PLAN_A, ASM_A),
        "variants": [
            variant("heavy", "mass_g", 65, 100, "fail", "slip", 320, PLAN_A, ASM_A),
            variant("slippery", "world.friction_scale", 0.334, 0.2, "pass", "verified",
                    plan=PLAN_B, assembly=ASM_B),
            variant("blind", "world.blind", False, True, "unknown", "missing_observation"),
        ]}),
    case("polar", POLAR_SHA, {
        "baseline": arm("pass", "verified", PLAN_A, ASM_A),
        "variants": [variant("offset-y", "world.offset_mm", [0, 0, 0], [0, 3, 0],
                             "fail", "outside", 410, PLAN_A, ASM_A)]}),
    case("retry", OTHER_SHA, {
        "baseline": arm("pass", "verified", PLAN_B, ASM_B), "variants": []}),
    {"key": "bad-status", "input_sha256": OTHER_SHA, "status": "maybe"},
    '{"key": "broken", "input_sha256": "%s", "status": "ok", "result": {' % OTHER_SHA,
    case("upstream-invalid", OTHER_SHA, None, status="invalid", error="invalid_bar_mm"),
    case("no-baseline", OTHER_SHA, {"variants": []}),
    case("unknown-verdict", OTHER_SHA, {
        "baseline": arm("pass", "verified"),
        "variants": [variant("odd", "mass_g", 65, 90, "maybe", "unclear")]}),
    case("all-fail", OTHER_SHA, {
        "baseline": arm("pass", "verified"),
        "variants": [variant("narrow-%d" % index, "opening_mm", 42, 20 + index,
                             "fail", "opening_too_small")
                     for index in range(3)]}),
    case("all-unknown", OTHER_SHA, {
        "baseline": arm("pass", "verified"),
        "variants": [variant("hold-%d" % index, "hold_ms", 400, 600, "unknown",
                             "insufficient_dwell") for index in range(2)]}),
]

TRANSFER = [
    pair("retry", BASE_SHA, OTHER_SHA, arm("pass", "verified"), arm("pass", "verified"),
         decision="reuse"),
    pair("polar", POLAR_SHA, OTHER_SHA, arm("fail", "not_released"),
         arm("pass", "verified"), decision="withdraw",
         evidence={"withdraw_reason": "固定方案在目标工况失载"}),
    pair("blind", BLIND_SHA, OTHER_SHA, arm("unknown", "missing_observation"),
         arm("pass", "verified"), decision="hold"),
    pair("blocked", OTHER_SHA, OTHER_SHA, eligibility="ineligible", decision="ineligible",
         evidence={"reason": "source_not_passed"}),
    pair("exhausted", OTHER_SHA, OTHER_SHA, arm("fail", "slip"), arm("fail", "exhausted")),
    pair("oneside", OTHER_SHA, OTHER_SHA, arm("pass", "verified")),
    pair("otherside", OTHER_SHA, OTHER_SHA, fresh=arm("pass", "verified")),
    case("noshape", OTHER_SHA, {"source_sha256": OTHER_SHA}),
    pair("pairfail", OTHER_SHA, OTHER_SHA, arm("maybe", "unclear"), arm("pass", "verified")),
    pair("retry", OTHER_SHA, OTHER_SHA, arm("pass", "verified"), arm("pass", "verified")),
    {"key": "bad-transfer", "input_sha256": OTHER_SHA, "status": "??"},
]


def write_jsonl(path, rows):
    lines = []
    for row in rows:
        lines.append(row if isinstance(row, str) else json.dumps(row, ensure_ascii=False))
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return path


def workspace():
    """A disposable directory under the repository scratch area."""
    directory = tempfile.TemporaryDirectory(dir=SCRATCH, ignore_cleanup_errors=True)
    unittest.addModuleCleanup(directory.cleanup)
    return Path(directory.name)


def build(stress_rows, transfer_rows):
    root = workspace()
    stress = write_jsonl(root / "stress.jsonl", stress_rows)
    transfer = write_jsonl(root / "transfer.jsonl", transfer_rows)
    data = reports.build(stress, transfer)
    paths = reports.write(data, root / "out")
    return data, paths


def read_csv(path):
    with path.open(encoding="utf-8-sig", newline="") as handle:
        return list(csv.DictReader(handle))


def group(data, section, name):
    return next(row for row in data["summary"]
                if row["section"] == section and row["group"] == name)


def pairing(data, name):
    return next(row["total"] for row in data["pairings"] if row["pairing"] == name)


def setUpModule():
    SCRATCH.mkdir(parents=True, exist_ok=True)


class ProducerContractTests(unittest.TestCase):
    def test_actual_perturbations_keep_factor_timing_and_invalid_status(self):
        values = [
            dict(key="friction", factor="friction_scale", before=1, after=0.22,
                 status="ok", verdict="fail", reason="no_grasp",
                 failure_ms=3480, failure_basis="last_touch"),
            dict(key="blind", factor="blind", before=False, after=True,
                 status="ok", verdict="unknown", reason="missing_observation",
                 failure_ms=0, failure_basis="missing_observation"),
            dict(key="bad", factor="mass_g", before=65, after=205,
                 status="invalid", reason="invalid_mass_g"),
        ]
        data, paths = build([case("row", BASE_SHA, {"baseline": arm("pass"), "variants": values})], [])
        self.assertEqual(group(data, "stress", "variant:friction_scale")["fail"], 1)
        self.assertEqual(group(data, "stress", "variant")["decided"], 1)
        _, slip, blind, invalid = read_csv(paths["stress.csv"])
        self.assertEqual((slip["fail_ms"], slip["failure_basis"]), ("3480", "last_touch"))
        self.assertEqual((blind["from"], blind["to"], blind["fail_ms"]), ("false", "true", "0"))
        self.assertEqual((invalid["status"], invalid["observed_verdict"]), ("invalid", ""))
        self.assertIn("invalid_mass_g", invalid["issue"])
        issues = paths["report.md"].read_text("utf-8").split("## 五、逐行问题")[1]
        self.assertIn("invalid_mass_g", issues)

    def test_different_assembly_never_counts_as_a_locked_success(self):
        changed = variant("other", "mass_g", 65, 80, "pass", plan=PLAN_A, assembly=ASM_B)
        data, paths = build([case("row", BASE_SHA, {
            "baseline": arm("pass", "verified", PLAN_A, ASM_A), "variants": [changed]})], [])
        self.assertIsNone(group(data, "stress", "variant")["pass_rate"])
        row = read_csv(paths["stress.csv"])[1]
        self.assertEqual(row["observed_verdict"], "pass")
        self.assertIn("identity_mismatch", row["issue"])

    def test_out_of_range_json_number_does_not_crash_the_following_rows(self):
        bad = json.dumps(STRESS[0]).replace('"to": 100', '"to": [1e999]')
        data, _ = build([bad, STRESS[1]], [])
        self.assertTrue(data["stress"][0]["blocking"])
        self.assertEqual(data["stress"][1]["key"], "polar")

    def test_actual_transfer_uses_envelope_hashes_and_structured_eligibility(self):
        stress = [case("row", BASE_SHA, {"baseline": arm("pass"), "variants": []})]
        transfer = [dict(case("row", OTHER_SHA, {
            "eligibility": {"status": "eligible", "reason": None},
            "locked": arm("fail", "no_grasp"), "fresh": arm("pass", "verified"),
            "decision": "withdraw"}), source_sha256=BASE_SHA, target_sha256=POLAR_SHA)]
        data, paths = build(stress, transfer)
        self.assertEqual(data["join"][0]["association"], "matched")
        self.assertEqual(pairing(data, "withdrawn"), 1)
        self.assertEqual(read_csv(paths["transfer.csv"])[0]["source_sha256"], BASE_SHA)
        transfer[0]["result"]["source_sha256"] = OTHER_SHA
        mismatch, _ = build(stress, transfer)
        self.assertNotEqual(mismatch["join"][0]["association"], "matched")

    def test_ineligible_reason_and_both_failed_withdrawal_remain_distinct(self):
        rows = [case("changed", OTHER_SHA, {"eligibility": {"status": "ineligible",
                     "reason": "endpoint_changed"}, "decision": "incomparable"}),
                case("both", BASE_SHA, {"eligibility": {"status": "eligible"},
                     "locked": arm("fail", "no_grasp"), "fresh": arm("fail", "exhausted"),
                     "decision": "withdraw"})]
        _, paths = build([], rows)
        changed, both = read_csv(paths["transfer.csv"])
        self.assertIn("endpoint_changed", changed["incomparable_reason"])
        self.assertEqual(both["pairing"], "both_fail")
        self.assertIn("no_grasp", both["withdraw_reason"])


class NormalReportTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.data, cls.paths = build(STRESS, TRANSFER)
        cls.markdown = cls.paths["report.md"].read_text(encoding="utf-8")

    def test_locked_scheme_counts_keep_missing_out_of_the_denominator(self):
        baseline = group(self.data, "stress", "baseline")
        # Six readable cases carry a baseline; the repeated, broken, unknown-status
        # and upstream-invalid lines never enter a rate.
        self.assertEqual((baseline["total"], baseline["pass"], baseline["fail"],
                          baseline["unknown"], baseline["missing"]),
                         (6, 5, 0, 0, 1))
        self.assertEqual(baseline["decided"], 5)
        self.assertEqual(baseline["pass_rate"], 1.0)

        variants = group(self.data, "stress", "variant")
        self.assertEqual((variants["total"], variants["pass"], variants["fail"],
                          variants["unknown"], variants["missing"]),
                         (10, 0, 5, 3, 2))
        self.assertEqual(variants["decided"], 5)

    def test_fresh_solve_is_reported_separately_from_locked(self):
        locked = group(self.data, "transfer", "locked")
        fresh = group(self.data, "transfer", "fresh")
        self.assertEqual((locked["pass"], locked["fail"], locked["unknown"],
                          locked["missing"]), (2, 2, 1, 2))
        self.assertEqual((fresh["pass"], fresh["fail"], fresh["unknown"],
                          fresh["missing"]), (5, 1, 0, 1))
        # Ineligible and unknown-eligibility rows never enter either arm.
        self.assertEqual(locked["total"], 7)

    def test_every_pairing_class_is_counted(self):
        self.assertEqual(pairing(self.data, "compatible"), 1)
        self.assertEqual(pairing(self.data, "withdrawn"), 1)
        self.assertEqual(pairing(self.data, "both_fail"), 1)
        self.assertEqual(pairing(self.data, "held"), 1)
        self.assertEqual(pairing(self.data, "ineligible"), 1)
        self.assertEqual(pairing(self.data, "unknown_eligibility"), 1)
        self.assertEqual(pairing(self.data, "locked_missing"), 1)
        self.assertEqual(pairing(self.data, "fresh_missing"), 1)
        self.assertEqual(pairing(self.data, "both_missing"), 0)
        self.assertEqual(pairing(self.data, "reuse_holds"), 0)
        # pairfail (unreadable verdict), the repeated retry row and the bad status.
        self.assertEqual(pairing(self.data, "unusable"), 3)

    def test_withdraw_and_incomparable_reasons_are_shown(self):
        rows = {row["key"]: row for row in read_csv(self.paths["transfer.csv"])}
        self.assertEqual(rows["polar"]["withdraw_reason"], "固定方案在目标工况失载")
        self.assertEqual(rows["polar"]["pairing"], "withdrawn")
        self.assertIn("source_not_passed", rows["blocked"]["incomparable_reason"])
        self.assertIn("缺少一侧", rows["oneside"]["incomparable_reason"])
        self.assertIn("missing_observation", rows["blind"]["withdraw_reason"])

    def test_defective_rows_are_retained_with_a_named_issue(self):
        rows = read_csv(self.paths["stress.csv"])
        repeated = [row for row in rows if row["key"] == "retry"]
        # Four rows from the first case plus the repeated key's own rejected row.
        self.assertEqual(len(repeated), 5)
        self.assertEqual(rows[0]["key"], "retry")

        duplicate = [row for row in rows if row["key"] == "retry"
                     and row["observed"] in ("", "baseline")]
        self.assertEqual(len(duplicate), 2)
        self.assertEqual(duplicate[1]["line"], "3")
        self.assertIn("duplicate_key: first used on line 1", duplicate[1]["issue"])
        self.assertEqual(duplicate[1]["status"], "ok")

        issues = {row["key"]: row["issue"] for row in self._stress_cases()}
        self.assertIn("unknown_status: maybe", issues["bad-status"])
        self.assertTrue(any("invalid_json" in row["issue"] for row in rows))
        self.assertIn("upstream_invalid: invalid_bar_mm", issues["upstream-invalid"])
        self.assertIn("missing_baseline", issues["no-baseline"])

    def _stress_cases(self):
        """One CSV row per case, taken from the baseline or the first variant row."""
        seen, rows = set(), []
        for row in read_csv(self.paths["stress.csv"]):
            if row["key"] not in seen:
                seen.add(row["key"])
                rows.append(row)
        return rows

    def test_unknown_verdict_is_missing_not_a_failure(self):
        row = next(row for row in read_csv(self.paths["stress.csv"])
                   if row["variant"] == "odd")
        self.assertEqual(row["observed_verdict"], "")
        self.assertIn("not pass/fail/unknown", row["issue"])
        self.assertEqual(group(self.data, "stress", "variant:mass_g")["missing"], 1)

    def test_hash_agreement_is_reported(self):
        rows = {row["variant"]: row for row in read_csv(self.paths["stress.csv"])
                if row["observed"] == "variant"}
        self.assertEqual(rows["heavy"]["hash_match"], "true")
        self.assertEqual(rows["slippery"]["hash_match"], "false")
        self.assertEqual(rows["blind"]["hash_match"], "")
        self.assertEqual(rows["offset-y"]["hash_match"], "true")

    def test_join_keeps_unpaired_rows(self):
        rows = {row["key"]: row for row in read_csv(self.paths["join.csv"])}
        self.assertEqual(rows["retry"]["association"], "matched")
        self.assertEqual(rows["polar"]["association"], "matched")
        self.assertEqual(rows["no-baseline"]["association"], "stress_only")
        self.assertEqual(rows["blind"]["association"], "transfer_only")

    def test_markdown_states_the_sample_scope(self):
        self.assertIn("仿真样本", self.markdown)
        self.assertIn("长期学习收益", self.markdown)
        self.assertIn("外推", self.markdown)
        self.assertIn("分母为零时留空", self.markdown)
        for key in ("retry", "polar", "blind", "exhausted"):
            self.assertIn(key, self.markdown)

    def test_csv_is_wide_and_utf8(self):
        with self.paths["summary.csv"].open("rb") as handle:
            self.assertEqual(handle.read(3), b"\xef\xbb\xbf")
        rows = read_csv(self.paths["summary.csv"])
        self.assertEqual(list(rows[0]), ["section", "group", "total", "pass", "fail",
                                         "unknown", "missing", "decided", "pass_rate"])


class MissingBaselineTests(unittest.TestCase):
    def test_missing_denominator_stays_empty(self):
        data, paths = build([case("bare", BASE_SHA, {"variants": []})], [])
        baseline = group(data, "stress", "baseline")
        self.assertEqual((baseline["total"], baseline["decided"]), (1, 0))
        self.assertIsNone(baseline["pass_rate"])
        row = read_csv(paths["summary.csv"])[0]
        self.assertEqual(row["pass_rate"], "")
        self.assertIn("missing_baseline", paths["report.md"].read_text(encoding="utf-8"))


class AllFailTests(unittest.TestCase):
    def test_all_failed_group_is_a_real_zero(self):
        rows = [case("fails", BASE_SHA, {
            "baseline": arm("pass", "verified"),
            "variants": [variant("f%d" % index, "opening_mm", 42, 20, "fail",
                                 "opening_too_small") for index in range(3)]})]
        data, paths = build(rows, [])
        failed = group(data, "stress", "variant:opening_mm")
        self.assertEqual((failed["decided"], failed["pass"], failed["pass_rate"]), (3, 0, 0.0))
        row = next(row for row in read_csv(paths["summary.csv"])
                   if row["group"] == "variant:opening_mm")
        self.assertEqual(row["pass_rate"], "0.0000")

    def test_all_unknown_group_has_no_denominator(self):
        rows = [case("unknowns", BASE_SHA, {
            "baseline": arm("pass", "verified"),
            "variants": [variant("u%d" % index, "hold_ms", 400, 600, "unknown",
                                 "insufficient_dwell") for index in range(2)]})]
        data, _ = build(rows, [])
        held = group(data, "stress", "variant:hold_ms")
        self.assertEqual((held["total"], held["decided"], held["unknown"]), (2, 0, 2))
        self.assertIsNone(held["pass_rate"])


class EmptyReportTests(unittest.TestCase):
    def test_both_empty_files_still_produce_a_report(self):
        data, paths = build([], [])
        self.assertEqual(len(data["summary"]), 4)  # baseline, variant, locked, fresh
        for row in data["summary"]:
            self.assertEqual(row["total"], 0)
            self.assertIsNone(row["pass_rate"])
        self.assertTrue(all(item["total"] == 0 for item in data["pairings"]))
        self.assertEqual(data["join"], [])
        markdown = paths["report.md"].read_text(encoding="utf-8")
        self.assertIn("0 个案例基线", markdown)
        self.assertIn("0 对", markdown)
        self.assertTrue(paths["stress.csv"].exists())


class OneSidedTests(unittest.TestCase):
    def test_locked_only_pair_keeps_the_other_side_missing(self):
        data, paths = build([], [pair("only-locked", BASE_SHA, OTHER_SHA,
                                      arm("fail", "slip"))])
        self.assertEqual(pairing(data, "fresh_missing"), 1)
        locked = group(data, "transfer", "locked")
        fresh = group(data, "transfer", "fresh")
        self.assertEqual((locked["fail"], fresh["missing"]), (1, 1))
        row = read_csv(paths["transfer.csv"])[0]
        self.assertEqual(row["fresh_verdict"], "")
        self.assertIn("缺少一侧", row["incomparable_reason"])

    def test_fresh_only_pair_keeps_the_locked_side_missing(self):
        data, _ = build([], [pair("only-fresh", BASE_SHA, OTHER_SHA,
                                  fresh=arm("pass", "verified"))])
        self.assertEqual(pairing(data, "locked_missing"), 1)
        self.assertEqual(group(data, "transfer", "locked")["missing"], 1)


class UnusableTests(unittest.TestCase):
    def test_unknown_status_row_is_kept_and_excluded(self):
        data, paths = build([{"key": "odd", "input_sha256": BASE_SHA,
                              "status": "maybe"}], [])
        self.assertEqual(group(data, "stress", "baseline")["total"], 0)
        row = read_csv(paths["stress.csv"])[0]
        self.assertEqual(row["key"], "odd")
        self.assertEqual(row["status"], "invalid")
        self.assertIn("unknown_status: maybe", row["issue"])

    def test_duplicate_key_never_counts_twice(self):
        rows = [case("same", BASE_SHA, {"baseline": arm("pass", "verified"),
                                        "variants": []}),
                case("same", OTHER_SHA, {"baseline": arm("fail", "slip"), "variants": []})]
        data, paths = build(rows, [])
        baseline = group(data, "stress", "baseline")
        self.assertEqual((baseline["total"], baseline["pass"]), (1, 1))
        kept = read_csv(paths["stress.csv"])
        self.assertEqual(len(kept), 2)
        self.assertIn("duplicate_key: first used on line 1", kept[1]["issue"])


class CsvSafetyTests(unittest.TestCase):
    def test_formula_text_cannot_reach_a_spreadsheet(self):
        rows = [case("=1+1", BASE_SHA, {
            "baseline": arm("pass", "=HYPERLINK(\"http://example\")"),
            "variants": [variant("+cmd", "@SUM(1,1)", -80, -1, "fail", "-2+3")]})]
        data, paths = build(rows, [
            pair("=1+1", BASE_SHA, OTHER_SHA, arm("fail", "@cmd"), arm("pass", "ok"))])
        self.assertEqual(pairing(data, "withdrawn"), 1)

        for name in ("stress.csv", "transfer.csv", "summary.csv", "pairings.csv",
                     "join.csv"):
            for row in read_csv(paths[name]):
                for column, cell in row.items():
                    if not cell:
                        continue
                    if cell[0] in "=+@\t\r":
                        self.fail("%s.%s starts with a formula prefix: %r"
                                  % (name, column, cell))
                    if cell[0] == "-":
                        float(cell)  # Only plain negative numbers may begin with a dash.

        stress = read_csv(paths["stress.csv"])
        self.assertEqual(stress[0]["key"], "'=1+1")
        self.assertEqual(stress[1]["variant"], "'+cmd")
        self.assertEqual(stress[1]["change_field"], "'@SUM(1,1)")
        self.assertEqual(stress[1]["observed_reason"], "'-2+3")
        self.assertEqual(stress[1]["from"], "-80")
        self.assertEqual(stress[1]["hash_match"], "")

    def test_multiline_text_stays_on_one_row(self):
        rows = [case("lines", BASE_SHA, {
            "baseline": arm("pass", "first\nsecond"),
            "variants": []})]
        _, paths = build(rows, [])
        kept = read_csv(paths["stress.csv"])
        self.assertEqual(kept[0]["baseline_reason"], "first second")


class CommandLineTests(unittest.TestCase):
    def setUp(self):
        self.root = workspace()
        write_jsonl(self.root / "stress.jsonl", STRESS[:2])
        write_jsonl(self.root / "transfer.jsonl", TRANSFER[:2])

    def run_cli(self, *arguments):
        return subprocess.run([sys.executable, "-I", "-B", str(SCRIPT)]
                              + [str(item) for item in arguments],
                              cwd=str(self.root), capture_output=True, text=True)

    def test_writes_every_table_and_refuses_to_mix_runs(self):
        out = self.root / "out"
        done = self.run_cli("--stress", "stress.jsonl", "--transfer", "transfer.jsonl",
                            "--out", out)
        self.assertEqual(done.returncode, 0, done.stderr)
        for name in ("report.md", "summary.csv", "pairings.csv", "stress.csv",
                     "transfer.csv", "join.csv"):
            self.assertTrue((out / name).is_file(), name)

        again = self.run_cli("--stress", "stress.jsonl", "--transfer", "transfer.jsonl",
                             "--out", out)
        self.assertEqual(again.returncode, 2)
        self.assertIn("already holds a report", again.stderr)

    def test_missing_input_is_a_usage_error(self):
        done = self.run_cli("--stress", "absent.jsonl", "--transfer", "transfer.jsonl",
                            "--out", self.root / "out")
        self.assertEqual(done.returncode, 2)
        self.assertIn("no such input file", done.stderr)


class HashMatchTests(unittest.TestCase):
    def test_plan_hash_alone_does_not_prove_the_freeze(self):
        rows = [case("half", BASE_SHA, {
            "baseline": arm("pass", "verified", PLAN_A),
            "variants": [variant("v", "mass_g", 65, 70, "pass", "verified",
                                 plan=PLAN_A)]})]
        _, paths = build(rows, [])
        row = next(row for row in read_csv(paths["stress.csv"])
                   if row["observed"] == "variant")
        self.assertEqual(row["hash_match"], "")


class UpstreamFailureTests(unittest.TestCase):
    def test_error_status_is_retained_with_its_fingerprint(self):
        rows = [case("boom", BASE_SHA, None, status="error", error="RuntimeError: x")]
        data, paths = build(rows, [])
        self.assertEqual(group(data, "stress", "baseline")["total"], 0)
        row = read_csv(paths["stress.csv"])[0]
        self.assertIn("upstream_error: RuntimeError: x", row["issue"])
        self.assertEqual(row["input_sha256"], BASE_SHA)

    def test_missing_variants_keeps_the_baseline(self):
        rows = [case("partial", BASE_SHA, {"baseline": arm("pass", "verified")})]
        data, paths = build(rows, [])
        self.assertEqual(group(data, "stress", "baseline")["pass"], 1)
        self.assertIn("missing_variants", read_csv(paths["stress.csv"])[0]["issue"])


class FingerprintJoinTests(unittest.TestCase):
    def test_mismatched_fingerprints_are_named(self):
        data, _ = build([case("same", BASE_SHA, {"baseline": arm("pass", "verified"),
                                                 "variants": []})],
                        [pair("same", "e" * 64, OTHER_SHA, arm("pass", "verified"),
                              arm("pass", "verified"))])
        row = data["join"][0]
        self.assertEqual(row["association"], "fingerprint_mismatch")

    def test_missing_fingerprint_is_named(self):
        data, _ = build([{"key": "same", "status": "ok", "input_sha256": "short",
                          "result": {"baseline": arm("pass", "verified"),
                                     "variants": []}}],
                        [pair("same", BASE_SHA, OTHER_SHA)])
        row = data["join"][0]
        self.assertEqual(row["association"], "fingerprint_missing")
        self.assertTrue(any("invalid_input_sha256" in issue
                            for issue in data["stress"][0]["issue"]))


if __name__ == "__main__":
    unittest.main()
