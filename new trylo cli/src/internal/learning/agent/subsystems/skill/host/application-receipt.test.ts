import assert from "node:assert/strict";
import test from "node:test";
import type { SessionRecord } from "../../../../../ports/session.js";
import type { Transcript, TranscriptItem } from "../../../../../protocol/transcript.js";
import { contentHashOf } from "../../../../control/hash.js";
import { emptyBoardState, type BoardState } from "../../../../control/state.js";
import { projectSkillCentralFeedbackChanges } from "../control/central-feedback-changes.js";
import { readSkillLifecycleFeedbackUnit, skillLifecycleProjection } from "../control/lifecycle.js";
import { createSkillLifecycleObserver } from "./lifecycle-observer.js";

const scope = "workspace:lifecycle", sessionId = "session", at = "2026-12-12T00:00:00.000Z";
const issueId = "issue", grantId = "grant", jobId = "job";
const names = ["release-units", "release-labels"];
const pendingRef = (id: string) => `hermes-pending:skills:${id}`;

async function fixture() {
  let enabled = true;
  let state: BoardState = { ...emptyBoardState(),
    learningIssues: [{ schemaVersion: 1, issueId, scope, revision: 3, problemKey: "original", createdAt: at, updatedAt: at,
      decision: { kind: "resolved", reason: "staged", sourceRefs: [], decidedAt: at, revision: 3 },
      reports: [{ reportId: "report", source: { subsystem: "skill", taskId: "source", versionId: sessionId }, facts: [], evidenceRefs: [] }] }],
    jobs: [{ jobId, observationId: issueId, domain: "skill", scope, state: "succeeded", attempt: 1, maxAttempts: 1,
      breakerOpen: false, dedupeKey: jobId, coordination: { issueId, grantId, resultRefs: names.map(pendingRef) } }],
    centralLearningGrants: [{ schemaVersion: 2, grantId, jobId, issueId, scope, budgetId: "budget", domain: "skill",
      focusRevision: 2, steps: 1, status: "closed", reservations: [],
      allowance: { schemaVersion: 2, unit: "total_model_tokens", maxTokens: 10000, maxCalls: 2, maxSteps: 2, maxPromptChars: 2000 } }] };
  const observer = createSkillLifecycleObserver({ enabled: () => enabled,
    board: { load: async () => ({ ok: true, state, generation: 0 }) },
    async append(revision, draft) {
      assert.equal(revision, state.sequence);
      const sequence = revision + 1;
      state = { ...state, sequence, rewardV2Facts: [...state.rewardV2Facts ?? [], { ...draft, sequence }] };
      return { status: "written", revision: sequence };
    } });
  for (const name of names) {
    const expectedHash = "sha256:" + contentHashOf(name);
    await observer.recordApproval({ at, pendingId: name, expectedHash, reply: { ok: true, result: {
      success: true, committed: true, kept_pending: false, pendingId: name, payloadHash: expectedHash, skillName: name,
      action: "create", instructionHash: contentHashOf(name) } } });
  }
  return { observer, state: () => state, disable: () => { enabled = false; },
    frame: () => skillLifecycleProjection(state, scope, issueId)! };
}

function task(turn: number) {
  const turnId = `task-${turn}`, tool = "mcp__trylo-hermes-skills__skill_view";
  const transcript: TranscriptItem[] = [], records: SessionRecord[] = [];
  const add = (type: SessionRecord["type"], payload: SessionRecord["payload"]) =>
    records.push({ formatVersion: "1", sessionId, turnId, sequence: records.length + 1, type, payload,
      at: `2026-12-12T00:00:0${turn}.000Z` });
  function item(value: Transcript[number]) {
    add("transcript_item", value);
    transcript.push(value);
  }
  for (const name of names) {
    item({ kind: "tool_call", name: tool, arguments: { name }, sequence: transcript.length, toolCallId: name });
    item({ kind: "tool_result", name: tool, toolCallId: name, sequence: transcript.length, outcome: "succeeded", truncated: false,
      output: JSON.stringify({ success: true, name, content: name, tryloRawInstructionHash: contentHashOf(name) }) });
  }
  const action: TranscriptItem = { kind: "tool_call", name: "write_file", arguments: { path: "report", content: "12 kg" },
    toolCallId: "action", sequence: transcript.length };
  item(action);
  add("effect_issued", { key: "tool:action" });
  item({ kind: "tool_result", name: action.name, sequence: transcript.length, outcome: "succeeded",
    truncated: false, output: "file written", toolCallId: action.toolCallId });
  add("effect_committed", { key: "tool:action", outcome: "succeeded" });
  add("terminal", { reason: "completed" });
  return { scope, sessionId, turnId, transcript, records, action };
}

async function apply(f: Awaited<ReturnType<typeof fixture>>, turn: number) {
  const source = task(turn);
  await f.observer.recordTaskLoads(source);
  const loads = f.frame().records.filter(row => row.turnId === source.turnId && row.kind === "instruction_loaded");
  assert.equal(loads.length, 2);
  const input = { scope, records: source.records, loadRef: String(loads[0]!.sourceRef), evidenceRef: `step:${turn}`,
    actionSequence: source.action.sequence, actionHash: contentHashOf(source.action) };
  await f.observer.recordApplication(input);
  const applicationRef = String(f.frame().records.at(-1)?.sourceRef);
  return { input, other: String(loads[1]!.sourceRef), assessment: { scope, applicationRef, at: "2026-12-12T00:00:10.000Z", evidenceRef: `check:${turn}` } };
}

test("a journal with different content at the same position cannot prove a skill read", async () => {
  const f = await fixture(), source = task(1);
  const records = source.records.map(row => row.payload.kind === "tool_result" ? { ...row, payload: { ...row.payload, output: "unrelated" } } : row);
  await f.observer.recordTaskLoads({ ...source, records });
  assert.deepEqual(f.frame().records.map(row => row.kind), ["native_approved", "native_approved"]);
});

test("two reads, one applied action and late independent rejection produce distinct, replayable units", async () => {
  const f = await fixture(), { input, other, assessment } = await apply(f, 1);
  await f.observer.recordApplication(input);
  await assert.rejects(f.observer.recordApplication({ ...input, loadRef: other, evidenceRef: "other" }), /action_conflict/);
  await assert.rejects(f.observer.recordApplication({ ...input, records: task(2).records }), /load_binding/);
  await assert.rejects(f.observer.recordApplication({ ...input, actionHash: "0".repeat(64) }), /action_binding/);
  await assert.rejects(f.observer.recordApplication({ ...input, records: input.records.filter(row => row.type !== "effect_committed") }),
    /action_unconfirmed/);
  await assert.rejects(f.observer.recordAssessment({ ...assessment, applicationRef: other, verdict: "independent_failure" }), /application_missing/);
  await f.observer.recordAssessment({ ...assessment, verdict: "independent_pass" });
  assert.deepEqual(await f.observer.withheldVersions(scope), []);
  const late = { ...assessment, evidenceRef: "check:later", verdict: "independent_failure" as const };
  await f.observer.recordAssessment(late);
  await f.observer.recordAssessment(late);
  await assert.rejects(f.observer.recordAssessment({ ...late, verdict: "independent_pass" }), /evidence_conflict/);
  assert.deepEqual(await f.observer.withheldVersions(scope), [{ name: names[0], instructionHash: contentHashOf(names[0]) }]);
  assert.deepEqual(await f.observer.withheldVersions("other"), []);
  const changes = projectSkillCentralFeedbackChanges(f.state(), { scope });
  assert.deepEqual(changes.map(change => change.kind), ["approval", "approval", "delivery", "delivery", "adoption", "quality", "quality"]);
  for (const change of changes) {
    const unit = readSkillLifecycleFeedbackUnit(f.frame(), change);
    assert.equal(unit.kind, "found");
    assert.deepEqual(unit.sourceRefs, change.sourceRefs);
  }
  assert.doesNotMatch(JSON.stringify(f.frame()), /12 kg|file written/);
});

test("repeated failure requires distinct tasks and is evaluated in application order", async () => {
  const f = await fixture(), one = await apply(f, 1), two = await apply(f, 2), three = await apply(f, 3);
  await f.observer.recordAssessment({ ...one.assessment, verdict: "procedure_failure" });
  await f.observer.recordAssessment({ ...one.assessment, evidenceRef: "repeat:1", verdict: "procedure_failure" });
  await f.observer.recordAssessment({ ...three.assessment, verdict: "procedure_failure" });
  await f.observer.recordAssessment({ ...two.assessment, verdict: "comparison_improved" });
  assert.deepEqual(await f.observer.withheldVersions(scope), []);
  const four = await apply(f, 4);
  await f.observer.recordAssessment({ ...four.assessment, verdict: "procedure_failure" });
  assert.equal((await f.observer.withheldVersions(scope)).length, 1);
});

test("only an explicit revision of the same current assessment can lift its counterexample", async () => {
  const f = await fixture(), { assessment } = await apply(f, 1);
  const failure = { ...assessment, verdict: "independent_failure" as const };
  await f.observer.recordAssessment(failure);
  const original = String(f.frame().records.at(-1)!.sourceRef);
  const pass = { ...assessment, evidenceRef: "check:other", verdict: "independent_pass" as const };
  await f.observer.recordAssessment(pass);
  assert.equal((await f.observer.withheldVersions(scope)).length, 1);

  const repair = { ...pass, evidenceRef: "check:repair", supersedesRef: original };
  const other = await apply(f, 2);
  await assert.rejects(f.observer.recordAssessment({ ...repair, applicationRef: other.assessment.applicationRef }), /revision_binding/);
  await assert.rejects(f.observer.recordAssessment({ ...repair, at: "2026-12-12T00:00:09.000Z" }), /revision_binding/);
  await f.observer.recordAssessment(repair);
  await f.observer.recordAssessment(repair);
  await f.observer.recordAssessment(failure);
  assert.deepEqual(await f.observer.withheldVersions(scope), []);
  assert.equal(f.frame().records.filter(row => row.supersedesRef === original).length, 1);
  await assert.rejects(f.observer.recordAssessment({ ...repair, evidenceRef: "check:fork" }), /revision_binding/);

  const change = projectSkillCentralFeedbackChanges(f.state(), { scope }).at(-1)!;
  assert.ok(change.sourceRefs.includes(original));
  const unit = readSkillLifecycleFeedbackUnit(f.frame(), change);
  assert.equal(unit.kind, "found");
  if (unit.kind === "found") assert.equal(unit.payload.supersedesRef, original);
  await f.observer.recordAssessment({ ...repair, evidenceRef: "check:again", verdict: "user_correction",
    supersedesRef: change.factRef });
  assert.equal((await f.observer.withheldVersions(scope)).length, 1);
});

test("one attributed check helps discovery, a soft failure warns and an explicit withdrawal restores uncertainty", async () => {
  const f = await fixture(), { assessment } = await apply(f, 1);
  const version = { name: names[0], instructionHash: contentHashOf(names[0]) };
  const empty = { withheld: [], passed: [], caution: [] };
  assert.deepEqual(await f.observer.recommendations(scope), empty);
  await f.observer.recordAssessment({ ...assessment, verdict: "independent_pass" });
  const supersedesRef = String(f.frame().records.at(-1)!.sourceRef);
  assert.deepEqual(await f.observer.recommendations(scope), { ...empty, passed: [version] });
  assert.deepEqual(await f.observer.recommendations("workspace:other"), empty);
  await f.observer.recordAssessment({ ...assessment, verdict: "withdrawn", evidenceRef: "check:undo", supersedesRef });
  assert.deepEqual(await f.observer.recommendations(scope), empty);
  const next = await apply(f, 2);
  await f.observer.recordAssessment({ ...next.assessment, verdict: "procedure_failure" });
  assert.deepEqual(await f.observer.recommendations(scope), { ...empty, caution: [version] });
  const last = await apply(f, 3);
  await f.observer.recordAssessment({ ...last.assessment, verdict: "comparison_improved" });
  assert.deepEqual(await f.observer.recommendations(scope), { ...empty, passed: [version] });
  f.disable();
  assert.deepEqual(await f.observer.recommendations(scope), empty);
});

test("confirmed correction or environment mismatch stops only this version, collection off never records", async () => {
  for (const verdict of ["user_correction", "environment_mismatch", "comparison_regressed"] as const) {
    const f = await fixture(), { assessment } = await apply(f, 1);
    await f.observer.recordAssessment({ ...assessment, verdict });
    assert.deepEqual(await f.observer.withheldVersions(scope), [{ name: names[0], instructionHash: contentHashOf(names[0]) }]);
    const sequence = f.state().sequence;
    f.disable();
    await f.observer.recordAssessment({ ...assessment, evidenceRef: "later", verdict });
    assert.equal(f.state().sequence, sequence);
  }
});

test("a repeated tool id with a single effect cannot authenticate which call ran", async () => {
  const f = await fixture(), { input } = await apply(f, 1);
  const records = [...input.records];
  const call = records.find(row => row.payload.toolCallId === "action" && row.payload.kind === "tool_call")!;
  records.push({ ...call, sequence: records.length + 1, payload: { ...call.payload, sequence: 6 } });
  await assert.rejects(f.observer.recordApplication({ ...input, records }), /action_binding/);
});

test("a replayed approval with a different observation time cannot create a second native commit", async () => {
  const f = await fixture(), name = names[0]!, expectedHash = "sha256:" + contentHashOf(name);
  await f.observer.recordApproval({ at: "2026-12-12T00:00:08.000Z", pendingId: name, expectedHash, reply: { ok: true, result: {
    success: true, committed: true, kept_pending: false, pendingId: name, payloadHash: expectedHash, skillName: name,
    action: "create", instructionHash: contentHashOf(name) } } });
  assert.equal(f.frame().records.length, 2);
});
