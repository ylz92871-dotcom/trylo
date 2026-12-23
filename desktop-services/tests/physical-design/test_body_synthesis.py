"""Tasks provide endpoints and raw inventory. No arm type or motion path is supplied."""
import math
from pathlib import Path
import sys
import unittest
from xml.etree import ElementTree

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "toolchain" / "physical-design"))
from body_synthesis import synthesize_body, synthesize_for_view
from body_chain import execute
from body_model import judge
from body_observation import observe

TASK = dict(start_mm=[-80, 0], target_mm=[80, 0])


class SynthesisTests(unittest.TestCase):
    def test_single_pivot_cut_to_radius_and_replay(self):
        result = synthesize_body(TASK, output="model")
        self.assertEqual(result["verdict"], "pass", result)
        last = result["attempts"][-1]
        self.assertEqual(result["selected_id"], last["id"])
        self.assertEqual(last["assembly"]["links_mm"], [170.0])
        model = result["last_model"]
        self.assertEqual(model["attempt_id"], last["id"])
        tree = ElementTree.fromstring(model["xml"])
        self.assertIsNotNone(tree.find(".//freejoint[@name='block']"))
        self.assertIsNone(tree.find(".//weld"))
        self.assertEqual(tree.find(".//joint[@name='turn_0']").get("type"), "hinge")
        frames = execute(model["xml"], model["plan"])
        verdict = judge(result["task"], [observe(f, False) for f in frames], require_load=True)
        self.assertEqual(verdict["verdict"], "pass")
        self.assertEqual(verdict["metrics"], last["metrics"])
        self.assertGreaterEqual(last["metrics"]["hold_ms"], 400)

    def test_material_and_observation_limits_are_real(self):
        for resources in (dict(hinges=0, stroke_mm=0), dict(bar_mm=60, stroke_mm=0)):
            result = synthesize_body(TASK, resources)
            self.assertEqual(result["reason"], "unreachable")
            self.assertIsNone(result["selected_id"])
            self.assertFalse(result["attempts"])
        blind = synthesize_body(TASK, world={"blind": True})
        self.assertEqual((blind["verdict"], blind["reason"]), ("unknown", "missing_observation"))
        self.assertIsNone(blind["selected_id"])

    def test_asymmetric_reach_changes_topology(self):
        task = dict(TASK, target_mm=[112, 24])
        for stroke, links in [(0, 2), (90, 1)]:
            with self.subTest(stroke=stroke):
                result = synthesize_body(task, dict(stroke_mm=stroke, hinges=links))
                self.assertEqual(result["verdict"], "pass", result)
                body = result["attempts"][-1]["assembly"]
                self.assertEqual(len(body["links_mm"]), links)
                self.assertEqual(body["stroke_mm"], stroke)
                self.assertTrue(all(0 < length <= 240 for length in body["links_mm"]))
                self.assertGreaterEqual(sum(body["links_mm"]) + stroke, math.hypot(112, 174) - 1e-7)

    def test_three_links_when_no_long_blanks_are_available(self):
        result = synthesize_body(TASK, dict(max_link_mm=62, stroke_mm=0, hinges=3))
        self.assertEqual(result["verdict"], "pass", result)
        lengths = result["attempts"][-1]["assembly"]["links_mm"]
        self.assertEqual(len(lengths), 3)
        self.assertLessEqual(max(lengths), 62)
        self.assertAlmostEqual(sum(lengths), 170)

    def test_observed_failure_drives_rebuild(self):
        result = synthesize_body(TASK, dict(grip_forces_n=[1, 6]), world=dict(friction_scale=.22))
        self.assertEqual([a["reason"] for a in result["attempts"]], ["no_grasp", "verified"])
        self.assertEqual(result["attempts"][1]["choice"], "increase_grip")
        self.assertNotIn("last_model", result)

    def test_slide_alone_and_calibrated_installation(self):
        result = synthesize_body(TASK, dict(hinges=0, base_mm=[-120, 0], stroke_mm=250))
        self.assertEqual(result["verdict"], "pass")
        self.assertEqual(result["attempts"][0]["assembly"]["links_mm"], [])
        result = synthesize_body(TASK, world=dict(offset_mm=[4, -3, 2], friction_scale=.22))
        self.assertEqual(result["calibration"]["offset_mm"], [4, -3, 2])
        self.assertEqual(result["verdict"], "pass")
        self.assertEqual(result["attempts"][-1]["assembly"]["stroke_mm"], 100)

    def test_structural_retry_without_stronger_motors(self):
        request = dict(task=TASK, resources=dict(grip_forces_n=[1], hinges=2), world=dict(friction_scale=.334))
        summary = synthesize_body(**request)
        self.assertNotIn("traces", summary)
        view = synthesize_for_view(request)
        self.assertEqual(view["result"], summary)
        first, second = summary["attempts"]
        self.assertEqual((first["reason"], second["reason"]), ("slip", "verified"))
        self.assertEqual(second["choice"], "change_chain")
        self.assertEqual([a["assembly"]["grip_force_n"] for a in (first, second)], [1, 1])
        for attempt, trace in zip((first, second), view["traces"], strict=True):
            self.assertEqual(trace["id"], attempt["id"])
            self.assertEqual(len(trace["frames"]), attempt["metrics"]["samples"])
            self.assertTrue(any(f["command_si"] != f["joints_si"] for f in trace["frames"]))
            for f in trace["frames"]:
                for field in ("command_si", "joints_si", "effort_si"):
                    self.assertEqual(len(f[field]), len(trace["axes"]))
        self.assertNotIn("reach", view["traces"][0]["axes"])
        self.assertIn("reach", view["traces"][1]["axes"])
        self.assertEqual(summary["selected_id"], second["id"])

    def test_exhaustion_never_publishes_a_failed_arm_as_selected(self):
        result = synthesize_body(TASK, dict(hinges=1, stroke_mm=0, grip_forces_n=[1]),
                                 world=dict(friction_scale=.22), output="model")
        self.assertEqual((result["verdict"], result["reason"]), ("fail", "exhausted"))
        self.assertIsNone(result["selected_id"])
        self.assertEqual(result["last_model"]["attempt_id"], result["attempts"][0]["id"])

    def test_disallows_external_or_ambiguous_parts(self):
        for invalid in ({"xml": "hi"}, {"hinges": True}, {"bar_mm": float("nan")},
                        {"base_mm": [1]}, {"stroke_mm": -1}, {"grip_forces_n": [True]}):
            with self.assertRaises(ValueError):
                synthesize_body(TASK, invalid)
        with self.assertRaises(ValueError):
            synthesize_body(TASK, world={"reverse_x": True})
