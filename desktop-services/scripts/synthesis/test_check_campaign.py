"""Checks for the batch checker itself: expectations, resources, pose, model, recheck.

The suite builds small traces from the same independent FK the audit uses, so each
finding can name the case, attempt and frame without depending on recorded media.
One real CLI run proves the wiring to the campaign and the model audit.
"""
import copy
import json
from pathlib import Path
import shutil
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve()
sys.path.insert(0, str(HERE.parent))
sys.path.insert(0, str(HERE.parents[2] / "toolchain" / "physical-design"))

import campaign
from body_topology import inputs
import check_campaign
from pose_audit import axis_names, expected_pose

SCRATCH = HERE.parents[3] / "_workspace" / "tmp" / "wp-21-tests"
SCRATCH_DIRS = []
ID = "a" * 20

INPUT = {
    "task": {"start_mm": [-80, 0], "target_mm": [80, 0]},
    "resources": {"base_mm": [0, -150], "bar_mm": 420, "max_link_mm": 240, "hinges": 1,
                  "stroke_mm": 0, "opening_mm": 42, "pad_friction": 1.1,
                  "grip_forces_n": [1, 6, 14]},
    "world": {"offset_mm": [0, 0, 0], "friction_scale": 1, "blind": False},
}
ASSEMBLY = {"base_mm": [0, -150], "links_mm": [170.0], "stroke_mm": 0.0,
            "grip_force_n": 1.0, "pad_friction": 1.1, "opening_mm": 42}


def setUpModule():
    SCRATCH.mkdir(parents=True, exist_ok=True)


def tearDownModule():
    while SCRATCH_DIRS:
        path = SCRATCH_DIRS.pop()
        for attempt in range(5):
            try:
                shutil.rmtree(path)
                break
            except OSError:
                if attempt == 4:
                    shutil.rmtree(path, ignore_errors=True)
                else:
                    time.sleep(0.05)


def scratch():
    directory = Path(tempfile.mkdtemp(dir=SCRATCH))
    SCRATCH_DIRS.append(directory)
    return directory


def base_joints(assembly):
    names = axis_names(assembly)
    joints = {}
    for name in names:
        joints[name] = 0.021 if name in ("left", "right") else (0.14 if name == "z" else 0.0)
    return joints


def make_trace(assembly, frames, identity=ID, key="defaults", line=1, attempt=1):
    names = axis_names(assembly)
    rows = []
    for index in range(frames):
        joints = base_joints(assembly)
        if "turn_0" in joints:
            joints["turn_0"] = 0.002 * index
        pose = expected_pose(assembly, joints, [0, 0, 0])
        rows.append({
            "t_ms": index * 10, "phase": "approach", "valid": True,
            "encoder_mm": pose["encoder_mm"], "tcp_mm": pose["tcp_mm"],
            "block_mm": [-80.0, 0.0, 15.0], "half_extent_mm": [15.0, 15.0, 15.0],
            "quat_wxyz": [1.0, 0.0, 0.0, 0.0], "gap_mm": 42.0,
            "finger_offsets_mm": [-21.0, 21.0], "touch": False, "contact_n": 0.0,
            "finger_n": [0.0, 0.0],
            "joints_si": [joints[name] for name in names],
            "command_si": [joints[name] for name in names],
            "effort_si": [0.0 for _ in names],
        })
    return {"key": key, "line": line, "attempt": attempt, "id": identity,
            "axes": names, "frames": rows}


def make_record(key="defaults", line=1, attempts=1, frames=5, verdict="pass",
                reason="verified", assembly=None, input_value=None):
    value = INPUT if input_value is None else input_value
    body = ASSEMBLY if assembly is None else assembly
    task = inputs(value.get("task"), value.get("resources"), value.get("world"))[0]
    identities = [chr(ord("a") + index) * 20 for index in range(attempts)]
    result_attempts, traces = [], []
    for index, identity in enumerate(identities):
        trace = make_trace(body, frames, identity, key, line, index + 1)
        traces.append(trace)
        last = trace["frames"][-1]
        result_attempts.append({
            "id": identity, "choice": "minimum_actuators",
            "verdict": verdict if verdict != "pass" else "pass",
            "reason": reason,
            "metrics": {"sample_ms": 10, "samples": frames},
            "assembly": copy.deepcopy(body),
            "final_mm": last["block_mm"],
        })
    result = {"scope": "simulation", "task": task, "attempts": result_attempts,
              "selected_id": identities[-1] if verdict == "pass" and attempts else None,
              "verdict": verdict, "reason": reason,
              "calibration": {"offset_mm": [0.0, 0.0, 0.0], "uncertainty_mm": 0.15},
              "probes": []}
    record = {"key": key, "line": line, "input_sha256": campaign.fingerprint(value),
              "status": "ok",
              "environment": {"python": "3.11.9", "mujoco": "3.3.7", "numpy": "2.3.5"},
              "result": result}
    return record, traces


def row(key="defaults", line=1, input_value=None, expect=None, source="stock"):
    return {"key": key, "line": line, "input": INPUT if input_value is None else input_value,
            "expect": expect, "source": source}


def write_run(run_dir, pairs):
    run_dir.mkdir(parents=True, exist_ok=True)
    summary = []
    traces_dir = run_dir / "traces"
    traces_dir.mkdir()
    for record, traces in pairs:
        summary.append(json.dumps(record, ensure_ascii=False, allow_nan=False))
        attempts = record.get("result", {}).get("attempts") or []
        for index, trace in enumerate(traces, 1):
            identity = attempts[index - 1]["id"] if index <= len(attempts) else trace["id"]
            name = "line_%04d_attempt_%02d_%s.json" % (record["line"], index, identity)
            payload = dict(trace, attempt=index)
            (traces_dir / name).write_text(
                json.dumps(payload, ensure_ascii=False, allow_nan=False), encoding="utf-8")
    (run_dir / "summary.jsonl").write_text("\n".join(summary) + "\n", encoding="utf-8")


def good_model(_value):
    return {"comparable": True, "attempt_id": ID, "checks": [], "issues": []}


def evaluate(rows, pairs, **options):
    out = scratch()
    run_dir = out / "run"
    write_run(run_dir, pairs)
    return check_campaign.evaluate(rows, run_dir, out, **options)


def by_key(report, key):
    found = [case for case in report["cases"] if case["key"] == key]
    assert len(found) == 1, [case["key"] for case in report["cases"]]
    return found[0]


def checks(case):
    return [issue["check"] for issue in case["issues"]]


class CleanRunTests(unittest.TestCase):
    def test_clean_case_passes_every_applicable_check(self):
        rows = [row(expect={"max_links": 1, "links": 1})]
        report = evaluate(rows, [make_record()], audit_model_fn=good_model)
        case = by_key(report, "defaults")
        self.assertEqual(case["outcome"], "pass")
        self.assertEqual(case["issues"], [])
        self.assertEqual(case["attempts"], 1)
        self.assertEqual(case["frames"], 5)
        self.assertEqual(case["consumption"][0]["links_total_mm"], 170.0)
        self.assertEqual(case["consumption"][0]["bar_remaining_mm"], 250.0)
        self.assertTrue(case["pose"][0]["within_tolerance"])
        self.assertTrue(case["model"]["comparable"])
        self.assertEqual(report["counts"]["passed"], 1)

    def test_unchecked_model_is_listed_as_uncovered_not_passed(self):
        report = evaluate([row()], [make_record()], audit_model_fn=None)
        case = by_key(report, "defaults")
        self.assertEqual(case["outcome"], "uncovered")
        self.assertEqual(case["issues"], [])
        self.assertEqual(case["uncovered"], [{"check": "model", "reason": "not_audited"}])
        self.assertIn({"case": "defaults", "line": 1, "check": "model",
                       "reason": "not_audited"}, report["uncovered"])

    def test_zero_attempts_are_not_applicable_not_failed(self):
        rows = [row(expect={"verdict": "fail", "reason": "unreachable"})]
        record, traces = make_record(attempts=0, verdict="fail", reason="unreachable")
        report = evaluate(rows, [(record, traces)], audit_model_fn=good_model)
        case = by_key(report, "defaults")
        self.assertEqual(case["outcome"], "pass")
        self.assertEqual(case["issues"], [])
        reasons = {item["check"] for item in case["not_applicable"]}
        self.assertEqual(reasons, {"pose", "resources", "model"})


class IdentityTests(unittest.TestCase):
    def test_changed_selected_id_names_the_field_and_both_ids(self):
        record, traces = make_record()
        record["result"]["selected_id"] = "f" * 20
        report = evaluate([row()], [(record, traces)], audit_model_fn=good_model)
        case = by_key(report, "defaults")
        self.assertEqual(case["outcome"], "fail")
        issue = next(item for item in case["issues"] if item["check"] == "identity.selected_id")
        self.assertEqual(issue["expected"], ID)
        self.assertEqual(issue["observed"], "f" * 20)
        self.assertEqual(issue["attempt"], 1)

    def test_failed_result_may_not_select_or_keep_a_model(self):
        record, traces = make_record(verdict="fail", reason="exhausted")
        record["result"]["selected_id"] = ID
        report = evaluate([row()], [(record, traces)], audit_model_fn=good_model)
        self.assertIn("identity.selected_id", checks(by_key(report, "defaults")))

    def test_attempt_identity_and_trace_identity_must_agree(self):
        record, traces = make_record()
        traces[0]["id"] = "b" * 20
        report = evaluate([row()], [(record, traces)], audit_model_fn=good_model)
        found = checks(by_key(report, "defaults"))
        self.assertIn("identity.trace_id", found)

    def test_environment_must_be_shared_by_the_batch(self):
        first, first_traces = make_record(key="one", line=1)
        second, second_traces = make_record(key="two", line=2)
        second["environment"] = dict(second["environment"], mujoco="3.3.6")
        rows = [row(key="one", line=1), row(key="two", line=2)]
        report = evaluate(rows, [(first, first_traces), (second, second_traces)],
                          audit_model_fn=good_model)
        self.assertIn("environment.consistency", checks(by_key(report, "two")))
        self.assertNotIn("environment.consistency", checks(by_key(report, "one")))


class ExpectationTests(unittest.TestCase):
    def test_expected_failure_counts_as_a_pass(self):
        rows = [row(expect={"verdict": "fail", "reason": "unreachable"})]
        record, traces = make_record(attempts=0, verdict="fail", reason="unreachable")
        case = by_key(evaluate(rows, [(record, traces)], audit_model_fn=good_model), "defaults")
        self.assertEqual(case["issues"], [])
        self.assertEqual(case["outcome"], "pass")

    def test_unexpected_verdict_names_both_values(self):
        rows = [row(expect={"verdict": "pass", "reason": "verified"})]
        record, traces = make_record(attempts=0, verdict="fail", reason="unreachable")
        case = by_key(evaluate(rows, [(record, traces)], audit_model_fn=good_model), "defaults")
        issue = next(item for item in case["issues"] if item["check"] == "expect.verdict")
        self.assertEqual((issue["expected"], issue["observed"]), ("pass", "fail"))
        self.assertIn("expect.reason", checks(case))

    def test_declared_link_limit_is_checked_per_attempt(self):
        rows = [row(expect={"max_links": 0, "links": 2})]
        record, traces = make_record()
        case = by_key(evaluate(rows, [(record, traces)], audit_model_fn=good_model), "defaults")
        self.assertIn("expect.max_links", checks(case))
        self.assertIn("expect.links", checks(case))

    def test_invalid_case_must_be_refused_with_the_declared_code(self):
        rows = [row(input_value=dict(INPUT, resources=dict(INPUT["resources"], bar_mm=-1)),
                    expect={"status": "invalid", "reason": "invalid_bar_mm"})]
        record = {"key": "defaults", "line": 1, "input_sha256": "0" * 64,
                  "status": "invalid", "environment": {}, "error": "invalid_bar_mm"}
        case = by_key(evaluate(rows, [(record, [])], audit_model_fn=good_model), "defaults")
        self.assertIn("record.input_sha256", checks(case))
        self.assertNotIn("expect.status", checks(case))
        self.assertNotIn("expect.reason", checks(case))


class ResourceTests(unittest.TestCase):
    def test_over_budget_links_and_grip_are_named(self):
        body = dict(ASSEMBLY, links_mm=[220.0, 220.0], grip_force_n=99.0)
        record, traces = make_record(assembly=body)
        report = evaluate([row()], [(record, traces)], audit_model_fn=good_model)
        case = by_key(report, "defaults")
        found = checks(case)
        self.assertIn("resources.hinges", found)
        self.assertIn("resources.bar_mm", found)
        self.assertIn("resources.grip_force_n", found)
        self.assertEqual(case["consumption"][0]["links_total_mm"], 440.0)

    def test_a_cut_shorter_than_the_minimum_is_named(self):
        body = dict(ASSEMBLY, links_mm=[39.0])
        record, traces = make_record(assembly=body)
        case = by_key(evaluate([row()], [(record, traces)], audit_model_fn=good_model), "defaults")
        self.assertIn("resources.min_cut_mm", checks(case))

    def test_assembly_must_keep_the_declared_mount_and_tool(self):
        body = dict(ASSEMBLY, base_mm=[0, -140], opening_mm=20)
        record, traces = make_record(assembly=body)
        case = by_key(evaluate([row()], [(record, traces)], audit_model_fn=good_model), "defaults")
        found = checks(case)
        self.assertIn("resources.base_mm", found)
        self.assertIn("resources.opening_mm", found)


class PoseTests(unittest.TestCase):
    def test_changed_measured_pose_names_the_case_attempt_and_frame(self):
        record, traces = make_record()
        traces[0]["frames"][3]["encoder_mm"][0] += 0.25
        report = evaluate([row()], [(record, traces)], audit_model_fn=good_model)
        case = by_key(report, "defaults")
        issue = next(item for item in case["issues"] if item["check"] == "pose.encoder_mm")
        self.assertEqual(issue["attempt"], 1)
        self.assertEqual(issue["frame_ms"], 30)
        self.assertEqual(issue["observed"], 0.25)
        self.assertIn("frames[3]", issue["evidence"])

    def test_swapped_axis_labels_are_reported_even_when_the_pose_matches(self):
        record, traces = make_record()
        axes = traces[0]["axes"]
        axes[0], axes[1] = axes[1], axes[0]
        case = by_key(evaluate([row()], [(record, traces)], audit_model_fn=good_model), "defaults")
        issue = next(item for item in case["issues"] if item["check"] == "pose.axis_order")
        self.assertEqual(issue["observed"], traces[0]["axes"])
        self.assertIn("turn_0", issue["expected"])

    def test_missing_trace_is_a_finding_and_keeps_the_next_case(self):
        first, first_traces = make_record(key="one", line=1)
        second, second_traces = make_record(key="two", line=2)
        out = scratch()
        run_dir = out / "run"
        write_run(run_dir, [(first, []), (second, second_traces)])
        rows = [row(key="one", line=1), row(key="two", line=2)]
        report = check_campaign.evaluate(rows, run_dir, out, audit_model_fn=good_model)
        self.assertIn("trace.missing", checks(by_key(report, "one")))
        self.assertEqual(by_key(report, "two")["outcome"], "pass")


class RunFileTests(unittest.TestCase):
    def test_broken_summary_line_does_not_stop_other_cases(self):
        second, second_traces = make_record(key="two", line=2)
        out = scratch()
        run_dir = out / "run"
        write_run(run_dir, [(second, second_traces)])
        lines = (run_dir / "summary.jsonl").read_text(encoding="utf-8").splitlines()
        (run_dir / "summary.jsonl").write_text("{\n" + lines[-1] + "\n", encoding="utf-8")
        rows = [row(key="one", line=1), row(key="two", line=2)]
        report = check_campaign.evaluate(rows, run_dir, out, audit_model_fn=good_model)
        self.assertIn("record.missing", checks(by_key(report, "one")))
        self.assertIn("record.json", [item["check"] for item in report["failures"]])
        self.assertEqual(by_key(report, "two")["outcome"], "pass")
        self.assertEqual(len(report["cases"]), 2)
        # A broken line is a batch finding: it must not be counted as a failed case.
        self.assertEqual(report["counts"]["batch_failures"], 1)
        self.assertEqual(report["counts"]["failed"], 1)

    def test_duplicate_summary_line_is_reported_without_losing_the_first(self):
        first, first_traces = make_record(key="one", line=1)
        out = scratch()
        run_dir = out / "run"
        write_run(run_dir, [(first, first_traces)])
        text = (run_dir / "summary.jsonl").read_text(encoding="utf-8")
        (run_dir / "summary.jsonl").write_text(text + text, encoding="utf-8")
        report = check_campaign.evaluate([row(key="one", line=1)], run_dir, out,
                                         audit_model_fn=good_model)
        self.assertEqual(by_key(report, "one")["outcome"], "pass")
        self.assertIn("record.duplicate_line",
                      [item["check"] for item in report["failures"]])


class ModelAndBaselineTests(unittest.TestCase):
    def test_recorded_model_issue_is_mapped_to_attempt_and_frame(self):
        record, traces = make_record()
        source = {"path": "pivot.json",
                  "document": {"input": INPUT, "mcp": {"attempts": record["result"]["attempts"]},
                               "view": {"result": copy.deepcopy(record["result"]),
                                        "traces": copy.deepcopy(traces)}}}
        report = {"comparable": True, "attempt_id": ID, "checks": [],
                  "issues": [{"field": "traces[0].frames[8].command_si[1]",
                              "detail": "plan_command_mismatch", "expected": 0.1,
                              "observed": 0.2}]}
        with patch.object(check_campaign.model_audit, "compare_runs", return_value=report):
            case = by_key(evaluate([row(source="baseline")], [(record, traces)],
                                   sources={"defaults": source}, audit_model_fn=None), "defaults")
        issue = next(item for item in case["issues"]
                     if item["check"] == "model.traces[0].frames[8].command_si[1]")
        self.assertEqual(issue["attempt"], 1)
        self.assertEqual(issue["frame_ms"], 80)

    def test_baseline_reproduction_difference_names_the_frame(self):
        record, traces = make_record()
        document = {"input": INPUT,
                    "view": {"result": copy.deepcopy(record["result"]),
                             "traces": copy.deepcopy(traces)}}
        document["view"]["traces"][0]["frames"][2]["encoder_mm"][0] += 0.5
        source = {"path": "case.json", "document": document}
        case = by_key(evaluate([row(source="baseline")], [(record, traces)],
                               sources={"defaults": source}, audit_model_fn=None), "defaults")
        issue = next(item for item in case["issues"]
                     if item["check"] == "reproduce.traces[0].frames[2].encoder_mm[0]")
        self.assertEqual(issue["frame_ms"], 20)
        self.assertAlmostEqual(issue["expected"] - issue["observed"], 0.5)

    def test_reproduce_echo_is_not_a_second_finding(self):
        record, traces = make_record()
        document = {"input": INPUT,
                    "view": {"result": copy.deepcopy(record["result"]),
                             "traces": copy.deepcopy(traces)}}
        traces[0]["frames"][2]["encoder_mm"][0] += 0.5
        case = by_key(evaluate([row(source="baseline")], [(record, traces)],
                               sources={"defaults": {"path": "case.json", "document": document}},
                               audit_model_fn=None), "defaults")
        found = [item["check"] for item in case["issues"]]
        self.assertIn("pose.encoder_mm", found)
        self.assertNotIn("reproduce.traces[0].frames[2].encoder_mm[0]", found)
        self.assertEqual(case["reproduce"]["differences"], 1)

    def test_sources_manifest_keeps_the_recorded_bytes_for_recheck(self):
        work = scratch()
        baseline = work / "base.json"
        baseline.write_text(json.dumps({"input": INPUT}), encoding="utf-8")
        raw = baseline.read_bytes()
        sources = {"base": {"document": {"input": INPUT}, "path": str(baseline),
                            "sha256": check_campaign.sha256(raw).hexdigest(), "entry": {}}}
        out = work / "out"
        out.mkdir()
        check_campaign.write_sources(sources, out)
        loaded = check_campaign.read_sources(out)
        self.assertEqual(loaded["base"]["document"], {"input": INPUT})
        baseline.write_text(json.dumps({"input": INPUT}) + " ", encoding="utf-8")
        with self.assertRaises(ValueError):
            check_campaign.read_sources(out)


class CliTests(unittest.TestCase):
    def test_stock_rows_are_complete_and_numbered(self):
        rows = check_campaign.stock_rows()
        self.assertEqual(len(rows), 25)
        self.assertEqual([item["line"] for item in rows], list(range(1, 26)))
        self.assertEqual(sum(1 for item in rows if item["expect"].get("status") == "invalid"), 6)
        self.assertTrue(all(isinstance(item["input"], dict) for item in rows))

    def test_cli_writes_report_and_recheck_finds_both_mutations(self):
        work = scratch()
        cases = work / "cases.jsonl"
        cases.write_text(json.dumps({"key": "defaults", "input": {"task": INPUT["task"]}}) + "\n",
                         encoding="utf-8")
        out = work / "out"

        self.assertEqual(check_campaign.main(["--cases", str(cases), "--out", str(out)]), 0)
        report = json.loads((out / "summary.json").read_text(encoding="utf-8"))
        self.assertEqual(report["schema"], check_campaign.SCHEMA)
        self.assertEqual(by_key(report, "defaults")["outcome"], "pass")
        self.assertIn("| `defaults` |", (out / "index.md").read_text(encoding="utf-8"))

        selected = work / "selected"
        shutil.copytree(out, selected)
        summary = selected / "run" / "summary.jsonl"
        records = [json.loads(line) for line in summary.read_text(encoding="utf-8").splitlines()]
        records[0]["result"]["selected_id"] = "f" * 20
        summary.write_text("".join(json.dumps(item) + "\n" for item in records), encoding="utf-8")
        selected_out = work / "selected-check"
        self.assertEqual(check_campaign.main(["--recheck", str(selected), "--out",
                                              str(selected_out)]), 1)
        selected_report = json.loads((selected_out / "summary.json").read_text(encoding="utf-8"))
        self.assertIn("identity.selected_id",
                      checks(by_key(selected_report, "defaults")))

        posed = work / "posed"
        shutil.copytree(out, posed)
        traces = sorted((posed / "run" / "traces").iterdir())
        document = json.loads(traces[0].read_text(encoding="utf-8"))
        document["frames"][5]["encoder_mm"][0] += 0.5
        traces[0].write_text(json.dumps(document), encoding="utf-8")
        posed_out = work / "posed-check"
        self.assertEqual(check_campaign.main(["--recheck", str(posed), "--out", str(posed_out)]), 1)
        posed_report = json.loads((posed_out / "summary.json").read_text(encoding="utf-8"))
        issue = next(item for item in by_key(posed_report, "defaults")["issues"]
                     if item["check"] == "pose.encoder_mm")
        self.assertEqual(issue["frame_ms"], 50)

    def test_cli_refuses_to_overwrite_an_existing_run(self):
        work = scratch()
        cases = work / "cases.jsonl"
        cases.write_text(json.dumps({"key": "defaults", "input": {"task": INPUT["task"]}}) + "\n",
                         encoding="utf-8")
        out = work / "out"
        self.assertEqual(check_campaign.main(["--cases", str(cases), "--out", str(out)]), 0)
        with self.assertRaises(SystemExit) as refused:
            check_campaign.main(["--cases", str(cases), "--out", str(out)])
        self.assertEqual(refused.exception.code, 2)


if __name__ == "__main__":
    unittest.main()
