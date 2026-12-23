import assert from "node:assert/strict";
import test from "node:test";
import { variantOf, withAccount, withUse } from "../assets/archive.js";
import type { AppliesWhen, VariantRecord } from "../domain/contracts.js";
import { compileSlot } from "./compile.js";

const tools = ["inspect"];
const matched = { tools };

function card(id: string, appliesWhen: AppliesWhen = matched, outcomes: readonly ("supports" | "counterexamples")[] = []) {
  return variantOf({
    versionId: id, proposalId: `proposal:${id}`, accounting: outcomes,
    card: {
      schemaVersion: 1, labels: [], hint: id, appliesWhen,
      lineage: { createdFrom: { turnId: "origin", reason: "containment", beat: 1 } },
    },
  });
}

function selected(archive: readonly VariantRecord[], hookLabels?: string[]) {
  return compileSlot({ archive, hookLabels, currentFamily: undefined, toolNames: tools, slotCards: 8, slotChars: 1200 })
    .variants.map(item => item.versionId);
}

test("support offsets counterevidence without granting permanent immunity, including after replay", () => {
  const history = ["supports", ...Array<"counterexamples">(6).fill("counterexamples")] as const;
  const replay = card("use legacy encoder", matched, history);
  let live: readonly VariantRecord[] = [card(replay.versionId)];
  for (const outcome of history) live = withAccount(live, replay.versionId, outcome);

  assert.deepEqual(selected([replay]), []);
  assert.deepEqual(live, [replay]);
  assert.equal(live[0]?.ledger.state, "dormant");
  for (const _ of history) live = withAccount(live, replay.versionId, "supports");
  assert.deepEqual(selected(live), [replay.versionId]);
});

test("a countered popular method cannot occupy either slot against its uncontradicted alternative", () => {
  const old = card("export dense", matched, ["supports", "counterexamples"]);
  const replacement = card("export sparse");
  const other = card("check block size", { tools: ["metadata"] });
  const popular = withUse(withUse([old, replacement, other], old.versionId, 1), old.versionId, 2);

  assert.deepEqual(selected(popular), [replacement.versionId]);
  assert.deepEqual(selected([...popular].reverse()), [replacement.versionId]);
  assert.deepEqual(selected([old, { ...replacement, retention: "evicted" }]), [old.versionId]);
  assert.deepEqual(selected([old, { ...replacement, layer: "stable" }]), [old.versionId]);
});

test("contradictory or unassessed alternatives do not win on exposure or insertion order", () => {
  const old = card("export ordered");
  const next = card("export shuffled");
  const archive = withUse([old, next], old.versionId, 1);
  assert.deepEqual(selected(archive), []);
  assert.deepEqual(selected(withAccount(archive, next.versionId, "supports")), [next.versionId]);
  const challenged = withAccount(withAccount(archive, old.versionId, "counterexamples"), next.versionId, "counterexamples");
  assert.deepEqual(selected(challenged), []);
  assert.deepEqual(selected([{ ...old, ledger: { ...old.ledger, helpedCount: 1 } }, next]), [old.versionId]);
  assert.deepEqual(selected(archive), []);
});

test("a current hook separates old and new rules without changing the archive or guessing missing conditions", () => {
  const old = card("allow offsets", { tools, labels: ["delta"] }, ["supports", "counterexamples"]);
  const current = card("absolute only", { tools, labels: ["absolute"] }, ["supports"]);
  const archive = [old, current];
  assert.deepEqual(selected(archive), []);
  assert.deepEqual(selected(archive, ["absolute"]), [current.versionId]);
  assert.deepEqual(selected(archive, ["delta"]), [old.versionId]);
  assert.deepEqual(selected(archive, ["other"]), []);
  assert.deepEqual(selected([old, card("fallback")], ["delta"]), [old.versionId]);
  assert.deepEqual(selected([old, card("fallback")]), ["fallback"]);
});

test("after contradictory outcomes on different versions a new guess needs its own evidence", () => {
  const old = card("first", matched, ["supports", "counterexamples"]);
  const next = card("second", matched, ["counterexamples"]);
  const untried = card("third");
  const alternatives = [old, next, untried];
  assert.deepEqual(selected(alternatives), []);
  assert.deepEqual(selected(withAccount(alternatives, untried.versionId, "supports")), ["third"]);
  assert.deepEqual(selected(withAccount(alternatives, old.versionId, "supports")), ["first"]);
  assert.deepEqual(selected([old, next, card("specific", { tools, labels: ["delta"] })], ["delta"]), ["specific"]);
});
