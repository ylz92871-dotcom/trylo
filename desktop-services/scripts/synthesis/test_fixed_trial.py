"""Locked retests keep the selected assembly, its final commands and the original calibration."""
from copy import deepcopy
from hashlib import sha256
import json
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parents[1] / "toolchain" / "physical-design"))

import body_chain
import body_synthesis
import fixed_trial
from fixed_trial import freeze, repeat

TASK = dict(start_mm=[-80, 0], target_mm=[80, 0])
RETRY = dict(task=TASK, resources=dict(grip_forces_n=[1], hinges=2), world=dict(friction_scale=.334))
POLAR = dict(task=TASK, world=dict(offset_mm=[4, -3, 2], friction_scale=.22))
EXHAUSTED = dict(task=TASK, resources=dict(hinges=1, stroke_mm=0, grip_forces_n=[1]),
                 world=dict(friction_scale=.22))


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False,
                      allow_nan=False).encode("utf-8")


class FixedTrialTests(unittest.TestCase):
    def test_altered_internal_plan_cannot_claim_the_original_fingerprint(self):
        trial = freeze(dict(task=TASK))
        trial._plan[-1]["duration_ms"] += 10
        with self.assertRaisesRegex(ValueError, "invalid_frozen_trial"):
            repeat(trial)

    @classmethod
    def setUpClass(cls):
        cls.retry = freeze(RETRY)
        cls.polar = freeze(POLAR)

    def test_original_replay_restores_the_passing_evidence(self):
        for frozen in (self.retry, self.polar):
            with self.subTest(attempt=frozen.attempt_id):
                result = repeat(frozen)
                self.assertEqual((result["verdict"], result["reason"]), ("pass", "verified"))
                self.assertEqual(result["metrics"], frozen.metrics)
                self.assertEqual(result["plan_sha256"], frozen.plan_sha256)
                self.assertEqual(result["assembly_sha256"], frozen.assembly_sha256)

        self.assertEqual(self.retry.assembly["grip_force_n"], 1.0)
        self.assertEqual(self.retry.assembly["links_mm"], [70.0])
        self.assertEqual(self.retry.assembly["stroke_mm"], 100)
        self.assertEqual(self.polar.assembly["grip_force_n"], 6.0)
        self.assertEqual(self.polar.calibration["offset_mm"], [4, -3, 2])

    def test_default_resources_and_world_can_be_frozen(self):
        frozen = freeze(dict(task=TASK))
        self.assertEqual(frozen.world, dict(offset_mm=[0, 0, 0], friction_scale=1.0, blind=False))
        self.assertEqual(repeat(frozen)["verdict"], "pass")

    def test_repeat_never_searches_replans_or_probes(self):
        with patch.object(fixed_trial, "synthesize_body",
                          side_effect=AssertionError("search")), \
                patch.object(body_synthesis, "_search",
                             side_effect=AssertionError("search")), \
                patch.object(body_chain, "probe", side_effect=AssertionError("probe")), \
                patch.object(fixed_trial, "assemble", wraps=fixed_trial.assemble) as assembled, \
                patch.object(fixed_trial, "execute", wraps=fixed_trial.execute) as executed:
            result = repeat(self.polar)
        self.assertEqual(result["verdict"], "pass")
        self.assertEqual(assembled.call_count, 1)
        self.assertEqual(executed.call_count, 1)
        self.assertFalse(hasattr(fixed_trial, "stock_search"))
        self.assertFalse(hasattr(fixed_trial, "probe"))

    def test_repeat_is_deterministic_and_hashes_use_canonical_bytes(self):
        first, second = repeat(self.polar), repeat(self.polar)
        self.assertEqual(first, second)
        self.assertEqual(self.polar.plan_sha256, sha256(canonical(self.polar.plan)).hexdigest())
        self.assertEqual(self.polar.assembly_sha256,
                         sha256(canonical(self.polar.assembly)).hexdigest())
        self.assertEqual(first["plan_sha256"], self.polar.plan_sha256)
        self.assertEqual(first["assembly_sha256"], self.polar.assembly_sha256)

    def test_blind_replay_is_unknown_and_keeps_the_frozen_plan(self):
        plan = deepcopy(self.retry.plan)
        result = repeat(self.retry, world={"blind": True})
        self.assertEqual((result["verdict"], result["reason"]), ("unknown", "missing_observation"))
        self.assertEqual(result["plan_sha256"], self.retry.plan_sha256)
        self.assertEqual(self.retry.plan, plan)

    def test_low_friction_fails_without_adding_grip_force(self):
        plan = deepcopy(self.retry.plan)
        assembly = deepcopy(self.retry.assembly)
        result = repeat(self.retry, world={"friction_scale": .05})
        self.assertNotEqual(result["verdict"], "pass")
        self.assertEqual(self.retry.assembly, assembly)
        self.assertEqual(self.retry.plan, plan)
        self.assertEqual(self.retry.assembly["grip_force_n"], 1.0)
        self.assertEqual(result["plan_sha256"], self.retry.plan_sha256)
        self.assertEqual(result["assembly_sha256"], self.retry.assembly_sha256)

    def test_changed_world_offset_reuses_the_same_commands(self):
        result = repeat(self.retry, world={"offset_mm": [8, 8, 8]})
        self.assertNotEqual(result["verdict"], "pass")
        self.assertEqual(result["plan_sha256"], self.retry.plan_sha256)
        self.assertEqual(self.retry.calibration["offset_mm"], [0, 0, 0])

    def test_mass_boundaries_change_physics_but_not_the_frozen_identity(self):
        heavy = repeat(self.retry, mass_g=200)
        light = repeat(self.retry, mass_g=20)
        self.assertEqual(heavy["verdict"], "fail")
        self.assertEqual(light["verdict"], "pass")
        self.assertEqual(heavy["plan_sha256"], light["plan_sha256"])
        self.assertEqual(heavy["assembly_sha256"], light["assembly_sha256"])

    def test_freeze_rejects_failed_blind_and_invalid_results(self):
        with self.assertRaises(ValueError) as caught:
            freeze(EXHAUSTED)
        self.assertEqual(str(caught.exception), "trial_not_verified")

        with self.assertRaises(ValueError) as caught:
            freeze(dict(task=TASK, world={"blind": True}))
        self.assertEqual(str(caught.exception), "trial_unknown")

        with self.assertRaises(ValueError) as caught:
            freeze(dict(task=TASK, resources={"grip_forces_n": []}))
        self.assertEqual(str(caught.exception), "trial_not_verified")

        for invalid in (dict(RETRY, xml="model"), dict(RETRY, task=dict(start_mm=[float("nan"), 0])),
                        "request"):
            with self.subTest(invalid=str(invalid)[:40]):
                with self.assertRaises(ValueError):
                    freeze(invalid)

    def test_repeat_rejects_foreign_models_copies_and_new_targets(self):
        with self.assertRaises(ValueError):
            repeat(dict(plan=self.retry.plan))
        with self.assertRaises(ValueError):
            repeat(deepcopy(self.retry))
        with self.assertRaises(ValueError):
            repeat(fixed_trial.FrozenTrial(task=self.retry.task, assembly=self.retry.assembly,
                                           plan=self.retry.plan, world=self.retry.world,
                                           calibration=self.retry.calibration,
                                           metrics=self.retry.metrics,
                                           attempt_id=self.retry.attempt_id))
        with self.assertRaises(TypeError):
            repeat(self.retry, target_mm=[0, 0])

    def test_repeat_validates_mass_and_world_at_the_boundary(self):
        for mass in (19.9, 200.1, True):
            with self.subTest(mass=mass):
                with self.assertRaises(ValueError):
                    repeat(self.retry, mass_g=mass)
        for world in ({"reverse_x": True}, {"offset_mm": [9, 0, 0]},
                      {"friction_scale": 2.01}, {"blind": 0}, "blind"):
            with self.subTest(world=world):
                with self.assertRaises(ValueError):
                    repeat(self.retry, world=world)
        self.assertIn(repeat(self.retry, mass_g=20)["verdict"], ("pass", "fail", "unknown"))
        for friction in (.01, 2):
            with self.subTest(friction=friction):
                self.assertIn(repeat(self.retry, world={"friction_scale": friction})["verdict"],
                              ("pass", "fail", "unknown"))

    def test_frozen_properties_are_copies(self):
        plan_hash = self.polar.plan_sha256
        task = self.polar.task
        task["target_mm"][0] = 999
        assembly = self.polar.assembly
        assembly["links_mm"].append(1)
        plan = self.polar.plan
        plan[0]["ctrl"][0] = 9
        world = self.polar.world
        world["offset_mm"][0] = 99
        result = repeat(self.polar)
        self.assertEqual(result["verdict"], "pass")
        self.assertEqual(self.polar.task["target_mm"], [80, 0])
        self.assertEqual(len(self.polar.assembly["links_mm"]), 1)
        self.assertEqual(self.polar.world["offset_mm"], [4, -3, 2])
        self.assertEqual(sha256(canonical(self.polar.plan)).hexdigest(), plan_hash)

    def test_execution_failure_is_unknown_not_success(self):
        with patch.object(fixed_trial, "execute",
                          side_effect=ValueError("invalid_physics_feedback")):
            result = repeat(self.retry)
        self.assertEqual((result["verdict"], result["reason"]), ("unknown", "invalid_physics_feedback"))
        self.assertEqual(result["metrics"], {})
        self.assertEqual(result["plan_sha256"], self.retry.plan_sha256)


if __name__ == "__main__":
    unittest.main()
