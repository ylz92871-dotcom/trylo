import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadReaders, replayArchive, summarizeBoard } from "./central-replay.mjs";

const build = process.env.TRYLO_CENTRAL_REPLAY_BUILD ?? fileURLToPath(new URL("../../dist/", import.meta.url));
const readers = await loadReaders(build);
const { buildOrganizationRecord } = await import(pathToFileURL(path.resolve(build, "internal/learning/central/organization/records.js")));
const { contentHashOf } = await import(pathToFileURL(path.resolve(build, "internal/learning/control/hash.js")));

test("an omitted or nonexistent archive never falls back to a user's live Board", async () => {
  const script = fileURLToPath(new URL("./central-replay.mjs", import.meta.url));
  const child = spawnSync(process.execPath, [script], { encoding: "utf8", windowsHide: true });
  assert.equal(child.status, 2);
  assert.match(child.stderr, /--board/);
  assert.equal(child.stdout, "");
  await assert.rejects(replayArchive(path.join(script, "missing"), readers), /missing_archive/);
});

test("the effective projection excludes superseded observations and keeps shared units separate from decisions", () => {
  const facts = [];
  function append(value) {
    const draft = buildOrganizationRecord("scope-a", value);
    facts.push({ ...draft, sequence: facts.length + 1 });
    return draft.id;
  }
  function feedback(decisionRef, unitRef, result, supersedes = null) {
    return append({ kind: "feedback", decisionRef, unitRef, result, supersedes, sourceRefs: ["source:a"] });
  }

  for (const decisionRef of ["decision:a", "decision:b"]) {
    append({ kind: "decision", decisionRef, purposeRef: "intent:a", context: {
      purpose: "private purpose", conditionKeys: [], known: [], residual: [] },
      program: { programRef: "program:a", depth: "short", timing: "now" },
      expectation: { change: "verify output", uncertainties: [] },
      alternatives: [], issueRefs: [], stageRefs: [], sourceRefs: ["source:a"], experienceUse: null });
    feedback(decisionRef, "cost:shared", { kind: "cost", usage: { kind: "reported", tokens: 100, calls: 1, steps: 1 } });
  }

  feedback("decision:a", "use:a", { kind: "adoption", state: "used", exposureRef: "exp:a", artifactRefs: ["v1"] });
  const pending = { kind: "outcome", state: "pending", summary: "private result", exposureRef: "exp:a", attribution: "unknown" };
  const first = feedback("decision:a", "result:a", pending);
  feedback("decision:a", "result:a", { ...pending, state: "observed" }, first);
  feedback("decision:b", "result:b", { ...pending, state: "unknown", exposureRef: null });
  const report = summarizeBoard({ sequence: facts.length, rewardV2Facts: facts, assets: [] }, readers);
  assert.deepEqual(report.organization.feedback, { progress: 0, cost: 2, adoption: 1, outcome: 2, correction: 0 });
  assert.equal(report.organization.distinctUnits.cost, 1);
  assert.equal(report.organization.historyCount, 6);
  assert.deepEqual(report.organization.outcomeStates, { observed: 1, pending: 0, unknown: 1 });
  assert.deepEqual(report.organization.observedAttribution, { unknown: 1, source_reported: 0 });
  assert.equal(report.spending.central.reportedTokens, 0);
  assert.doesNotMatch(JSON.stringify(report), /private|scope-a|exp:a/);
});

test("unknown and unsettled funds are not reported spending and native calls remain separate", () => {
  const reported = { state: "settled", maxTokens: 100, usage: { kind: "reported", totalTokens: 20 } };
  const central = { kind: "central_deliberation" };
  const report = summarizeBoard({ sequence: 10, assets: [],
    centralLearningBudgets: [{ scope: "scope-a", accounting: [
      { owner: central, ...reported }, { owner: { kind: "user_learning" }, ...reported },
      { owner: central, state: "reserved", maxTokens: 140 },
      { owner: central, state: "settled", maxTokens: 90, usage: { kind: "unknown" } },
    ] }],
    centralLearningGrants: [{ scope: "scope-a", domain: "tool", reservations: [reported, reported] }],
  }, readers);
  assert.deepEqual(report.spending.central, { reportedCalls: 1, reportedTokens: 20, unknownCalls: 1,
    unknownReservedTokens: 90, unsettledCalls: 1, unsettledReservedTokens: 140 });
  assert.equal(report.spending.user.reportedTokens, 20);
  assert.equal(report.spending.native.tool.reportedTokens, 40);
  assert.equal(report.runtime.dispatchWithFrame, 0);
});

function assessedBoard() {
  const contentHash = "a".repeat(64), scope = "tool:v1";
  const uses = ["one", "two"].map(useId => ({ useId, versionId: "v1", sessionId: "s1", scope, contentHash,
    workspaceId: "work:a", execution: "returned", quality: "unverified" }));
  const assessments = [
    { source: "model", useIds: ["one"], outcome: "solved" },
    { source: "verifier", useIds: ["one", "two"], outcome: "partial" },
  ];
  const assets = assessments.map((assessment, index) => {
    const content = { schemaVersion: 1, type: "tool_task_feedback", scope, contentHash,
      occurredAt: "2026-12-01T00:00:00.000Z",
      feedback: { ...assessment, schemaVersion: 1, feedbackId: "report-" + index, versionId: "v1",
        sessionId: "s1", taskId: "t1", evidenceRefs: ["fact-1"], situation: "two batches",
        summary: "aggregate result", attribution: "unknown", recommendation: "unknown" } };
    return { schemaVersion: 1, kind: "workflow", scope, versionId: "feedback-" + index,
      createdFromProposalId: "proposal-" + index, contentHash: contentHashOf(content), content };
  });
  const proposals = assets.map(asset => ({ proposalId: asset.createdFromProposalId, assetKind: asset.kind, scope, lifecycle: "active" }));
  return { sequence: 12, assets, proposals, toolUses: uses, tombstones: [] };
}

test("a joint verifier report counts once and model reports stay separate from independent results", () => {
  const result = summarizeBoard(assessedBoard(), readers);
  assert.equal(result.tool.uses, 2);
  assert.equal(result.tool.unverifiedUses, 2);
  assert.equal(result.tool.withExternalAssessment, 2);
  assert.equal(result.tool.assessmentsBySource.model, 1);
  assert.deepEqual(result.tool.verifierOutcomes, { solved: 0, partial: 1, unsolved: 0, unknown: 0 });
  assert.equal(result.organization.feedback.outcome, 0);
});

test("an unbound assessment cannot silently appear as a Board with no assessments", () => {
  const board = { ...assessedBoard(), toolUses: [] };
  assert.throws(() => summarizeBoard(board, readers), /tool_feedback_binding_mismatch/);
});
