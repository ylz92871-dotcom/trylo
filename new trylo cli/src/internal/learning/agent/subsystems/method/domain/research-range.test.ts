import assert from "node:assert/strict";
import { test } from "node:test";
import { emptyLedger, type VariantRecord } from "./contracts.js";
import type { ExperienceSource } from "./experience-state.js";
import type { MethodObservation } from "./inference-observations.js";
import { deliveryRange } from "./research-range.js";
import { scopeMatch, unresolvedScopeConditions, type ScopeHypothesis } from "./scope-learning.js";

const versionId = "reference", scopeId = "source", hint = "Read the format guide.";
const scope: ScopeHypothesis = { id: "documents", versionId, scopeId, proposedSequence: 1,
  predicate: { all: [{ feature: "input", value: "document" }], exclude: [] } };
const variant: VariantRecord = { versionId, proposalId: "proposal", nicheId: "documents", ledger: emptyLedger(),
  card: { schemaVersion: 1, hint, appliesWhen: { tools: ["read_file"] }, labels: [],
    lineage: { createdFrom: { kind: "central_research", requestRef: "request", checkpointRef: "checkpoint", reservationId: "reservation" } } } };

type Features = Readonly<Record<string, string>>;

// A projection of separate, adopted reads. Revisions keep the same exposure.
function history(positive: readonly Features[], negative: readonly Features[]) {
  const observations: MethodObservation[] = [...positive, ...negative].map((features, index) => ({
    observationId: "o" + index, taskId: "t" + index, opportunityId: "read", sequence: 5 + index * 4, revision: 0,
    versionId, scopeId, features: { input: "document", ...features }, source: "self_report", adoption: "adopted",
    clusterRepresentative: true, outcome: index < positive.length ? "helped" : "unhelpful",
  }));
  const source: ExperienceSource = {
    sequence: 10 + observations.length * 4, versions: [{ versionId, hint, researchDerived: true }], observations,
    fieldings: observations.map(({ taskId, opportunityId, features }) => ({
      versionId, turnId: taskId, scope: scopeId, exposureId: taskId,
      binding: { context: { taskId, opportunityId, features, situation: "Inspect document" } },
    })),
    facts: observations.map(({ taskId, opportunityId, sequence }) => ({
      kind: "execution", versionId, factId: taskId, sequence: sequence + 2,
      trace: { exposureId: taskId, taskId, opportunityId, scopeId, beat: 3, firstSequence: 8, lastSequence: 9,
        succeededTools: ["read_file"], failures: [], omitted: 0 },
    })),
  };
  return { ...source, variants: [variant] };
}

test("a sparse historical read neither erases a demonstrated contrast nor counts as support for it", () => {
  const legal = { role: "contract" }, preview = { role: "sample" };
  const known = [{ ...legal, file: "first" }, { ...legal, file: "second" }];
  for (const positive of [[{}, ...known], [...known, {}]]) {
    const source = history(positive, [preview]);
    const range = deliveryRange(source, scope);
    assert.equal(range.contrast?.status, "narrowed");
    assert.equal(range.contrast.support.length, 2);
    assert.equal(scopeMatch(range.predicate, { input: "document", ...legal }), "matched");
    assert.equal(scopeMatch(range.predicate, { input: "document", ...preview }), "mismatch");
    assert.equal(scopeMatch(range.predicate, { input: "document", role: "other" }), "mismatch");
    assert.deepEqual(unresolvedScopeConditions(range.predicate, { input: "document" }),
      [{ feature: "role", relation: "required", expectedValue: "contract" }]);
  }
});

test("an incomplete row cannot break a tie between two jointly changing conditions", () => {
  const source = history([{ channel: "paper" }, { channel: "paper", role: "contract" }],
    [{ channel: "digital", role: "sample" }]);
  assert.equal(deliveryRange(source, scope).contrast?.status, "unresolved");
});

test("conjunctions require one complete witness and lose it immediately on correction", () => {
  const signed = { signed: "yes" }, final = { edition: "final" };
  const negative = [{ ...signed, edition: "draft" }, { ...final, signed: "no" }];
  const partial = [signed, final];
  assert.equal(deliveryRange(history(partial, negative), scope).contrast?.status, "unresolved");

  const source = history([...partial, { ...signed, ...final }], negative);
  const witness = source.observations[2]!;
  const correction = { ...witness, revision: 1, outcome: "unknown" as const };
  const corrected = [...source.observations, correction];
  assert.deepEqual(deliveryRange(source, scope).contrast?.support, ["o2:0"]);
  assert.equal(deliveryRange({ ...source, observations: corrected }, scope).contrast?.status, "unresolved");
  const restored = { ...witness, revision: 2 };
  assert.deepEqual(deliveryRange({ ...source, observations: [...corrected, restored] }, scope).contrast?.support, ["o2:2"]);
});

test("observed conflicts, incomplete negatives and private labels cannot license a partial contrast", () => {
  const positive = [{}, { role: "contract" }];
  const counter = { role: "sample" };
  const range = (yes: Features[], no: Features[]) => deliveryRange(history(yes, no), scope).contrast?.status;
  assert.equal(range(positive, [counter]), "narrowed");
  assert.equal(range([...positive, counter], [counter]), "unresolved");
  assert.equal(range(positive, [counter, {}]), "unresolved");
  assert.equal(range([{}, { apiKey: "private" }], [{ apiKey: "different" }]), "unresolved");
});
