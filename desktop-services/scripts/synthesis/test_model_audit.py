"""The model receipt and the capture must describe the same trials, plan and frames."""
import copy
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from model_audit import audit_model, compare_runs, generate_pair

TASK = {"start_mm": [-80, 0], "target_mm": [80, 0]}
RETRY = dict(task=TASK, resources=dict(grip_forces_n=[1], hinges=2),
             world=dict(friction_scale=.334))
EXHAUSTED = dict(task=TASK, resources=dict(hinges=1, stroke_mm=0, grip_forces_n=[1]),
                 world=dict(friction_scale=.22))
BLOCKED = dict(task=TASK, resources=dict(bar_mm=0, stroke_mm=0))


class ModelAuditTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.model, cls.capture = generate_pair(RETRY)
        cls.exhausted, cls.exhausted_capture = generate_pair(EXHAUSTED)
        cls.blocked, cls.blocked_capture = generate_pair(BLOCKED)

    def test_independent_runs_agree_on_identity_plan_and_frames(self):
        report = compare_runs(self.model, self.capture)
        self.assertTrue(report["comparable"])
        self.assertEqual(report["issues"], [])
        self.assertEqual(report["attempt_id"], self.model["attempts"][-1]["id"])
        self.assertEqual(report["attempt_id"], self.capture["traces"][-1]["id"])
        self.assertEqual(self.capture["result"]["verdict"], "pass")
        self.assertEqual(len(self.capture["traces"]), 2)
        fields = {check["field"] for check in report["checks"]}
        for field in ("summary", "axes", "plan.duration_ms", "keyframe.ctrl",
                      "frames.count", "frames.t_ms", "selected_id"):
            self.assertIn(field, fields)

    def test_audit_entry_reproduces_the_pure_comparison(self):
        report = audit_model(RETRY)
        self.assertTrue(report["comparable"])
        self.assertEqual(report["issues"], [])
        self.assertEqual(report["attempt_id"], self.model["attempts"][-1]["id"])
        expected = compare_runs(self.model, self.capture)
        self.assertEqual(len(report["checks"]), len(expected["checks"]))

    def test_exhausted_keeps_the_last_model_but_selects_nothing(self):
        report = compare_runs(self.exhausted, self.exhausted_capture)
        self.assertTrue(report["comparable"])
        self.assertEqual(report["issues"], [])
        self.assertEqual((self.exhausted["verdict"], self.exhausted["reason"]),
                         ("fail", "exhausted"))
        self.assertIsNone(self.exhausted["selected_id"])
        last = self.exhausted["attempts"][-1]
        self.assertEqual(self.exhausted["last_model"]["attempt_id"], last["id"])
        self.assertEqual(report["attempt_id"], last["id"])
        self.assertNotEqual(last["verdict"], "pass")
        self.assertIsNone(self.exhausted_capture["result"]["selected_id"])

    def test_blocked_request_carries_no_model(self):
        report = compare_runs(self.blocked, self.blocked_capture)
        self.assertEqual(report["issues"], [])
        self.assertFalse(report["comparable"])
        self.assertIsNone(report["attempt_id"])
        self.assertNotIn("last_model", self.blocked)
        self.assertEqual((self.blocked["verdict"], self.blocked["reason"]),
                         ("fail", "unreachable"))
        self.assertEqual(self.blocked_capture["traces"], [])
        status = {check["field"]: check["ok"] for check in report["checks"]}
        self.assertTrue(status["last_model"])

    def test_blocked_result_may_not_gain_a_model(self):
        model = copy.deepcopy(self.blocked)
        model["last_model"] = {"attempt_id": "0" * 20}
        report = compare_runs(model, copy.deepcopy(self.blocked_capture))
        self.assertIn("last_model", self.fields(report))

    def test_truncated_plan_names_the_duration_field(self):
        model = copy.deepcopy(self.model)
        model["last_model"]["plan"].pop()
        report = compare_runs(model, copy.deepcopy(self.capture))
        issue = self.issue(report, "plan.duration_ms")
        truncated = sum(segment["duration_ms"] for segment in model["last_model"]["plan"])
        complete = sum(segment["duration_ms"] for segment in self.model["last_model"]["plan"])
        self.assertEqual(issue["expected"], truncated)
        self.assertEqual(issue["observed"], complete)
        self.assertLess(issue["expected"], issue["observed"])
        self.assertIn("plan.phases", self.fields(report))

    def test_permuted_drive_names_are_named_with_both_sequences(self):
        capture = copy.deepcopy(self.capture)
        axes = capture["traces"][-1]["axes"]
        axes[0], axes[1] = axes[1], axes[0]
        report = compare_runs(copy.deepcopy(self.model), capture)
        issue = self.issue(report, "axes")
        self.assertEqual(issue["expected"], ["turn_0", "reach", "wrist", "z", "left", "right"])
        self.assertEqual(issue["observed"], ["reach", "turn_0", "wrist", "z", "left", "right"])

    def test_cross_talked_trace_identity_is_named(self):
        capture = copy.deepcopy(self.capture)
        capture["traces"][-1]["id"] = capture["traces"][0]["id"]
        report = compare_runs(copy.deepcopy(self.model), capture)
        issue = self.issue(report, "traces[1].id")
        self.assertEqual(issue["expected"], self.model["attempts"][1]["id"])
        self.assertEqual(issue["observed"], self.model["attempts"][0]["id"])

    def test_cross_talked_model_identity_is_named(self):
        model = copy.deepcopy(self.model)
        model["last_model"]["attempt_id"] = model["attempts"][0]["id"]
        report = compare_runs(model, copy.deepcopy(self.capture))
        issue = self.issue(report, "attempt_id")
        self.assertEqual(issue["expected"], self.model["attempts"][1]["id"])
        self.assertEqual(issue["observed"], self.model["attempts"][0]["id"])

    def test_segment_duration_off_the_sample_base(self):
        model = copy.deepcopy(self.model)
        model["last_model"]["plan"][2]["duration_ms"] = 425
        fields = self.fields(compare_runs(model, copy.deepcopy(self.capture)))
        self.assertIn("plan.segments[2].duration_ms", fields)
        self.assertIn("plan.duration_ms", fields)

    def test_frame_time_base_is_checked_frame_by_frame(self):
        capture = copy.deepcopy(self.capture)
        capture["traces"][-1]["frames"][7]["t_ms"] = 71
        report = compare_runs(copy.deepcopy(self.model), capture)
        issue = self.issue(report, "frames.t_ms")
        self.assertEqual(issue["observed"], [7, 71])

    def test_keyframe_control_must_match_the_first_frame(self):
        capture = copy.deepcopy(self.capture)
        capture["traces"][-1]["frames"][0]["command_si"][3] += .01
        report = compare_runs(copy.deepcopy(self.model), capture)
        self.assertIn("keyframe.ctrl", self.fields(report))

    def test_detects_wrong_command_with_valid_vector_length(self):
        capture = copy.deepcopy(self.capture)
        capture["traces"][-1]["frames"][8]["command_si"][1] += .003
        report = compare_runs(self.model, capture)
        self.assertIn("frames[8].command_si[1]", self.fields(report))

    def test_swapping_phases_preserves_counts_but_changes_the_timeline(self):
        capture = copy.deepcopy(self.capture)
        frames = capture["traces"][-1]["frames"]
        left, right = frames[7], frames[-4]
        left["phase"], right["phase"] = right["phase"], left["phase"]
        self.assertIn("frames[7].phase", self.fields(compare_runs(self.model, capture)))

    def test_rejected_trial_has_no_model_but_its_frames_are_still_checked(self):
        capture = copy.deepcopy(self.capture)
        capture["traces"][0]["frames"][6]["effort_si"][1] = float("nan")
        self.assertIn("traces[0].frames[6].effort_si[1]",
                      self.fields(compare_runs(self.model, capture)))

    def test_selection_must_be_the_last_verified_attempt(self):
        model = copy.deepcopy(self.model)
        model["selected_id"] = model["attempts"][0]["id"]
        report = compare_runs(model, copy.deepcopy(self.capture))
        issue = self.issue(report, "selected_id")
        self.assertEqual(issue["expected"], self.model["attempts"][1]["id"])
        self.assertEqual(issue["observed"], self.model["attempts"][0]["id"])

    def test_capture_summary_mismatch_is_named(self):
        capture = copy.deepcopy(self.capture)
        capture["result"]["reason"] = "approximate"
        report = compare_runs(copy.deepcopy(self.model), capture)
        self.assertIn("summary.reason", self.fields(report))

    def test_request_refuses_external_model_or_plan(self):
        for extra in ({"xml": "<mujoco/>"}, {"model": {}}, {"plan": []}, {"output": "model"}):
            with self.subTest(extra=sorted(extra)):
                report = audit_model(dict(RETRY, **extra))
                self.assertFalse(report["comparable"])
                self.assertIsNone(report["attempt_id"])
                self.assertEqual(self.fields(report), ["request"])
                self.assertEqual(report["checks"], [])
        self.assertEqual(self.fields(audit_model(None)), ["request"])

    def test_invalid_input_is_reported_not_audited(self):
        report = audit_model({"task": {"start_mm": [1, 2, 3]}})
        self.assertFalse(report["comparable"])
        self.assertIsNone(report["attempt_id"])
        self.assertEqual(report["checks"], [])
        issue = self.issue(report, "request")
        self.assertEqual(issue["detail"], "invalid_input")
        self.assertEqual(issue["observed"], "invalid_start_mm")

    def fields(self, report):
        return [issue["field"] for issue in report["issues"]]

    def issue(self, report, field):
        found = [issue for issue in report["issues"] if issue["field"] == field]
        self.assertEqual(len(found), 1, [field, self.fields(report)])
        return found[0]


if __name__ == "__main__":
    unittest.main()
