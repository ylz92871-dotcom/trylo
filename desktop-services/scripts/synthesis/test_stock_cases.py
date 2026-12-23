"""Boundary and regression tests for stock_cases.

The suite proves four things:
  1. every row is a complete, path-free request with only contract fields;
  2. every variant changes exactly one resource from its declared reference;
  3. the declared inventory cap matches body_topology.MIN_CUT_MM;
  4. the real tool returns the declared topology or refusal on both sides of
     each boundary, and a reachable geometry is not reported as success.

All cases run once in setUpClass so the expensive simulator work is shared.
"""
import json
from pathlib import Path
import re
import sys
import unittest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "toolchain" / "physical-design"))

import stock_cases
from body_synthesis import synthesize_body
from body_topology import MIN_CUT_MM

KEY = re.compile(r"^[a-z0-9][a-z0-9-]*$")


class StockCaseTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.cases = stock_cases.stock_cases()
        cls.by_key = {row["key"]: row for row in cls.cases}
        cls.order = {row["key"]: index for index, row in enumerate(cls.cases)}
        cls.observed = {}
        for row in cls.cases:
            expect = row["expect"]
            if expect.get("status") == "invalid":
                try:
                    synthesize_body(**row["input"])
                except ValueError as error:
                    cls.observed[row["key"]] = ("invalid", str(error))
                else:
                    cls.observed[row["key"]] = ("ran", None)
            else:
                cls.observed[row["key"]] = ("ok", synthesize_body(**row["input"]))

    def result(self, key):
        kind, value = self.observed[key]
        self.assertEqual(kind, "ok", "%s should run: %s" % (key, value))
        return value

    def test_rows_match_the_contract_shape(self):
        self.assertGreaterEqual(len(self.cases), 20)
        self.assertEqual(len(self.by_key), len(self.cases))
        resources = set(stock_cases.DEFAULT)
        for row in self.cases:
            key = row["key"]
            with self.subTest(key=key):
                self.assertRegex(key, KEY)
                self.assertNotIn("/", key)
                self.assertNotIn("\\", key)
                self.assertEqual(set(row), {"key", "input", "expect"})
                self.assertEqual(set(row["input"]), {"task", "resources", "world"})
                self.assertEqual(set(row["input"]["task"]), {"start_mm", "target_mm"})
                self.assertEqual(set(row["input"]["resources"]), resources)
                self.assertEqual(set(row["input"]["world"]),
                                 {"offset_mm", "friction_scale", "blind"})
                for point in row["input"]["task"].values():
                    self.assertEqual(len(point), 2)
                    self.assertTrue(all(type(value) in (int, float) for value in point))
                self.assertEqual(len(row["input"]["world"]["offset_mm"]), 3)
                self.assertIs(type(row["input"]["world"]["blind"]), bool)
                self.assertIs(type(row["input"]["resources"]["hinges"]), int)
                self.assertIsInstance(row["input"]["resources"]["grip_forces_n"], list)
                self.assertLessEqual(set(row["expect"]), stock_cases.EXPECT_FIELDS)
                if "status" in row["expect"]:
                    self.assertEqual(row["expect"]["status"], "invalid")
                text = json.dumps(row, ensure_ascii=False, allow_nan=False)
                self.assertEqual(stock_cases.to_jsonl([row]), text + "\n")
                self.assertNotIn("NaN", text)
                self.assertNotIn("Infinity", text)

    def test_cases_are_deterministic_and_independent(self):
        first = stock_cases.stock_cases()
        second = stock_cases.stock_cases()
        self.assertEqual(first, second)
        self.assertEqual(json.dumps(first, ensure_ascii=False, allow_nan=False),
                         json.dumps(second, ensure_ascii=False, allow_nan=False))
        first[0]["input"]["resources"]["bar_mm"] = -999
        self.assertEqual(stock_cases.stock_cases(), second)

    def test_variants_change_exactly_one_resource(self):
        reference = dict(stock_cases.REFERENCE)
        self.assertEqual(set(reference), set(self.by_key))
        anchors = {key for key, base in reference.items() if base is None}
        self.assertEqual(anchors, {"defaults", "low-friction-stock", "rail-straight", "cut-40"})
        for key, base_key in reference.items():
            if base_key is None:
                continue
            with self.subTest(key=key, base=base_key):
                self.assertIn(base_key, self.by_key)
                self.assertLess(self.order[base_key], self.order[key])
                case, base = self.by_key[key]["input"], self.by_key[base_key]["input"]
                self.assertEqual(case["task"], base["task"])
                changed = [name for name, value in case["resources"].items()
                           if value != base["resources"][name]]
                self.assertEqual(len(changed), 1, (key, changed))
                self.assertEqual(case["world"], base["world"])

    def test_inventory_cap_matches_the_toolchain(self):
        self.assertEqual(stock_cases.MIN_CUT_MM, MIN_CUT_MM)
        for row in self.cases:
            with self.subTest(key=row["key"]):
                resources = row["input"]["resources"]
                if row["expect"].get("status") == "invalid":
                    self.assertNotIn("max_links", row["expect"])
                    continue
                cap = min(resources["hinges"], int(resources["bar_mm"] // MIN_CUT_MM))
                self.assertEqual(row["expect"]["max_links"], cap)

    def test_observed_outcomes_match_expect(self):
        for row in self.cases:
            key, expect = row["key"], row["expect"]
            kind, value = self.observed[key]
            with self.subTest(key=key):
                if expect.get("status") == "invalid":
                    self.assertEqual(kind, "invalid")
                    self.assertEqual(value, expect["reason"])
                    continue
                self.assertEqual(kind, "ok")
                result, attempts = value, value["attempts"]
                if "verdict" in expect:
                    self.assertEqual(result["verdict"], expect["verdict"])
                if "reason" in expect:
                    self.assertEqual(result["reason"], expect["reason"])
                if result["verdict"] != "pass":
                    self.assertIsNone(result["selected_id"])
                else:
                    self.assertEqual(result["selected_id"], attempts[-1]["id"])
                limit = expect["max_links"]
                for attempt in attempts:
                    body = attempt["assembly"]
                    links = body["links_mm"]
                    self.assertLessEqual(len(links), limit)
                    self.assertLessEqual(sum(links) + body["stroke_mm"],
                                         row["input"]["resources"]["bar_mm"] + 1e-9)
                    if "links" in expect:
                        self.assertEqual(len(links), expect["links"])
                    if "min_link_mm" in expect:
                        self.assertTrue(all(length >= expect["min_link_mm"] - 1e-9
                                            for length in links))
                    if "stroke_mm" in expect:
                        self.assertEqual(body["stroke_mm"], expect["stroke_mm"])

    def test_boundary_sides_differ(self):
        exact = self.result("stock-exact")
        short = self.result("stock-short")
        self.assertTrue(exact["attempts"])
        self.assertEqual(short["verdict"], "fail")
        self.assertEqual(short["reason"], "unreachable")
        self.assertFalse(short["attempts"])

        three = self.result("stock-three-exact")
        three_short = self.result("stock-three-short")
        self.assertEqual([len(attempt["assembly"]["links_mm"]) for attempt in three["attempts"]],
                         [3])
        self.assertFalse(three_short["attempts"])

        cut = self.result("cut-40")
        self.assertEqual(cut["attempts"][0]["assembly"]["links_mm"], [40])
        self.assertFalse(self.result("cut-40-short")["attempts"])
        self.assertEqual(self.observed["min-cut-below"], ("invalid", "invalid_max_link_mm"))

        rail = self.result("rail-straight")
        self.assertEqual(rail["attempts"][0]["assembly"]["links_mm"], [])
        self.assertEqual(rail["attempts"][0]["assembly"]["stroke_mm"], 250)
        self.assertEqual(self.result("rail-offset-y")["reason"], "unreachable")
        self.assertEqual(self.result("rail-stroke-short")["reason"], "unreachable")

        self.assertTrue(self.result("defaults")["attempts"])
        self.assertEqual(self.result("opening-narrow")["reason"], "opening_too_small")
        self.assertEqual(self.result("grip-empty")["reason"], "missing_grip_forces_n")
        self.assertFalse(self.result("stock-empty")["attempts"])

    def test_long_blank_limit_forces_three_links(self):
        resources = self.by_key["stock-three"]["input"]["resources"]
        self.assertEqual(resources["max_link_mm"], 62)
        self.assertEqual(resources["stroke_mm"], 0)
        for key in ("stock-three", "stock-three-exact"):
            result = self.result(key)
            self.assertTrue(result["attempts"])
            for attempt in result["attempts"]:
                links = attempt["assembly"]["links_mm"]
                self.assertEqual(len(links), 3)
                self.assertLessEqual(max(links), 62 + 1e-9)
                self.assertAlmostEqual(sum(links), 170, places=9)
        self.assertEqual(self.result("stock-full")["attempts"][0]["assembly"]["links_mm"],
                         [170])
        self.assertEqual(self.result("stock-two-hinges")["reason"], "unreachable")

    def test_reachability_is_not_a_pass(self):
        self.assertEqual(stock_cases.REFERENCE["weak-grip"], "low-friction-stock")
        self.assertEqual(self.result("low-friction-stock")["verdict"], "pass")
        result = self.result("weak-grip")
        self.assertEqual((result["verdict"], result["reason"]), ("fail", "exhausted"))
        self.assertIsNone(result["selected_id"])
        self.assertTrue(result["attempts"])
        first = result["attempts"][0]
        self.assertEqual(first["assembly"]["links_mm"], [170])
        self.assertEqual(first["reason"], "no_grasp")
        self.assertAlmostEqual(first["final_mm"][0], -80, places=6)
        baseline = self.result("low-friction-stock")["attempts"]
        self.assertEqual(baseline[0]["id"], first["id"])
        self.assertGreater(baseline[-1]["assembly"]["grip_force_n"], 1)

    def test_jsonl_rendering_is_stable(self):
        text = stock_cases.to_jsonl()
        self.assertEqual(text, stock_cases.to_jsonl())
        self.assertTrue(text.endswith("\n"))
        self.assertNotIn("\r", text)
        lines = text.splitlines()
        self.assertEqual(len(lines), len(self.cases))
        for line, case in zip(lines, self.cases, strict=True):
            self.assertEqual(json.loads(line), case)
            self.assertNotIn("NaN", line)


if __name__ == "__main__":
    unittest.main()
