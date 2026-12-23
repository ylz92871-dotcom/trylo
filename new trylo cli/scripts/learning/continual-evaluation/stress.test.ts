import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { roots } from "./evidence.js";
import { stressDrafts } from "./stress-history.js";
import { runStress, stressSizes } from "./stress.js";

test("the stress corpus grows by prefix, with unique facts and different conditions", () => {
  let previous: string[] = [];
  for (const size of stressSizes) {
    const drafts = stressDrafts(size);
    const ids = drafts.map(row => row.id);
    assert.equal(new Set(ids).size, size);
    assert.deepEqual(ids.slice(0, previous.length), previous);
    const conditions = drafts.filter(row => row.kind === "projection").map(row => {
      const parsed: unknown = JSON.parse(row.payloadJson);
      assert.ok(parsed && typeof parsed === "object" && "value" in parsed);
      assert.ok(parsed.value && typeof parsed.value === "object" && "conditions" in parsed.value);
      return parsed.value.conditions;
    });
    assert.equal(new Set(conditions).size, size / 5);
    previous = ids;
  }
});

test("cold and warm replay agree, revised feedback reaches the next prompt without provider exposure", async () => {
  const scratch = await mkdtemp(join(roots().scratch, "stress-test-"));
  try {
    const result = await runStress(100, scratch);
    assert.equal(result.cold.decodedRecords, 100);
    assert.equal(result.replay.report.mode, "memo_exact");
    assert.equal(result.replay.report.reducedRecords, 0);
    assert.equal(result.replay.decisions, 20);
    assert.equal(result.replay.historyCount, 60);
    assert.equal(result.replay.distinctUnits.correction, 20);
    assert.equal(result.replay.distinctUnits.cost, 20);
    assert.equal(result.knowledge, 20);
    assert.equal(result.selected.length, 4);
    assert.equal(result.correctedHeads, 4);
    assert.equal(result.remaining, 0);
    assert.ok(result.materialChars <= result.query.maximumCharacters);
    assert.ok(result.promptChars > result.materialChars);
    assert.equal(result.scoredTasks, 0);
    assert.equal(result.providerRequests, 0);
    assert.ok(Object.values(result.timingMs).every(value => Number.isFinite(value) && value >= 0));
    await assert.rejects(runStress(100, scratch), { code: "EEXIST" });
  } finally {
    await rm(scratch, { recursive: true });
  }
});
