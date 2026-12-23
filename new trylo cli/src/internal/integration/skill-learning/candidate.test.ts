import assert from "node:assert/strict";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { createFileBoardStore } from "../../adapters/learning-store/file-event-store.js";
import { evaluateCandidate } from "../../evaluation/evaluator.js";
import { induceSkill } from "../../learning/domains/skill/inducer.js";
import { openRegistryHarness } from "../testing/authority-fixtures.js";
import { learnedSkillCatalog } from "./catalog.js";
import { createSkillLearningSubsystem } from "./runtime.js";
import type { SkillExperience, SkillTrialRequest, SkillTrialResult } from "./runtime-contract.js";

const at = "2026-12-12T01:00:00.000Z", workspaceId = "workspace";
const family = { id: "build", intentClass: "package", checkKind: "acceptance" as const, checkSchema: "typed" };
const rare = { ...family, checkSchema: "source-maps" };
const comparison = "execution:replay:reference";

function sample(id: string, taskFamily = family, outcome: "success" | "failure" = "success"): SkillExperience {
  const runId = `run:${id}`, ref = `execution:check:${id}`;
  return { workspaceId, runId, sourceRef: `execution:${runId}#${ref}`, qualification: { kind: "external_check", ref },
    episode: { id, taskFamily, outcome, steps: ["load package manifest", "generate declared outputs"], checks: ["consumer typecheck"],
      trajectory: { nodeIds: ["read", "build"], stepCount: 2, hadFailureRecovery: false, hadChecks: true },
      ...(outcome === "failure" ? { failureMode: "consumer cannot load declarations" } : {}) } };
}

const success = sample("a"), another = sample("b"), failure = sample("f", family, "failure");
const supported = [success, another, failure];

function correction(ids: readonly string[]): SkillExperience {
  return { ...failure, qualification: { kind: "explicit_correction", ref: "user_explicit:feedback" },
    episode: { ...failure.episode, id: "correction", correction: { scope: "condition", targetEpisodeIds: ids, reason: "no declaration output" } } };
}

async function harness(t: TestContext) {
  const registry = await openRegistryHarness();
  const store = createFileBoardStore(path.join(registry.root, "board"));
  t.after(async () => {
    try { if ("close" in store) await store.close(); }
    finally { await registry.close(); }
  });
  assert.ok("apply" in store);
  const board = store;
  let serial = 0;
  const requests: SkillTrialRequest[] = [];
  const current = async () => {
    const loaded = await board.load();
    assert.ok(loaded.ok);
    return loaded.state;
  };
  const evaluate = async (request: SkillTrialRequest, baselineRef = request.baselineVersionId ?? comparison,
    secondAnchor = "execution:replay:two") => {
    const generatorRoleId = "skill_inducer", evaluatorRoleId = "test-consumer";
    const evidence = evaluateCandidate({ proposalId: request.content.draft.id, baselineRef, candidateRef: request.versionId,
      generatorRoleId, evaluatorRoleId, baselineAnchors: [{ kind: "test", result: "fail", ref: baselineRef, selfGenerated: false }],
      candidateAnchors: ["execution:replay:one", secondAnchor].map(ref => ({ kind: "test", result: "pass", ref, selfGenerated: false })),
      weakSignals: [], costDelta: 0, latencyDelta: 0, outputLengthDelta: 0, criticalRegressionFailed: false,
      failureDiversity: request.content.draft.negativeExamples.length, sampleSize: 2 });
    const result = await registry.registry.issue({ domain: "user_explicit", subject: { subjectKind: "content_candidate",
      subjectId: request.content.draft.id, subjectVersion: request.versionId, scope: request.scope },
      generatorId: generatorRoleId, verifierId: evaluatorRoleId, issuedAt: at, sourceFactRef: "execution:replay:one" });
    assert.ok(result.ok);
    return { kind: "evidence" as const, receiptRef: result.receipt.receiptId, evidence };
  };

  function run(experiences: readonly SkillExperience[], options: {
    maxEpisodes?: number; maxEvaluations?: number; maxInputBytes?: number; trialRevision?: string;
    check?: (request: SkillTrialRequest) => Promise<SkillTrialResult>;
  } = {}) {
    return createSkillLearningSubsystem({ board, authority: { verify: registry.registry.verify }, now: () => at, collection: () => "enabled",
      opportunity: async () => ({ workspaceId, experiences, collection: "enabled", opportunityId: `op:${++serial}`,
        ...(options.trialRevision === undefined ? {} : { trialRevision: options.trialRevision }) }),
      evaluate: request => {
        requests.push(request);
        return (options.check ?? evaluate)(request);
      } }).learn({ subsystem: "skill", allowance: { maxEpisodes: options.maxEpisodes ?? 3, maxInputBytes: options.maxInputBytes ?? 65536,
      maxEvaluations: options.maxEvaluations ?? 1 } });
  }

  const catalog = async (taskFamily = family) => learnedSkillCatalog({ state: await current(),
    context: { workspaceId, taskFamily }, contentRoot: registry.root }).catalog;
  return { current, run, requests, evaluate, catalog };
}

test("a targeted correction can withdraw a version even when ordinary negative history would overflow", async t => {
  const h = await harness(t);
  assert.equal((await h.run(supported)).status, "shadow");
  const facts = [...supported, correction(["a", "b"])];
  const result = await h.run(facts, { maxEvaluations: 0 });
  assert.equal(await h.catalog(), undefined);
  assert.equal(result.usage.episodes, 3);
  assert.equal(result.usage.evaluations, 0);
  assert.equal((await h.current()).proposals[0]?.lifecycle, "rejected");
  assert.equal((await h.run(facts)).usage.episodes, 0);
  assert.equal(h.requests.length, 1);
});

test("an expanded window covers a previously omitted condition once without forgetting prior evidence", async t => {
  const h = await harness(t), facts = [...supported, sample("z", rare)];
  const initial = await h.run(facts);
  assert.equal(initial.status, "shadow");
  assert.equal(await h.catalog(rare), undefined);
  const widened = await h.run([...facts].reverse(), { maxEpisodes: 4 });
  assert.equal(widened.status, "shadow");
  assert.equal(h.requests[1]?.baselineVersionId, initial.versionId);
  assert.ok(await h.catalog(rare));
  assert.ok(await h.catalog());
  assert.equal((await h.run(facts)).status, "unchanged");
  assert.equal((await h.run(facts, { maxEpisodes: 4 })).status, "unchanged");
  assert.equal(h.requests.length, 2);
});

const thirdSchema = { ...family, checkSchema: "type-and-source-maps" };
const competing = [...supported, sample("n", rare), sample("p", rare), sample("z", thirdSchema)];

test("a wider proof covers a missing checker before repeating an already verified path", async t => {
  const h = await harness(t);
  const initial = await h.run(competing, { maxEpisodes: 4 });
  assert.equal(initial.status, "shadow");
  assert.ok(await h.catalog(rare));
  assert.equal(await h.catalog(thirdSchema), undefined);
  assert.equal((await h.run(competing, { maxEpisodes: 4 })).status, "unchanged");

  const expanded = await h.run([...competing].reverse(), { maxEpisodes: 5 });
  assert.equal(expanded.status, "shadow");
  assert.equal(expanded.usage.episodes, 5);
  assert.equal(h.requests[1]?.baselineVersionId, initial.versionId);
  const retained = h.requests[1]?.content.sourceWindow?.selectedEpisodeIds;
  for (const id of h.requests[0]!.content.sourceWindow!.selectedEpisodeIds) assert.ok(retained?.includes(id));
  for (const condition of [family, rare, thirdSchema]) assert.ok(await h.catalog(condition));
  assert.equal((await h.run(competing, { maxEpisodes: 6 })).status, "unchanged");
  assert.equal(h.requests.length, 2);
});

test("a wider proof can use a smaller independent example of the missing checker within the byte grant", async t => {
  const h = await harness(t), large = sample("y", thirdSchema);
  const facts = [...competing, { ...large, episode: { ...large.episode, checks: ["x".repeat(9000)] } }];
  const limited = { maxInputBytes: 4096 };
  assert.equal((await h.run(facts, { ...limited, maxEpisodes: 4 })).status, "shadow");
  const expanded = await h.run(facts, { ...limited, maxEpisodes: 5 });
  assert.equal(expanded.status, "shadow");
  assert.ok(expanded.usage.inputBytes <= limited.maxInputBytes);
  assert.ok(h.requests[1]?.content.sourceWindow?.selectedEpisodeIds.includes("z"));
  assert.ok(await h.catalog(thirdSchema));
});

test("a wider proof preserves earlier supporting runs and distinct failures beyond the first representatives", async t => {
  const h = await harness(t);
  const otherFailure = sample("g", family, "failure");
  const later = ["x", "y"].map(id => {
    const item = sample(id, thirdSchema);
    return { ...item, episode: { ...item.episode, checks: ["x".repeat(4500)] } };
  });
  const facts = [...supported, sample("c"),
    { ...otherFailure, episode: { ...otherFailure.episode, failureMode: "destination mismatch" } }, ...later];
  const saved = await h.run(facts, { maxEpisodes: 5, maxInputBytes: 4096 });
  assert.equal(saved.status, "shadow");
  assert.equal(saved.usage.episodes, 5);
  const expanded = await h.run(facts, { maxEpisodes: 6 });
  assert.equal(expanded.status, "shadow");
  const retained = h.requests[1]?.content.sourceWindow?.selectedEpisodeIds;
  for (const id of ["a", "b", "c", "f", "g"]) assert.ok(retained?.includes(id));
  assert.ok(await h.catalog(thirdSchema));
});

test("a wider proof keeps the old catalog until independent receipt verification succeeds", async t => {
  const h = await harness(t);
  assert.equal((await h.run(competing, { maxEpisodes: 4 })).status, "shadow");
  const failed = await h.run(competing, { maxEpisodes: 5,
    check: async request => ({ ...await h.evaluate(request), receiptRef: "missing" }) });
  assert.equal(failed.reason, "verification_receipt_unavailable");
  assert.ok(await h.catalog(rare));
  assert.equal(await h.catalog(thirdSchema), undefined);
  const resumed = await h.run(competing, { maxEpisodes: 5 });
  assert.equal(resumed.versionId, failed.versionId);
  assert.ok(await h.catalog(thirdSchema));
});

test("omitted arrivals do not trigger an identical comparison before the window grows", async t => {
  const h = await harness(t), facts = [...supported, sample("z", rare)];
  const initial = await h.run(supported);
  assert.equal(initial.status, "shadow");
  assert.equal((await h.run(facts)).status, "unchanged");
  assert.equal((await h.run(facts, { maxEpisodes: 4 })).status, "shadow");
  assert.equal(h.requests[1]?.baselineVersionId, initial.versionId);
  assert.ok(await h.catalog(rare));
  assert.equal(h.requests.length, 2);
});

test("a narrower grant cannot resume a draft using fewer examples than its recorded proof", async t => {
  const h = await harness(t), facts = [...supported, sample("c")];
  const saved = await h.run(facts, { maxEpisodes: 4, maxEvaluations: 0 });
  assert.equal(saved.reason, "evaluation_allowance_exhausted");
  assert.equal((await h.run(facts)).status, "waiting");
  assert.equal(h.requests.length, 0);
  const resumed = await h.run(facts, { maxEpisodes: 4 });
  assert.equal(resumed.status, "shadow");
  assert.equal(resumed.versionId, saved.versionId);
  assert.equal(resumed.usage.episodes, 4);
});

test("a single execution-backed, checked demonstration fields only after an independently funded comparison", async t => {
  const h = await harness(t), trialRevision = comparison;
  assert.equal(induceSkill([success.episode]).kind, "failure");
  assert.equal((await h.run([success])).status, "waiting");
  assert.equal((await h.current()).assets.length, 0);
  const saved = await h.run([success], { trialRevision, maxEvaluations: 0 });
  assert.equal(saved.reason, "evaluation_allowance_exhausted");
  assert.equal(saved.usage.episodes, 1);
  assert.equal(await h.catalog(), undefined);
  await h.run([success]);
  assert.equal(h.requests.length, 0, "a legacy caller without a baseline cannot take over a deferred trial");

  const resumed = await h.run([success], { trialRevision });
  assert.equal(resumed.status, "shadow");
  assert.equal(resumed.versionId, saved.versionId);
  assert.deepEqual(h.requests[0]?.content.draft.negativeExamples, []);
  assert.equal((await h.current()).activations[0]?.pointer, "shadow");
  assert.ok(await h.catalog());
  assert.equal(await h.catalog(rare), undefined);
  assert.equal((await h.run([success], { trialRevision })).status, "unchanged");
  await h.run([success, correction(["a"])]);
  assert.equal(await h.catalog(), undefined);
  assert.equal((await h.run([success], { trialRevision })).status, "waiting");
  assert.equal(h.requests.length, 1);
});

test("sampling and weak source metadata cannot turn old or incomplete experience into a first trial", async t => {
  const h = await harness(t), trialRevision = comparison;
  const invalid = [
    { ...success, sourceRef: "user_explicit:claim" },
    { ...success, episode: { ...success.episode, checks: ["  "] } },
    { ...success, episode: { ...success.episode, trajectory: { ...success.episode.trajectory, nodeIds: ["a", "a"] } } },
    { ...success, episode: { ...success.episode, trajectory: { ...success.episode.trajectory, stepCount: 3 } } },
    { ...success, episode: { ...success.episode, failureMode: "unresolved failure" } },
    { ...success, episode: { ...success.episode, steps: ["download remote package", "generate outputs"] } },
  ];
  for (const fact of invalid) await h.run([fact], { trialRevision });
  await h.run([success, failure], { trialRevision });
  await h.run([success, another], { trialRevision });
  await h.run([failure], { trialRevision });
  assert.equal((await h.current()).assets.length, 0);
  assert.equal((await h.run([success], { trialRevision })).status, "shadow");
  assert.equal(h.requests.length, 1);
});

test("a baseline mismatch does not field or keep retrying a single example, a new comparison can recover", async t => {
  const h = await harness(t);
  const mismatch = { trialRevision: comparison, check: (request: SkillTrialRequest) => h.evaluate(request, "baseline:observed-failures") };
  const first = await h.run([success], mismatch);
  assert.equal(first.reason, "trial_binding_mismatch");
  assert.equal(await h.catalog(), undefined);
  await h.run([success], mismatch);
  assert.equal(h.requests.length, 1);

  const revised = "execution:replay:second";
  const recovered = await h.run([success], { trialRevision: revised, check: request => h.evaluate(request, revised) });
  assert.equal(recovered.status, "shadow");
  assert.equal(recovered.versionId, first.versionId);
  assert.equal(h.requests.length, 2);
});

test("a first trial cannot reuse the demonstration run or its check as the control", async t => {
  const h = await harness(t);
  for (const trialRevision of [success.sourceRef, success.qualification.ref, `execution:${success.runId}`,
    `execution:${success.runId}#execution:other`, `execution:other#${success.qualification.ref}`]) {
    await h.run([success], { trialRevision, check: request => h.evaluate(request, trialRevision) });
    assert.equal(h.requests.length, 0, trialRevision);
    assert.equal((await h.current()).assets.length, 0);
  }
});

for (const anchor of [success.qualification.ref, `execution:${success.runId}`, `execution:other#${success.qualification.ref}`,
  `${comparison}#execution:other`, "execution:replay:one#execution:other"]) {
  test(`a first trial rejects overlapping candidate evidence ${anchor}`, async t => {
    const h = await harness(t);
    const result = await h.run([success], { trialRevision: comparison, check: request => h.evaluate(request, comparison, anchor) });
    assert.equal(result.reason, "trial_binding_mismatch");
    assert.equal((await h.current()).evidence.length, 0);
    assert.equal(await h.catalog(), undefined);
  });
}

test("a failed authority lookup cannot turn an external demonstration into verified transfer", async t => {
  const h = await harness(t);
  const result = await h.run([success], { trialRevision: comparison,
    check: async request => ({ ...await h.evaluate(request), receiptRef: "missing" }) });
  assert.equal(result.reason, "verification_receipt_unavailable");
  assert.equal((await h.current()).evidence.length, 0);
  assert.equal(await h.catalog(), undefined);
});

test("a first demonstration cannot bypass the byte allowance on submission or resume", async t => {
  const h = await harness(t), grant = { trialRevision: comparison, maxInputBytes: 16 };
  const tooSmall = await h.run([success], grant);
  assert.equal(tooSmall.reason, "family_exceeds_allowance");
  assert.equal((await h.current()).assets.length, 0);
  const saved = await h.run([success], { trialRevision: comparison, maxEvaluations: 0 });
  assert.equal(saved.reason, "evaluation_allowance_exhausted");
  await h.run([success], grant);
  assert.equal(h.requests.length, 0);
});

test("an already attempted singleton comparison cannot block another ready family", async t => {
  const h = await harness(t);
  const trialRevision = comparison;
  const unrelated = supported.map(fact => ({ ...fact, runId: `other:${fact.runId}`,
    episode: { ...fact.episode, id: `other:${fact.episode.id}`, taskFamily: { ...family, id: "z-other" } } }));
  const first = await h.run([success], { trialRevision, check: async () => ({ kind: "waiting", reason: "pending" }) });
  assert.equal(first.reason, "pending");
  const next = await h.run([success, ...unrelated], { trialRevision });
  assert.equal(next.status, "shadow");
  assert.equal(h.requests.at(-1)?.content.draft.taskFamily.id, "z-other");
  assert.equal(h.requests.length, 2);
});
