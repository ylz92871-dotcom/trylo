import assert from "node:assert/strict";
import test from "node:test";
import { variantOf } from "../assets/archive.js";
import type { MethodObservation } from "../domain/inference.js";
import { createExperienceRuntime, type ExperienceView } from "./experience-runtime.js";
import { contextCatalog, legacySuppressedVersions, selectExperiences } from "./experience-selection.js";

const versionId = "source", scopeId = "orders", hint = "Read the ordering guide.";
const features = { system: "courier", channel: "pickup" };
const context = { taskId: "current", opportunityId: "read", situation: "Inspect ordering rules", features };
const tools = ["read_file", "method_context"];
const variant = variantOf({ versionId, proposalId: "proposal", accounting: [], card: {
  schemaVersion: 1, hint, labels: [], appliesWhen: { tools: ["read_file"] },
  lineage: { createdFrom: { kind: "central_research", requestRef: "ref", checkpointRef: "cp", reservationId: "grant" } },
} });

function reads(outcomes: readonly MethodObservation["outcome"][]) {
  const observations = outcomes.map((outcome, index): MethodObservation => ({
    observationId: "use-" + index, taskId: "task-" + index, opportunityId: "read", versionId, scopeId,
    sequence: 10 * (index + 1), revision: 0, adoption: "adopted", source: "self_report", features,
    clusterRepresentative: true, outcome,
  }));
  const view: ExperienceView = {
    sequence: (observations.length + 1) * 10, variants: [variant], versions: [{ versionId, hint, researchDerived: true }],
    observations, fieldings: observations.map(({ taskId, sequence }) => ({
      versionId, turnId: taskId, scope: scopeId, exposureId: taskId, useSequence: sequence, beat: 2,
      binding: { context: { ...context, taskId }, requestBoundarySequence: 3 },
    })),
    facts: [{ kind: "scope", factId: "scope", sequence: 1, versionId, description: "Courier system",
      hypothesis: { id: "hypothesis", versionId, scopeId, proposedSequence: 0,
        predicate: { all: [{ feature: "system", value: "courier" }], exclude: [] } } },
      ...observations.map(({ taskId, sequence }) => ({ kind: "execution" as const, versionId, factId: taskId, sequence: sequence + 2,
        trace: { taskId, opportunityId: "read", scopeId, exposureId: taskId, firstSequence: 4, lastSequence: 5, beat: 2,
          succeededTools: ["read_file"], failures: [], omitted: 0 } }))],
  };
  const feedbackSequences = new Map(observations.map(item => [item.observationId, item.sequence + 3]));
  return { ...view, feedbackSequences };
}

function automatic(view: ExperienceView, actual: Readonly<Record<string, string>> = features) {
  return selectExperiences(view, { ...context, features: actual }, new Set(), tools);
}

test("a successful later read can retry its exact condition without publishing historical feature values", () => {
  const before = reads(["helped", "unhelpful"]);
  assert.deepEqual(automatic(before), []);
  const view = reads(["helped", "unhelpful", "helped"]);
  const retry = automatic(view);
  assert.equal(retry.length, 1);
  assert.equal(retry[0]?.proactiveReadTrial, true);
  assert.equal(retry[0]?.stable, false);
  assert.equal(contextCatalog(view, tools).includes("pickup"), false);
  assert.deepEqual(automatic(view, { system: "courier" }), []);
  assert.deepEqual(automatic(view, { ...features, region: "east" }), []);
  assert.deepEqual(automatic(view, { ...features, channel: "freight" }), []);
  assert.deepEqual(selectExperiences(view, context, new Set(), []), []);
  assert.deepEqual(automatic(reads(["helped", "unhelpful", "helped", "unhelpful"])), []);
});

test("the new positive must follow the actual read and must survive correction in original use order", () => {
  const view = reads(["unhelpful", "helped"]);
  const [old, latest] = view.observations;
  assert.equal(automatic(view).length, 1);
  assert.deepEqual(automatic({ ...view, feedbackSequences: new Map() }), []);
  assert.deepEqual(automatic({ ...view, feedbackSequences: new Map([[latest!.observationId, latest!.sequence + 1]]) }), []);
  for (const outcome of ["external_failure", "unknown", "unhelpful"] as const) {
    const observations = [...view.observations, { ...latest!, outcome, revision: 1 }];
    assert.deepEqual(automatic({ ...view, observations }), []);
  }
  const contrary = reads(["helped", "unhelpful"]);
  const correctedOld = { ...contrary.observations[0]!, revision: 2 };
  assert.equal(correctedOld.taskId, old!.taskId);
  assert.deepEqual(automatic({ ...contrary, observations: [...contrary.observations, correctedOld] }), []);
  assert.deepEqual(automatic({ ...view, facts: view.facts.filter(f => f.factId !== latest!.taskId) }), []);
});

test("a correction between selection and adoption cancels only the renewed read", async () => {
  let view = reads(["helped", "unhelpful", "helped"]);
  const runtime = createExperienceRuntime({ store: { load: async () => view,
    async append(make) { make(view); throw new Error("unexpected write"); } }, correct: async () => {}, revise: async () => {}, emit() {} });
  await runtime.slot(context.taskId, tools);
  assert.equal((await runtime.context(context)).length, 1);
  const latest = view.observations.at(-1)!;
  view = { ...view, observations: [...view.observations, { ...latest, revision: 1, outcome: "unknown" }] };
  await assert.rejects(runtime.decide({ versionId, scopeId, action: "adopt", reason: "Check rules" }), /method_decision_unbound/);
  assert.equal((await runtime.slot(context.taskId, tools))?.receipts.length ?? 0, 0);
  assert.equal((await runtime.context(context, { versionId, scopeId })).length, 1);
});

function ordinary(outcomes: readonly MethodObservation["outcome"][]): ExperienceView {
  const item = { ...variant, card: { ...variant.card, lineage: { createdFrom: {
    turnId: "earlier", beat: 1, reason: "containment" as const,
  } } } };
  return { ...reads(outcomes), versions: [{ versionId, hint }], variants: [item] };
}

test("a recent executed loss suspends only the matching ordinary source profile until a real recovery", () => {
  const lost = ordinary(["helped", "unhelpful"]);
  assert.deepEqual(automatic(lost), []);
  assert.equal(automatic(lost, { ...features, channel: "freight" }).length, 1);
  assert.equal(selectExperiences(lost, context, new Set(), tools, { versionId, scopeId }).length, 1);
  assert.equal(selectExperiences(lost, context, new Set(), [], { versionId, scopeId }).length, 0);
  assert.equal(legacySuppressedVersions(lost).has(versionId), true);
  const recovered = ordinary(["unhelpful", "helped"]);
  assert.equal(automatic(recovered).length, 1);
  assert.equal(legacySuppressedVersions(recovered).has(versionId), false);
  assert.deepEqual(automatic(ordinary(["unhelpful", "unknown", "external_failure"])), []);
  const last = recovered.observations.at(-1)!;
  const revoked = { ...recovered, observations: [...recovered.observations, { ...last, revision: 1, outcome: "unknown" as const }] };
  assert.deepEqual(automatic(revoked), []);
  assert.equal(automatic({ ...revoked, observations: [...revoked.observations, { ...last, revision: 2 }] }).length, 1);
});

test("a negative report needs a successful or failed declared tool before the report and on the same adoption", () => {
  const source = ordinary(["unhelpful"]);
  const item = source.observations[0]!;
  assert.equal(automatic({ ...source, feedbackSequences: new Map() }).length, 1);
  assert.equal(automatic({ ...source, feedbackSequences: new Map([[item.observationId, item.sequence + 1]]) }).length, 1);
  assert.equal(automatic({ ...source, observations: [{ ...item, adoption: "displayed" }] }).length, 1);
  assert.equal(automatic({ ...source, observations: [{ ...item, clusterRepresentative: false }] }).length, 1);
  assert.equal(automatic({ ...source, fieldings: [] }).length, 1);
  assert.equal(automatic({ ...source, facts: source.facts.filter(f => f.kind !== "execution") }).length, 1);
  const failed = (base: ExperienceView, tool: string) => ({ ...base, facts: base.facts.map(f =>
    f.kind !== "execution" ? f : { ...f, trace: { ...f.trace, succeededTools: [], failures: [{ tool, code: "invalid", fingerprint: "invalid" }] } }) });
  assert.equal(automatic(failed(source, "write_file")).length, 1);
  assert.deepEqual(automatic(failed(source, "read_file")), []);
  assert.deepEqual(automatic(failed(reads(["unhelpful"]), "read_file")), []);
  assert.equal(automatic(failed(ordinary(["external_failure"]), "read_file")).length, 1);
  assert.deepEqual(automatic(failed(ordinary(["unhelpful", "helped"]), "read_file")), []);
});

test("a revised loss blocks a pending ordinary adoption but does not discard an unrelated successful task", async () => {
  const prior = ordinary(["helped"]);
  let view = prior;
  const runtime = createExperienceRuntime({ store: { load: async () => view,
    async append(make) { make(view); throw new Error("unexpected write"); } }, correct: async () => {}, revise: async () => {}, emit() {} });
  await runtime.slot(context.taskId, tools);
  assert.equal((await runtime.context(context)).length, 1);
  const original = prior.observations[0]!;
  view = { ...prior, observations: [...prior.observations, { ...original, revision: 1, outcome: "unhelpful" as const }] };
  await assert.rejects(runtime.decide({ versionId, scopeId, action: "adopt", reason: "Verify label" }), /method_decision_unbound/);
  assert.equal((await runtime.slot(context.taskId, tools))?.receipts.length ?? 0, 0);
  assert.equal((await runtime.context({ ...context, features: { ...features, channel: "freight" } })).length, 1);
});
