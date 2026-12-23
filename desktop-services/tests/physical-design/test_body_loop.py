"""Exercise the complete assembly, control, observation and recovery chain."""
import sys
import unittest
import mujoco as mj
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "toolchain" / "physical-design"))
from body_loop import run_episode, simulate_body, study_bodies

MOVE = dict(start_mm=[-80, 0], target_mm=[80, 0])
SHIFT = dict(offset_mm=[4, -3, 2], friction_scale=.22)
DIAGONAL = dict(start_mm=[-80, 10], target_mm=[120, -34])


class BodyLoopTests(unittest.TestCase):
    def test_desktop_and_implicit_inventory_produce_the_same_evidence(self):
        from body_inputs import STOCK
        explicit = dict(STOCK, grip_forces_n=[1, 6, 14], openings_mm=[42., 60.])
        self.assertEqual(simulate_body(MOVE, stock=explicit, world=SHIFT),
                         simulate_body(MOVE, world=SHIFT))

    def test_manual_replay_uses_the_same_attempts_and_never_accepts_files(self):
        from body_loop import simulate_for_view
        request = dict(task=MOVE, world=SHIFT)
        manual = simulate_for_view(request)
        self.assertEqual(manual["result"], simulate_body(**request))
        ids = [a["id"] for a in manual["result"]["attempts"]]
        self.assertEqual([t["id"] for t in manual["traces"]], ids)
        for trace in manual["traces"]:
            frames = trace["frames"]
            self.assertEqual(set(frames[0]), {"t_ms", "phase", "tcp_mm", "gap_mm", "block_mm",
                                              "encoder_mm", "quat_wxyz", "finger_n", "touch",
                                              "finger_offsets_mm"})
            for sample in frames:
                left, right = sample["finger_offsets_mm"]
                self.assertAlmostEqual(right - left, sample["gap_mm"])
            for actual, encoder, offset in zip(frames[0]["tcp_mm"], frames[0]["encoder_mm"], SHIFT["offset_mm"]):
                self.assertAlmostEqual(actual - encoder, offset)
            self.assertEqual([f["t_ms"] for f in frames], list(range(0, len(frames)*10, 10)))
        self.assertEqual(simulate_for_view(dict(task=MOVE, world={"blind": True}))["traces"], [])
        with self.assertRaises(ValueError):
            simulate_for_view(dict(task=MOVE, xml="untrusted"))

    def test_reversed_drives_are_measured_before_replanning(self):
        records = []
        world = dict(offset_mm=[-4.3, 3.1, 1.5], reverse_x=True, reverse_y=True)
        result = run_episode(dict(task=DIAGONAL, world=world), [], capture=records.append)
        self.assertEqual(result["verdict"], "pass")
        trial, = records
        measurement = trial["attempt"]["calibration"]
        self.assertEqual(measurement["axis_sign"], dict(x=-1, y=-1, z=1))
        self.assertEqual(measurement["offset_mm"], world["offset_mm"])
        self.assertGreater(trial["plan"][0]["tcp_mm"][0], 0)
        self.assertLess(trial["plan"][0]["tcp_mm"][1], 0)
        self.assertEqual(trial["attempt"]["final_mm"][:2], DIAGONAL["target_mm"])

    def test_stock_limits_are_respected_when_recovery_is_impossible(self):
        stock = dict(axes=["xz"], spans_mm=[220], openings_mm=[42],
                     grip_forces_n=[1], pad_frictions=[1.1])
        r = simulate_body(MOVE, stock=stock, world=SHIFT)
        self.assertEqual((r["verdict"], r["reason"]), ("fail", "exhausted"))
        self.assertEqual(len(r["attempts"]), 1)
        self.assertEqual(r["attempts"][0]["final_mm"][:2], MOVE["start_mm"])

    def test_export_opens_at_rest_and_replays_from_the_supplied_controls(self):
        from body_execute import simulate
        from body_model import judge
        from body_observation import observe
        result = simulate_body(DIAGONAL, world=SHIFT, output="model")
        exported = result["last_model"]
        model = mj.MjModel.from_xml_string(exported["xml"])
        data = mj.MjData(model)
        mj.mj_forward(model, data)
        self.assertAlmostEqual(data.joint("z").qpos[0], .14)
        self.assertFalse(any(c.dist < -.00001 for c in data.contact))
        mj.mj_resetDataKeyframe(model, data, model.key("start").id)
        for name in ("x", "y", "z", "left", "right"):
            self.assertEqual(data.actuator(name).ctrl[0], data.joint(name).qpos[0])
        frames = simulate(exported["xml"], exported["plan"])
        observed = [observe(row, False) for row in frames]
        self.assertEqual(judge(result["task"], observed)["verdict"], "pass")

    def test_rebuild_from_observations(self):
        records = []
        result = run_episode(dict(task=MOVE, world=SHIFT), [], capture=records.append)
        self.assertEqual(result["verdict"], "pass")
        first, recovered = result["attempts"]
        self.assertEqual(first["verdict"], "fail")
        self.assertEqual(first["body"]["axes"], "xz")
        self.assertGreater(recovered["body"]["grip_force_n"], first["body"]["grip_force_n"])
        self.assertGreater(recovered["metrics"]["peak_bottom_mm"], 12)
        self.assertGreaterEqual(recovered["metrics"]["hold_ms"], 400)
        self.assertEqual(len(records), 2)
        from body_model import judge
        trace = records[-1]["observations"]
        highest = max(trace, key=lambda frame: frame["block_mm"][2])
        self.assertTrue(all(force > 0 for force in highest["finger_n"]))
        self.assertEqual(recovered["metrics"]["loaded_samples"],
                         sum(f["block_mm"][2]-f["half_extent_mm"][2] > 1.3 for f in trace))
        # Keep plausible geometry and total force while unloading one jaw.
        highest["finger_n"] = [sum(highest["finger_n"]), 0]
        self.assertNotEqual(judge(result["task"], trace)["verdict"], "pass")
        del highest["finger_n"]
        self.assertEqual(judge(result["task"], trace)["verdict"], "unknown")
        self.assertNotEqual(records[0]["xml"], records[1]["xml"])
        self.assertEqual(records[0]["frames"][0]["block_mm"], [-80, 0, 15])
        self.assertTrue(all(not row["frames"][-1]["touch"] for row in records))
        for row in records:
            energy = row["attempt"]["electrical"]
            self.assertEqual(energy["duration_ms"], row["frames"][-1]["t_ms"])
            self.assertGreater(energy["copper_loss_j"], 0)
        for observed, actual in zip(recovered["calibration"]["offset_mm"], SHIFT["offset_mm"]):
            self.assertAlmostEqual(observed, actual, delta=.15)

    def test_transfer_then_withdraw(self):
        one = dict(task=MOVE, world=SHIFT)
        two = dict(task=DIAGONAL, world=dict(offset_mm=[-2, 5, 0], friction_scale=.22))
        result = study_bodies([one, two, dict(two, withdraw=[1, 2])])
        original, transfer, fresh = result["episodes"]
        self.assertEqual(len(original["attempts"]), 2)
        best, = transfer["attempts"]
        self.assertEqual(best["body"]["axes"], "xyz")
        self.assertEqual(best["body"]["span_mm"], 320)
        self.assertEqual(best["choice"], "transfer_contact_recovery")
        self.assertEqual(len(fresh["attempts"]), 2)
        self.assertEqual(fresh["verdict"], "pass")
        self.assertEqual(len(result["learning"]["revoked_ids"]), 3)

    def test_counterexample_stops_transfer_without_explicit_withdrawal(self):
        low = dict(task=MOVE, world=SHIFT)
        cheap = dict(task=DIAGONAL, stock=dict(grip_forces_n=[1]))
        result = study_bodies([low, cheap, dict(task=DIAGONAL)])
        self.assertTrue(result["learning"]["conflicts"])
        self.assertFalse(result["learning"]["rules"])
        self.assertEqual(result["episodes"][-1]["attempts"][0]["body"]["grip_force_n"], 1)

    def test_ignorance_is_not_success(self):
        blind = simulate_body(MOVE, world={"blind": True})
        self.assertEqual(blind["verdict"], "unknown")
        self.assertFalse(blind["attempts"])
        limited = simulate_body(DIAGONAL, stock={"axes": ["xz"]})
        self.assertEqual(limited["reason"], "no_feasible_body")
        self.assertFalse(limited["attempts"])

    def test_bad_requests(self):
        for request in [dict(task=MOVE, world={"offset_mm": [9, 0, 0]}),
                        dict(task=MOVE, stock={"axes": ["xyz"], "xml": "x"}),
                        dict(task=dict(MOVE, mass_g=False)), dict(task=dict(MOVE, hold_ms=-1))]:
            with self.assertRaises(ValueError):
                simulate_body(**request)
        with self.assertRaises(ValueError):
            study_bodies([dict(task=MOVE, withdraw=[1])])


if __name__ == "__main__":
    unittest.main()
