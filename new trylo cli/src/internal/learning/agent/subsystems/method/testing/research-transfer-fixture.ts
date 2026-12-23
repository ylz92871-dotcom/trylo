import assert from "node:assert/strict";
import { createMethodBoardWriter } from "../adapters/board-writer.js";
import { createExperienceStore } from "../adapters/experience-store.js";
import { createExperienceTools, METHOD_CONTEXT_TOOL } from "../adapters/experience-tools.js";
import { createExperienceRuntime } from "../orchestration/experience-runtime.js";
import type { CentralMethodResearchCandidate } from "../adapters/central-research-candidate.js";
import { compileSlot } from "../orchestration/compile.js";
import { selectExperiences } from "../orchestration/experience-selection.js";
import type { ExperienceView } from "../orchestration/experience-runtime.js";
import type { ReviewFact } from "../domain/experience-state.js";

const tools = [METHOD_CONTEXT_TOOL, "read_file"];

export async function checkResearchTransfer(root: string, candidate: CentralMethodResearchCandidate, proposalId: string, at: string) {
  const { versionId, scopeId } = candidate;
  const store = createExperienceStore(root, () => at);
  const writer = createMethodBoardWriter(root);
  const signal = new AbortController().signal;

  async function query(taskId: string, situation: string, facts: Record<string, string>) {
    const runtime = createExperienceRuntime({ store, emit: () => {}, correct: async () => {}, revise: async () => {} });
    const api = createExperienceTools({ runtime, taskId });
    const catalog = await runtime.slot(taskId, tools, situation);
    const context = { situation, opportunityId: taskId, features: { format: "json", ...facts } };
    const answer = await api.execute({ name: METHOD_CONTEXT_TOOL, toolCallId: taskId, arguments: { operation: "context", ...context } }, signal);
    assert.ok(answer.outcome === "result");
    return { taskId, runtime, api, output: answer.output, catalog: catalog?.message.content };
  }

  async function practice(run: Awaited<ReturnType<typeof query>>, helped: boolean, result: string) {
    const { taskId, runtime, api } = run;
    for (const beat of [1, 2]) {
      const slot = await runtime.slot(taskId, tools, undefined, undefined, beat * 10);
      const binding = slot?.receipts.find(item => item.versionId === versionId)?.binding;
      assert.ok(binding);
      const exposureId = taskId + "-" + beat;
      assert.ok((await writer.recordUse({ writeId: exposureId, exposureId, versionId, proposalId, turnId: taskId, beat,
        requestId: "request:" + exposureId, scope: scopeId, observedAt: at, binding })).ok);
      if (beat === 1) {
        const adopted = await api.execute({ name: METHOD_CONTEXT_TOOL, toolCallId: "adopt:" + taskId,
          arguments: { operation: "adopt", versionId, scopeId, reason: "Inspect the referenced schema" } }, signal);
        assert.equal(adopted.outcome, "result");
      } else {
        await runtime.observeBeat?.({ turnId: taskId, beat, failures: [], succeededTools: ["read_file"], toolNames: ["read_file"],
          executionSpan: { firstSequence: 21, lastSequence: 22, toolNames: ["read_file"] } });
        assert.ok((await writer.recordFeedback({ writeId: "feedback:" + taskId, exposureId, versionId, turnId: taskId,
          helped, observedAt: at, application: { practice: "Read the schema", result } })).ok);
      }
    }
  }

  const transfer = await query("shipment", "按收货接口的约定核对运单字段", { schemaRole: "binding", artifact: "waybill" });
  assert.ok(transfer.output.includes(versionId));
  await practice(transfer, true, "Found required tracking number");
  const example = { schemaRole: "illustrative", artifact: "sample" };
  const pending = await query("parallel", "Read sample data", example);
  const demo = await query("demo", "Show a sample, the schema is illustrative", example);
  await practice(demo, false, "Example fields were optional, requiring them rejected a valid demo");

  const rejected = await query("new-demo", "只需展示样例", example);
  assert.match(rejected.output, /"selected":\[\]/);
  assert.match(rejected.output, /normal_planning/);
  assert.doesNotMatch(rejected.catalog ?? "", /waybill|invoice/);
  assert.match(rejected.catalog ?? "", /schemaRole/);
  const missing = await query("unknown", "Check another file", {});
  assert.match(missing.output, /clarify_scope_facts/);
  assert.match(missing.output, /schemaRole/);
  const old = await query("return", "Verify an order against its contract", { schemaRole: "binding", artifact: "order" });
  assert.ok(old.output.includes(versionId));
  assert.match(old.output, /"stable":false/);
  const stale = await pending.api.execute({ name: METHOD_CONTEXT_TOOL, toolCallId: "late",
    arguments: { operation: "adopt", versionId, scopeId, reason: "Old selection" } }, signal);
  assert.notEqual(stale.outcome, "result");
  const expanded = JSON.parse(await old.runtime.expand(versionId));
  assert.equal(expanded.scopes[0].contrast.support.length, 2);
  assert.equal(expanded.scopes[0].contrast.counterexamples.length, 1);
  checkEvidenceBoundaries(await store.load(), versionId);
}

function checkEvidenceBoundaries(view: ExperienceView, versionId: string) {
  const context = { taskId: "probe", opportunityId: "probe", situation: "A demonstration",
    features: { format: "json", schemaRole: "illustrative" } };
  const selected = (source: ExperienceView) => selectExperiences(source, context, new Set(), tools);
  const negative = view.observations.find(item => item.taskId === "demo")!;
  const corrected = { ...negative, revision: 1, outcome: "helped" as const };
  assert.equal(selected({ ...view, observations: [...view.observations, corrected] }).length, 1);
  assert.equal(selected({ ...view, observations: view.observations.filter(item => item.taskId !== "shipment") }).length, 0,
    "two covarying fields cannot establish a unique condition");
  const unrelated = view.facts.map(item => item.kind === "execution" && item.trace.taskId === "demo"
    ? { ...item, trace: { ...item.trace, succeededTools: ["list_files"] } } : item);
  assert.equal(selected({ ...view, facts: unrelated }).length, 1, "an unrelated tool cannot establish a read trial");
  const legacy = compileSlot({ archive: view.variants, toolNames: tools, currentFamily: undefined,
    hookLabels: undefined, slotChars: 1200, slotCards: 8 });
  assert.ok(!legacy.variants.some(item => item.versionId === versionId), "tool-only compilation lacks scope facts");
  checkCompiledIsolation(view, versionId);
}

// Controlled planning projection only. No simulated review is written to the Board.
function checkCompiledIsolation(view: ExperienceView, versionId: string) {
  const compilationId = "compiled-schema";
  const scopeId = "research-source";
  const review: ReviewFact = { kind: "review", versionId, scopeId, factId: compilationId, snapshotId: "compiled-snapshot",
    sequence: Math.min(...view.observations.map(item => item.sequence)) - 1, evidenceRevisions: [],
    review: { decision: "promote", score: .95, sources: [versionId], reason: "Controlled planning fixture",
      compact: { when: "Validate a payload", action: "Check the contract", exceptions: "Skip examples" } } };
  const compiled: ExperienceView = { ...view,
    fieldings: (view.fieldings ?? []).map(row => row.binding ? { ...row, binding: { ...row.binding, compilationId } } : row),
    observations: view.observations.map(item => ({ ...item, compilationId })),
    facts: [review, ...view.facts.map(item => item.kind === "execution" ? { ...item, trace: { ...item.trace, compilationId } } : item)] };
  const context = { taskId: "compiled", opportunityId: "test", situation: "Inspect example",
    features: { format: "json", schemaRole: "illustrative" } };
  assert.equal(selectExperiences(compiled, context, new Set(), tools).length, 0);
  assert.equal(selectExperiences(compiled, context, new Set(), tools, { versionId, scopeId })[0]?.stable, false);
  const matching = { ...context, features: { format: "json", schemaRole: "binding" } };
  assert.equal(selectExperiences(compiled, matching, new Set(), tools)[0]?.compilationId, compilationId);
  const replacement = { ...review, factId: "replacement", sequence: view.sequence + 1 };
  assert.equal(selectExperiences({ ...compiled, facts: [...compiled.facts, replacement] }, context,
    new Set(), tools)[0]?.compilationId, replacement.factId);
}
