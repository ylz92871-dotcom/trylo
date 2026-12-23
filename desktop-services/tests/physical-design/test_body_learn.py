"""Contract tests for the in-memory simulation selector. No dynamics oracle."""
import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "toolchain" / "physical-design"))
from body_learn import select, summarize


TASK = dict(start_mm=[-80, 0], target_mm=[80, 0], size_mm=30, mass_g=65,
            tray_inner_mm=90, rim_mm=12, hold_ms=400)
NEXT = dict(TASK, start_mm=[-65, 15], target_mm=[70, -30])
WEAK = dict(axes="xz", span_mm=220, opening_mm=42, grip_force_n=1.0,
            pad_friction=1.1, rail_y_mm=0)
STRONG = dict(WEAK, grip_force_n=6.0)
OTHER = dict(WEAK, axes="xyz", span_mm=320)
UPGRADE = dict(OTHER, grip_force_n=6.0)


def record(key, body, reason, task=TASK, verdict="fail"):
    return dict(id=key, body=body, task=task, verdict=verdict, reason=reason, metrics={})


SLIP = record("a1", WEAK, "slip")
PASS = record("a2", STRONG, "held", verdict="pass")


class LearnTest(unittest.TestCase):
    def test_rank_then_change_contact_not_just_rail(self):
        choices = [WEAK, dict(WEAK, span_mm=320), STRONG]
        self.assertEqual(select(choices, [], [], TASK)["body"], WEAK)
        for reason in ("no_grasp", "slip"):
            decision = select(choices, [record("a", WEAK, reason)], [], TASK)
            self.assertEqual(decision["body"], STRONG)
            self.assertIn(reason, decision["reason"])

    def test_terminal(self):
        for last in (PASS, record("lost", WEAK, "missing_observation", verdict="unknown")):
            self.assertIsNone(select([WEAK, STRONG], [last], [], TASK)["body"])
        self.assertIsNone(select([WEAK, dict(WEAK)], [SLIP], [], TASK)["body"])
        self.assertIsNone(select([], [], [], TASK)["body"])

    def test_transfer_uses_new_assembly_and_revocation(self):
        choices = [OTHER, UPGRADE]
        self.assertEqual(select(choices, [], [SLIP, PASS], NEXT)["body"], UPGRADE)
        memory = [SLIP, dict(PASS, revoked=True)]
        self.assertEqual(select(choices, [], memory, NEXT)["body"], OTHER)
        self.assertIn("a2", summarize(memory)["revoked_ids"])

    def test_counterexample_removes_escalation(self):
        contrary = record("b1", OTHER, "ok", NEXT, "pass")
        memory = [SLIP, PASS, contrary]
        self.assertEqual(select([OTHER, UPGRADE], [], memory, NEXT)["body"], OTHER)
        self.assertTrue(summarize(memory)["conflicts"])
        self.assertEqual(select([OTHER, UPGRADE], [], [SLIP, PASS], dict(NEXT, size_mm=40))["body"], OTHER)

    def test_wrong_transfer_falls_back(self):
        outcome = record("b1", UPGRADE, "not_released", NEXT)
        self.assertEqual(select([OTHER, UPGRADE], [outcome], [SLIP, PASS], NEXT)["body"], OTHER)
        json.dumps(summarize([SLIP, PASS, outcome]), allow_nan=False)

    def test_no_contact_is_not_a_force_measurement(self):
        missed = dict(record("a0", WEAK, "no_grasp"), metrics={"contact_samples": 0})
        different_gap = dict(WEAK, opening_mm=60)
        decision = select([WEAK, STRONG, different_gap], [missed], [], TASK)
        self.assertEqual(decision["body"], different_gap)
        self.assertFalse(summarize([missed, PASS])["rules"])

    def test_unknown_is_neither_force_evidence_nor_a_bridge_across_sessions(self):
        blind = record("blind", STRONG, "missing_observation", verdict="unknown")
        for interruption in (blind, dict(blind, revoked=True),
                             record("b", OTHER, "outside", NEXT)):
            with self.subTest(interruption=interruption["id"]):
                self.assertFalse(summarize([SLIP, interruption, PASS])["rules"])
        self.assertIsNone(select([WEAK, STRONG], [blind], [], TASK)["body"])

    def test_confounded_success_is_local_only(self):
        shifted = dict(STRONG, rail_y_mm=3)
        self.assertFalse(summarize([SLIP, dict(PASS, body=shifted)])["rules"])
        self.assertFalse(summarize([PASS, SLIP])["rules"])
        self.assertFalse(summarize([dict(SLIP, reason="outside"), PASS])["rules"])

    def test_duplicate_withdrawal_and_conflict_are_local_to_their_sources(self):
        source = [SLIP, PASS]
        self.assertEqual(summarize(source), summarize(source * 2))
        for index in range(2):
            repeated = source + [dict(source[index], revoked=True), source[index]]
            self.assertEqual(summarize(repeated)["revoked_ids"], [source[index]["id"]])
            self.assertFalse(summarize(repeated)["rules"])
        disputed = summarize(source + [dict(SLIP, verdict="unknown", reason="ambiguous")])
        self.assertFalse(disputed["rules"])
        self.assertEqual(disputed["disputed_ids"], ["a1"])
        alternate = dict(TASK, size_mm=28)
        more = [dict(a, id="z"+a["id"], task=alternate) for a in source]
        revoked = summarize([dict(SLIP, revoked=True), PASS] + more)
        self.assertEqual([r["source_ids"] for r in revoked["rules"]], [["za1", "za2"]])
        self.assertEqual(revoked["revoked_pairs"], [["a1", "a2"]])

    def test_weight_normalization_and_stock_boundary(self):
        choices = [OTHER, UPGRADE]
        memory = [SLIP, PASS]
        heavier = dict(NEXT, mass_g=130)
        self.assertEqual(select(choices, [], memory, heavier)["body"], OTHER)
        higher_force = dict(UPGRADE, grip_force_n=12)
        self.assertEqual(select(choices + [higher_force], [], memory, heavier)["body"], higher_force)
        self.assertEqual(select([], [], memory, NEXT)["body"], None)
        self.assertEqual(select([OTHER], [], memory, NEXT)["body"], OTHER)

    def test_disputed_hint_becomes_applicable_after_counterexample_retraction(self):
        contrary = record("b1", UPGRADE, "slip", NEXT)
        memory = [SLIP, PASS, contrary]
        self.assertFalse(summarize(memory)["rules"])
        self.assertEqual(summarize(memory)["conflicts"][0]["counterexample_ids"], ["b1"])
        self.assertEqual(select([OTHER, UPGRADE], [], memory, NEXT)["body"], OTHER)
        memory.append(dict(contrary, revoked=True))
        self.assertEqual(select([OTHER, UPGRADE], [], memory, NEXT)["body"], UPGRADE)

    def test_no_silent_trial_cap_and_no_mutation(self):
        options = [dict(WEAK, span_mm=220+i) for i in range(45)]
        options += [dict(options[0]), dict(options[-1])]
        original = json.dumps(options)
        attempts = []
        while True:
            suggestion = select(options, attempts, [], TASK)["body"]
            if suggestion is None:
                break
            self.assertNotIn(suggestion, [a["body"] for a in attempts])
            attempts.append(record(str(len(attempts)), suggestion, "outside"))
        self.assertEqual(len(attempts), 45)
        attempts[0]["body"]["rail_y_mm"] = 100
        self.assertEqual(original, json.dumps(options))

    def test_known_bad_initial_state_stops_this_task_only(self):
        wrong = record("bad", WEAK, "wrong_start")
        self.assertIsNone(select([WEAK, STRONG], [wrong], [], TASK)["body"])
        self.assertEqual(select([OTHER], [], [wrong], NEXT)["body"], OTHER)
        with self.assertRaisesRegex(ValueError, "attempt_task_mismatch"):
            select([OTHER], [SLIP], [], NEXT)

    def test_higher_friction_can_beat_a_higher_force(self):
        poor_pad = dict(WEAK, grip_force_n=8, pad_friction=.35)
        self.assertEqual(select([WEAK, poor_pad, STRONG], [SLIP], [], TASK)["body"], STRONG)

    def test_escalate_by_available_effort_then_learn_the_recovery(self):
        maximum = dict(STRONG, grip_force_n=14)
        choices = [WEAK, STRONG, maximum]
        self.assertEqual(select(choices, [SLIP], [], TASK)["body"], STRONG)
        failed = record("a2", STRONG, "slip")
        self.assertEqual(select(choices, [SLIP, failed], [], TASK)["body"], maximum)
        recovered = record("a3", maximum, "verified", TASK, "pass")
        memory = [SLIP, failed, recovered]
        self.assertEqual(select(choices, [], memory, TASK)["body"], maximum)
        self.assertEqual(summarize(memory)["rules"][0]["source_ids"], ["a2", "a3"])

    def test_episode_boundaries_and_id_collision(self):
        a = dict(SLIP, episode=1)
        b = dict(PASS, episode=2)
        self.assertFalse(summarize([a, b])["rules"])
        self.assertFalse(summarize([a, PASS])["rules"])
        self.assertTrue(summarize([dict(a, episode=2), b])["rules"])
        repeated = summarize([a, dict(b, episode=1), b])
        self.assertFalse(repeated["rules"])
        self.assertEqual(repeated["disputed_ids"], ["a2"])

    def test_preserve_geometry_when_increasing_support(self):
        others = [dict(OTHER, grip_force_n=14), STRONG]
        choice = select(others, [SLIP], [], TASK)
        self.assertEqual(choice["body"], STRONG)

    def test_stock_only_and_consistent_recommendation(self):
        first = select([OTHER, UPGRADE], [], [SLIP, PASS], NEXT)
        self.assertEqual(first["reason"], "transfer_contact_recovery")
        noisy = [dict(r, calibration={"offset_mm": [8, 8, 8]}, world={"friction_scale": 0})
                 for r in [SLIP, PASS]]
        self.assertEqual(select([OTHER, UPGRADE], [], noisy, NEXT), first)
        self.assertEqual(summarize(noisy), summarize([SLIP, PASS]))
        self.assertTrue(summarize(noisy)["advisory_only"])


if __name__ == "__main__":
    unittest.main()
