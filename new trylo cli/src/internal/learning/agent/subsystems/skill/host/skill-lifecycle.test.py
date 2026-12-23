"""Offline native lifecycle contract. Demonstrations and approvals are scripted.

The fixture can only scale a column of numbers. A skill is never executed, and
expected readings are independently supplied to the checker after dispatch.
"""
from __future__ import annotations

import csv
import hashlib
import importlib.util
import io
import json
import os
import sys
import tempfile
import unittest
from decimal import Decimal
from pathlib import Path
from unittest.mock import patch


HOST = Path(__file__).resolve().parent
CAPABILITIES = HOST.parent / "vendor" / "legacy" / "hermes-capabilities"


def module(path):
    spec = importlib.util.spec_from_file_location(path.stem, path)
    loaded = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(loaded)
    return loaded


def retain(label, event):
    directory = os.environ.get("TRYLO_SKILL_EXPERIMENT_DIR")
    if directory:
        target = Path(directory) / f"{label}.json"
        temporary = target.with_suffix(".part")
        temporary.write_text(json.dumps(event, ensure_ascii=False, indent=2), encoding="utf-8")
        temporary.replace(target)


def cost(text):
    return {"chars": len(text), "bytes": len(text.encode("utf-8"))}


def sample(source, destination, schema, values, expected):
    return {"task": {"from": source, "to": destination, "schema": schema,
                     "csv": "value\n" + values.replace(" ", "\n") + "\n"},
            "expected": expected.split()}


def numbers(task):
    return [Decimal(row["value"]) for row in csv.DictReader(io.StringIO(task["csv"]))]


def infer(example, previous=None):
    task = example["task"]
    ratios = {Decimal(y) / x for x, y in zip(numbers(task), example["expected"], strict=True) if x}
    if len(ratios) != 1:
        raise ValueError("No unique proportional transformation")
    rule = {"from": task["from"], "to": task["to"], "factor": str(ratios.pop()), "evidence": [example]}
    if previous is not None:
        # A changed ratio is evidence against unconditional transfer.
        rule.update(schema=task["schema"], evidence=previous["evidence"] + [example],
                    counterexample={"previousFactor": previous["factor"], "failedOn": example})
    return rule


def document(name, rule, paused=False):
    return (f"---\nname: {name}\ndescription: Convert a measured column from {rule['from']} to {rule['to']}.\n"
            f"disable-model-invocation: {str(paused).lower()}\nmetadata:\n  hermes:\n    requires_tools: [read_file]\n---\n\n"
            "# Measured column conversion\n\nUse only for matching input and output units and any listed schema. "
            "Multiply by the factor and verify independently. Explicit user instructions take priority.\n\n"
            + "```json\n" + json.dumps(rule, ensure_ascii=False, sort_keys=True) + "\n```\n")


def example_rule(content):
    return json.loads(content.split("```json\n")[1].split("\n```")[0])


def decide(task, reads, explicit_factor=None):
    if explicit_factor is not None:
        return {"source": "user", "factor": explicit_factor}
    matches = []
    for read in reads:
        rule = example_rule(read["content"])
        if all(task.get(key) == rule[key] for key in ("from", "to", "schema") if key in rule):
            matches.append({"source": "skill", "name": read["name"], "hash": read["hash"], "factor": rule["factor"]})
    return matches[0] if len(matches) == 1 else {"source": "unresolved"}


def convert(task, decision):
    if "factor" not in decision:
        return None
    return [str(value * Decimal(decision["factor"])) for value in numbers(task)]


def accepted(actual, expected):
    return actual is not None and list(map(Decimal, actual)) == list(map(Decimal, expected))


def measures(rows, name):
    reads = [read for row in rows for read in row["reads"] if read["name"] == name]
    used = [row for row in rows if row["decision"].get("name") == name]
    wrong = [row for row in used if not row["accepted"]]
    corrections = [row["correction"] for row in wrong if row["correction"]]
    corrected = {(item["targetHash"], item["schema"]) for item in corrections}
    longest = current = 0
    for row in rows:
        current = current + 1 if row in wrong else 0
        longest = max(longest, current)
    return {"usePerRead": [len(used), len(reads)], "successfulTransferPerUse": [len(used) - len(wrong), len(used)],
            "wrongPerUse": [len(wrong), len(used)], "repeatedSimulatedCorrections": len(corrections) - len(corrected),
            "maxConsecutiveWrongRounds": longest,
            "readContext": {unit: sum(read["cost"][unit] for read in reads) for unit in ("chars", "bytes")}}


def summary(rows, names):
    skills = {name: measures(rows, name) for name in names}
    return {"rounds": [row["id"] for row in rows], "acceptedTasks": [sum(row["accepted"] for row in rows), len(rows)],
            "unresolved": sum(row["decision"]["source"] == "unresolved" for row in rows),
            "totals": {field: list(map(sum, zip(*(skill[field] for skill in skills.values()))))
                       for field in ("usePerRead", "successfulTransferPerUse", "wrongPerUse")},
            "context": {key: sum(row["index"][key] + sum(r["cost"][key] for r in row["reads"])
                                 for row in rows) for key in ("chars", "bytes")},
            "skills": skills}


class NativeLifecycle(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory(prefix="life-")
        self.addCleanup(directory.cleanup)
        home = Path(directory.name)
        environment = patch.dict(os.environ, {"HERMES_HOME": directory.name})
        environment.start()
        self.addCleanup(environment.stop)
        (home / "config.yaml").write_text("skills:\n  write_approval: true\n", encoding="utf-8")
        self.review = module(HOST / "learning-server.py")
        normal = module(HOST / "normal-server.py")
        self.context = module(HOST / "native-context.py")
        self.normal = normal.load_legacy_server(CAPABILITIES)
        normal.install_read_only_view(self.normal, 65536)
        self.admin = module(CAPABILITIES / "admin.py")
        import upstream
        self.upstream = upstream
        self.approved = {}
        self.observed = {}

    def index(self, withheld=(), tools=("read_file",)):
        result = self.context.dispatch({"op": "context", "availableTools": list(tools), "availableToolsets": [],
                                        "maxPromptChars": 15000, "withheld": list(withheld)}, self.upstream)
        self.assertTrue(result["success"], result)
        return result["prompt"]

    def propose(self, label, name, body):
        server = self.review.load_legacy_server(CAPABILITIES)
        self.review.install_learning_guards(server, max_view_bytes=65536)
        action = "edit" if name in self.approved else "create"
        if action == "edit":
            current = json.loads(server.skill_view(name))
            self.assertTrue(current["success"], current)
            self.assertEqual(current["content"], self.approved[name]["body"])
        receipt = json.loads(server.skill_propose(action, name, content=body))
        self.assertTrue(receipt.get("staged"), receipt)
        pending = receipt["pending_id"]
        detail = json.loads(self.admin.get_detail("skills", pending))
        self.assertEqual(detail["payload"]["content"], body)
        self.assertEqual(detail["payload"]["action"], action)
        self.assertEqual(detail["payload"]["name"], name)
        previous = self.approved.get(name, {}).get("hash")
        wrong = json.loads(self.admin.apply_skill_with_snapshot(pending, "sha256:" + "0" * 64, "negative-control"))
        self.assertFalse(wrong["success"], wrong)
        self.assertTrue(wrong["kept_pending"])
        self.assertEqual(self.admin._instruction_hash(name), previous)
        item = {"name": name, "body": body, "previous": previous, "payloadHash": detail["payloadHash"],
                "pending": pending, "action": action, "wrongHashRefused": True}
        retain(label + "-pending", item)
        return item

    def approve(self, label, item):
        result = json.loads(self.admin.apply_skill_with_snapshot(item["pending"], item["payloadHash"], "fixture-review"))
        self.assertTrue(result.get("committed"), result)
        self.assertFalse(result["kept_pending"])
        for field, key in (("pendingId", "pending"), ("payloadHash", "payloadHash"), ("skillName", "name"), ("action", "action")):
            self.assertEqual(result[field], item[key])
        raw = json.dumps(item["body"], ensure_ascii=False).encode("utf-8")
        self.assertEqual(result["instructionHash"], hashlib.sha256(raw).hexdigest())
        self.approved[item["name"]] = {**item, "hash": result["instructionHash"]}
        retain(label + "-approved", {key: value for key, value in result.items() if key != "result"})

    def read(self, name):
        reply = json.loads(self.normal.skill_view(name))
        self.assertTrue(reply["success"], reply)
        self.assertEqual(reply["tryloRawInstructionHash"], self.approved[name]["hash"])
        self.assertEqual(reply["content"], self.approved[name]["body"])
        read = {"name": name, "hash": reply["tryloRawInstructionHash"], "content": reply["content"],
                "cost": cost(reply["content"])}
        self.observed[read["hash"]] = read
        return read

    def run_task(self, label, example, withheld=(), explicit_factor=None, late=False):
        prompt = self.index(withheld)
        offered = [name for name in self.approved if name in prompt]
        reads = [self.read(name) for name in offered]
        decision = decide(example["task"], reads, explicit_factor)
        actual = convert(example["task"], decision)
        # Remove only the selected read, preserving the co-present material.
        others = [r for r in reads if r["name"] != decision.get("name")]
        without = convert(example["task"], decide(example["task"], others, explicit_factor))
        if decision["source"] == "skill":
            self.assertNotEqual(actual, without)
        row = {"id": label, **example, "withheld": list(withheld), "index": cost(prompt), "prompt": prompt,
               "offered": offered, "reads": [{k: v for k, v in r.items() if k != "content"} for r in reads],
               "explicitFactor": explicit_factor, "decision": decision, "actual": actual, "withoutSelected": without}
        retain(label + "-dispatch", row)
        if not late:
            self.check(row, label)
        return row

    def check(self, row, arrived):
        row["accepted"] = accepted(row["actual"], row["expected"])
        name = row["decision"].get("name")
        if name and row["accepted"]:
            self.assertFalse(accepted(row["withoutSelected"], row["expected"]))
        row["correction"] = None
        if name and not row["accepted"]:
            # Simulate a task-local correction only after the checker returns.
            # Keep the original outcome and never give the skill credit for the repair.
            factor = infer({"task": row["task"], "expected": row["expected"]})["factor"]
            prior = [self.observed[r["hash"]] for r in row["reads"]]
            correction = decide(row["task"], prior, explicit_factor=factor)
            repaired = convert(row["task"], correction)
            self.assertEqual(correction["source"], "user")
            self.assertTrue(accepted(repaired, row["expected"]))
            row["correction"] = {"targetHash": row["decision"]["hash"], "schema": row["task"]["schema"],
                                 "decision": correction, "repaired": repaired}
        retain(row["id"] + "-check", {"arrivedAfter": arrived, "accepted": row["accepted"],
                                      "target": row["decision"], "simulatedCorrection": row["correction"]})

    def test_native_lifecycle(self):
        examples = {"bulk-mass": sample("g", "kg", "A", "40 900", "0.04 0.9"),
                    "trace-mass": sample("mg", "kg", "A", "20 700", "0.00002 0.0007"),
                    "probe-reading": sample("ticks", "°C", "A", "365 127", "36.5 12.7")}
        for name, example in examples.items():
            first = self.run_task("source-" + name, example)
            self.assertFalse(first["accepted"])
            body = document(name, infer(example))
            trial = decide(example["task"], [{"name": name, "content": body, "hash": None}])
            self.assertTrue(accepted(convert(example["task"], trial), example["expected"]))
            item = self.propose(name, name, body)
            self.assertNotIn(name, self.index())
            self.approve(name, item)
        self.assertTrue(all(name not in self.index(tools=()) for name in examples))
        common = [self.run_task("heldout-1", sample("g", "kg", "A", "505 8000", "0.505 8")),
                  self.run_task("heldout-2", sample("g", "kg", "B", "7 233", "0.007 0.233")),
                  self.run_task("heldout-3", sample("ticks", "°C", "A", "15 -90", "1.5 -9")),
                  self.run_task("user-priority", sample("ticks", "°C", "A", "20 12", "4 2.4"), explicit_factor="0.2")]
        self.assertTrue(all(row["accepted"] and len(row["reads"]) == 3 for row in common))
        self.assertEqual(common[-1]["decision"]["source"], "user")
        self.compare_drift(examples, common)

    def compare_drift(self, examples, common):
        name = "probe-reading"
        old_hash = self.approved[name]["hash"]
        stale = [{"name": name, "instructionHash": old_hash}]
        changed = sample("ticks", "°C", "B", "201 -300", "2.01 -3")
        late = self.run_task("drift-1", changed, late=True)
        second = self.run_task("drift-2", sample("ticks", "°C", "B", "357 164", "3.57 1.64"))
        self.assertNotIn("accepted", late)
        self.check(late, second["id"])
        self.assertTrue(all(not row["accepted"] and row["decision"]["hash"] == old_hash for row in (late, second)))
        common.extend([late, second])
        future = [sample("ticks", "°C", "B", *pair) for pair in
                  [("3 496", "0.03 4.96"), ("215 854", "2.15 8.54"), ("999 532", "9.99 5.32"), ("218 691", "2.18 6.91")]]
        frozen = [self.run_task(f"frozen-{i}", task) for i, task in enumerate(future)]
        original = example_rule(self.read(name)["content"])
        pause = self.propose("pause", name, document(name, original, paused=True))
        self.assertIn(name, self.index())
        withheld = self.index(stale)
        retain("pending-pause-index", {"withheld": stale, "prompt": withheld})
        self.assertNotIn(name, withheld)
        self.assertTrue(all(other in withheld for other in examples if other != name))
        self.approve("pause", pause)
        paused = self.run_task("paused", future[0])
        self.assertNotIn(name, paused["offered"])
        self.assertEqual(self.read(name)["hash"], self.approved[name]["hash"])
        revised = document(name, infer(changed, original))
        item = self.propose("revised", name, revised)
        pending = self.run_task("pending", future[1])
        self.assertNotIn(name, pending["offered"])
        self.approve("revised", item)
        recovered = [self.run_task(f"recovered-{i}", task, stale) for i, task in enumerate(future[2:])]
        self.assertTrue(all(r["accepted"] and r["decision"]["hash"] != old_hash for r in recovered))
        self.assertEqual(decide(examples[name]["task"], [self.read(name)]), {"source": "unresolved"})
        arms = {"frozen": common + frozen, "reviewed": common + [paused, pending] + recovered}
        self.assertEqual([r["task"] for r in arms["frozen"]], [r["task"] for r in arms["reviewed"]])
        report = {label: summary(rows, examples) for label, rows in arms.items()}
        self.assertEqual(report["frozen"]["skills"][name]["wrongPerUse"], [6, 7])
        self.assertEqual(report["reviewed"]["skills"][name]["wrongPerUse"], [2, 5])
        for rows in arms.values():
            self.assertEqual(measures(rows, "trace-mass")["usePerRead"][0], 0)
            self.assertEqual(measures(rows, "bulk-mass")["successfulTransferPerUse"], [2, 2])
        retain("summary", report)


if __name__ == "__main__":
    unittest.main()
