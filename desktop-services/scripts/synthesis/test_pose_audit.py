"""Pose audit against measured frames. Run with: python -I -B -m unittest discover -s <this dir>."""
from copy import deepcopy
import json
from math import pi
from pathlib import Path
import sys
import unittest
from xml.etree import ElementTree

HERE = Path(__file__).resolve()
sys.path.insert(0, str(HERE.parent))
sys.path.insert(0, str(HERE.parents[2] / "toolchain" / "physical-design"))
from body_chain import assemble, execute
from pose_audit import DECIMALS, TOLERANCE_MM, audit_pose, axis_names, expected_pose

TASK = dict(start_mm=[-80, 0], target_mm=[80, 0], size_mm=30, mass_g=65,
            tray_inner_mm=90, rim_mm=12, hold_ms=400)
HALF_MM = 21.
CASES = HERE.parents[3] / "_workspace" / "artifacts" / "trylo-body-synthesis-20261212" / "cases"
LONG_LINK = [103.46496991735899, 103.46496991735899]
SHORT_LINKS = [56.666666666666664]*3
MOUNTED = [4, -3, 2]


def build(links, stroke, turns, *, offset=(0, 0, 0), wrist=0., moves=None):
    """A real MuJoCo trace. The engine, not the planner or this audit, supplies the poses."""
    body = dict(base_mm=[0, -150], links_mm=list(links), stroke_mm=stroke,
                grip_force_n=1., pad_friction=1.1, opening_mm=42)
    world = dict(offset_mm=list(offset), friction_scale=1., blind=False)
    xml = assemble(TASK, body, world)
    axes = [row.attrib["name"] for row in ElementTree.fromstring(xml).find("actuator")]
    if moves is None:
        moves = [("approach", turns, .6, wrist, 140, 400),
                 ("transfer", [value*.4 for value in turns], .3, wrist, 120, 400),
                 ("observe", [value*.4 for value in turns], .3, wrist, 120, 200)]

    steps = []
    for phase, values, reach, joint, z_mm, ms in moves:
        ctrl = [*values]
        if stroke:
            ctrl.append(reach*stroke/1000)
        if links:
            ctrl.append(joint)
        steps.append(dict(phase=phase, duration_ms=ms,
                          ctrl=[*ctrl, z_mm/1000, HALF_MM/1000, HALF_MM/1000]))
    return body, dict(id="synthetic", axes=axes, frames=execute(xml, steps, capture=True))


def joints(trace, frame, axes=None):
    return dict(zip(axes or trace["axes"], frame["joints_si"]))


def deviations(body, trace, offset=(0, 0, 0), axes=None):
    """Per-frame max axis deviation of the hand pose, using the separately anchored FK."""
    encoder, tcp = [], []
    for frame in trace["frames"]:
        pose = expected_pose(body, joints(trace, frame, axes), list(offset))
        encoder.append(max(abs(a-b) for a, b in zip(pose["encoder_mm"], frame["encoder_mm"])))
        tcp.append(max(abs(a-b) for a, b in zip(pose["tcp_mm"], frame["tcp_mm"])))
    return encoder, tcp


def expected_worst(body, trace, offset=(0, 0, 0), axes=None):
    """The field, time and value the report must select as the worst deviation."""
    encoder, tcp = deviations(body, trace, offset, axes)
    times = [frame["t_ms"] for frame in trace["frames"]]
    if max(tcp) > max(encoder):
        return "tcp", times[tcp.index(max(tcp))], round(max(tcp), DECIMALS)
    return "encoder", times[encoder.index(max(encoder))], round(max(encoder), DECIMALS)


class PoseAuditTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.traces = {
            "static": (*build([], 0, []), [0, 0, 0]),
            "slide": (*build([], 250, []), [0, 0, 0]),
            "one": (*build([170.], 0, [0.9]), [0, 0, 0]),
            "two": (*build(LONG_LINK, 0, [0.8, -0.55]), [0, 0, 0]),
            "three": (*build(SHORT_LINKS, 0, [0.55, 0.45, -0.35]), [0, 0, 0]),
            "mounted": (*build([74.54225849346628], 100, [0.7], offset=MOUNTED), MOUNTED),
            "ramp": (*build([170.], 0, [1.2],
                            moves=[("approach", [1.2], 0, 0., 140, 800),
                                   ("observe", [1.2], 0, 0., 140, 200)]), [0, 0, 0]),
        }

    def test_every_chain_matches_the_measured_pose(self):
        for name in ("static", "slide", "one", "two", "three"):
            with self.subTest(chain=name):
                body, trace, offset = self.traces[name]
                self.assertEqual(axis_names(body), trace["axes"])
                report = audit_pose(body, trace, offset)
                self.assertTrue(report["usable"], report)
                self.assertIsNone(report["reason"])
                self.assertEqual(report["samples"], len(trace["frames"]))
                self.assertEqual(report["first_ms"], 0)
                self.assertEqual(report["last_ms"], trace["frames"][-1]["t_ms"])
                self.assertLessEqual(report["encoder_max_mm"], TOLERANCE_MM)
                self.assertLessEqual(report["tcp_max_mm"], TOLERANCE_MM)
                self.assertIsNone(report["wrist_max_deg"])
                self.assertTrue(report["axis_order"])
                self.assertTrue(report["within_tolerance"], report)
                # A zero at the reported precision names no frame.
                self.assertIsNone(report["worst_ms"])
                self.assertIsNone(report["worst_field"])

    def test_first_and_last_frames_match_individually(self):
        for name, (body, trace, offset) in self.traces.items():
            with self.subTest(chain=name):
                for frame in (trace["frames"][0], trace["frames"][-1]):
                    pose = expected_pose(body, joints(trace, frame), offset)
                    self.assertLess(max(abs(a-b) for a, b in zip(pose["encoder_mm"], frame["encoder_mm"])),
                                    TOLERANCE_MM)
                    self.assertLess(max(abs(a-b) for a, b in zip(pose["tcp_mm"], frame["tcp_mm"])),
                                    TOLERANCE_MM)

    def test_mount_offset_turns_with_the_wrist(self):
        body, trace, offset = self.traces["mounted"]
        report = audit_pose(body, trace, offset)
        self.assertTrue(report["usable"], report)
        self.assertLessEqual(report["tcp_max_mm"], TOLERANCE_MM)
        self.assertEqual(report["wrist_max_deg"], 0.0)
        self.assertTrue(report["within_tolerance"])

        posed = [(frame, expected_pose(body, joints(trace, frame), offset)) for frame in trace["frames"]]
        headings = [pose["wrist_rad"] for _, pose in posed]
        self.assertGreater(max(headings)-min(headings), .6)
        # The recorded tool point follows the wrist. A world-fixed offset would not.
        frame, pose = max(posed, key=lambda pair: abs(pair[1]["wrist_rad"]))
        self.assertGreater(abs(pose["wrist_rad"]), .5)
        fixed = [frame["encoder_mm"][0]+offset[0], frame["encoder_mm"][1]+offset[1],
                 frame["encoder_mm"][2]+offset[2]]
        self.assertGreater(max(abs(a-b) for a, b in zip(fixed, frame["tcp_mm"])), 2)

    def test_wrong_wrist_reading_is_located(self):
        body, trace, offset = self.traces["mounted"]
        worn = deepcopy(trace)
        for frame in worn["frames"]:
            frame["joints_si"][trace["axes"].index("wrist")] += .4
        report = audit_pose(body, worn, offset)
        self.assertFalse(report["within_tolerance"])
        self.assertGreater(report["tcp_max_mm"], 1.5)
        self.assertGreater(report["wrist_max_deg"], 20)
        field, time, value = expected_worst(body, worn, offset)
        self.assertEqual((report["worst_field"], report["worst_ms"]), (field, time))
        self.assertEqual(report[field + "_max_mm"], value)

    def test_swapped_axis_labels_are_located(self):
        body, trace, offset = self.traces["two"]
        swapped = ["turn_1", "turn_0", "wrist", "z", "left", "right"]
        worn = dict(trace, axes=swapped)
        report = audit_pose(body, worn, offset)
        self.assertTrue(report["usable"], report)
        self.assertFalse(report["axis_order"])
        self.assertFalse(report["within_tolerance"])
        self.assertGreater(report["tcp_max_mm"], 100)
        field, time, value = expected_worst(body, worn, offset, axes=swapped)
        self.assertEqual((report["worst_field"], report["worst_ms"], report["tcp_max_mm"]),
                         (field, time, value))

    def test_consistent_axis_permutation_is_not_a_pose_defect(self):
        body, trace, offset = self.traces["two"]
        swapped = ["turn_1", "turn_0", "wrist", "z", "left", "right"]
        worn = dict(trace, axes=swapped,
                    frames=[dict(frame, joints_si=[frame["joints_si"][1], frame["joints_si"][0],
                                                   *frame["joints_si"][2:]]) for frame in trace["frames"]])
        report = audit_pose(body, worn, offset)
        self.assertTrue(report["usable"], report)
        self.assertFalse(report["axis_order"])
        self.assertLessEqual(max(report["encoder_max_mm"], report["tcp_max_mm"]), TOLERANCE_MM)
        self.assertTrue(report["within_tolerance"])

    def test_degrees_in_a_radian_field_are_located(self):
        body, trace, offset = self.traces["ramp"]
        clean = audit_pose(body, trace, offset)
        self.assertTrue(clean["within_tolerance"], clean)
        worn = deepcopy(trace)
        for frame in worn["frames"]:
            frame["joints_si"][0] *= 180/pi
        report = audit_pose(body, worn, offset)
        self.assertFalse(report["within_tolerance"])
        self.assertGreater(report["tcp_max_mm"], 100)
        field, time, value = expected_worst(body, worn, offset)
        self.assertEqual((report["worst_field"], report["worst_ms"], report["tcp_max_mm"]),
                         (field, time, value))
        self.assertLess(time, worn["frames"][-1]["t_ms"])

    def test_one_edited_frame_is_located(self):
        body, trace, offset = self.traces["two"]
        index = 55
        worn = deepcopy(trace)
        frame = worn["frames"][index]
        frame["tcp_mm"] = [frame["tcp_mm"][0]+7, frame["tcp_mm"][1], frame["tcp_mm"][2]]
        frame["encoder_mm"] = [frame["encoder_mm"][0], frame["encoder_mm"][1], frame["encoder_mm"][2]-4]
        report = audit_pose(body, worn, offset)
        self.assertFalse(report["within_tolerance"])
        self.assertEqual((report["tcp_max_mm"], report["encoder_max_mm"]), (7.0, 4.0))
        self.assertEqual((report["worst_field"], report["worst_ms"]), ("tcp", 550))
        self.assertEqual((report["tcp_worst_ms"], report["encoder_worst_ms"]), (550, 550))
        # The edit stays local: trailing frames and the window around it keep matching.
        for window in (worn["frames"][index-1:index+2], worn["frames"][index+1:index+4]):
            partial = audit_pose(body, dict(worn, frames=window), offset)
            self.assertTrue(partial["usable"], partial)
            self.assertEqual(partial["samples"], len(window))
        clean = audit_pose(body, dict(worn, frames=worn["frames"][index+1:index+4]), offset)
        self.assertTrue(clean["within_tolerance"], clean)
        self.assertEqual(clean["worst_ms"], None)

    def test_unusable_traces_never_report_a_match(self):
        body, trace, offset = self.traces["two"]
        broken = {
            "missing_frames": dict(trace, frames=[]),
            "invalid_trace": [trace["frames"][0]],
            "axis_mismatch": dict(trace, axes=["x", "turn_0", "wrist", "z", "left", "right"]),
            "missing_joints": dict(trace, frames=[{k: v for k, v in trace["frames"][4].items()
                                                  if k != "joints_si"}]),
            "missing_tcp": dict(trace, frames=[{k: v for k, v in trace["frames"][4].items()
                                               if k != "tcp_mm"}]),
            "invalid_sample_time": dict(trace, frames=trace["frames"][:4] + trace["frames"][5:]),
            "invalid_frame": dict(trace, frames=[dict(trace["frames"][4], valid=False)]),
        }
        for reason, worn in broken.items():
            with self.subTest(reason=reason):
                report = audit_pose(body, worn, offset)
                self.assertFalse(report["usable"])
                self.assertEqual(report["reason"], reason)
                self.assertEqual(report["samples"], 0)
                self.assertIsNone(report["encoder_max_mm"])
                self.assertIsNone(report["tcp_max_mm"])
                self.assertIsNone(report["worst_ms"])
                self.assertIsNone(report["within_tolerance"])

    def test_reported_values_keep_six_decimals(self):
        body, trace, offset = self.traces["two"]
        worn = deepcopy(trace)
        worn["frames"][3]["tcp_mm"] = [worn["frames"][3]["tcp_mm"][0]+.0001234567,
                                       worn["frames"][3]["tcp_mm"][1], worn["frames"][3]["tcp_mm"][2]]
        report = audit_pose(body, worn, offset)
        for key in ("encoder_max_mm", "tcp_max_mm"):
            value = report[key]
            self.assertIsInstance(value, float)
            self.assertEqual(value, round(value, DECIMALS))
        self.assertEqual(report["tcp_max_mm"], 0.000123)
        self.assertEqual(report["worst_ms"], 30)

    def test_rounding_is_for_display_only(self):
        body, trace, offset = self.traces["two"]
        worn = deepcopy(trace)
        worn["frames"][3]["tcp_mm"][2] += TOLERANCE_MM + 0.0000004
        result = audit_pose(body, worn, offset)
        self.assertEqual(result["tcp_max_mm"], TOLERANCE_MM)
        self.assertFalse(result["within_tolerance"])
        self.assertEqual(result["worst_ms"], 30)

    def test_missing_validity_is_not_a_measured_pose(self):
        body, trace, offset = self.traces["two"]
        worn = deepcopy(trace)
        del worn["frames"][3]["valid"]
        self.assertFalse(audit_pose(body, worn, offset)["usable"])

    def test_recorded_cases_match_their_measured_pose(self):
        if not (CASES / "index.json").is_file():
            self.skipTest("recorded sample archive is not present")
        for name in ("linear", "pivot", "elbow", "short", "polar"):
            with self.subTest(case=name):
                case = json.loads((CASES / f"{name}.json").read_text(encoding="utf-8"))
                result = case["view"]["result"]
                offset = result["calibration"]["offset_mm"]
                if "world" in case["input"]:
                    self.assertEqual(offset, case["input"]["world"]["offset_mm"])
                for attempt, trace in zip(result["attempts"], case["view"]["traces"], strict=True):
                    self.assertEqual(trace["id"], attempt["id"])
                    report = audit_pose(attempt["assembly"], trace, offset)
                    self.assertTrue(report["usable"], report)
                    self.assertTrue(report["within_tolerance"], report)
                    self.assertEqual(report["samples"], len(trace["frames"]))
                    self.assertEqual(report["samples"], attempt["metrics"]["samples"])
                    self.assertTrue(report["axis_order"])
                    self.assertIsNone(report["worst_ms"])


if __name__ == "__main__":
    unittest.main()
