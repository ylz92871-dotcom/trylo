import { testScratchPath } from "../../../../../testing/scratch.js";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { createBoardReader, withBoardWriter } from "../../../../../adapters/learning-store/file-event-store.js";
import type { GroundedCentralResearch } from "../../../../../integration/central-learning/research-intake-common.js";
import type { CentralStagePreparation } from "../../../../../integration/central-learning/contracts.js";
import { acceptCentralToolResearch as acceptGroundedToolResearch } from "../../../../../integration/central-learning/research-intake-tool.js";
import { centralMaterialFromPage } from "../../../../../integration/central-learning/deliberation-material.js";
import { retainFrozenStage } from "../../../../../integration/central-learning/stage-evidence.js";
import { recordCentralStageObservation } from "../../../../../integration/central-learning/observations.js";
import { createCentralRuntimeStore } from "../../../../../integration/central-learning/runtime-store.js";
import { createCentralRuntimeContextReader } from "../../../../../integration/central-learning/runtime-context.js";
import type { CentralPursuitCandidate } from "../../../../control/decision/pursuit-contract.js";
import { sessionContentAddress } from "../../../../../integration/learning-content/sources/session-address.js";
import { sessionContentRecordRef } from "../../../../../integration/learning-content/sources/session-decode.js";
import type { CoordinationAction } from "../../../../control/coordination-contract.js";
import { canonicalJson, contentHashOf } from "../../../../control/hash.js";
import { decodeToolLearningPlan } from "../domain/evolution/pipeline.js";
import { toolRecordedRequirements } from "../domain/evolution/research-lineage.js";
import { acceptCentralToolResearch } from "./central-research-intake.js";
import { createToolCentralLearning } from "./central-learning.js";
import { readToolCentralContinuation } from "./central-research-continuation.js";
import { createToolLearningFunding } from "./learning-funding.js";
import { workToolLearningPipeline } from "./pipeline-worker.js";
import { planForJob, resultForJob } from "./pipeline-records.js";
import { prepareToolPlanningContext } from "./pipeline-planning-context.js";

const at = "2026-11-05T01:00:00.000Z", scope = "workspace:tool-research", workspaceId = "legacy:tool-research";
const allowance = { schemaVersion: 2 as const, unit: "total_model_tokens" as const, maxTokens: 10000, maxCalls: 2, maxSteps: 2, maxPromptChars: 12000 };
const operation = { kind: "dispatch" as const, operationId: "op:tool-research", purpose: "Compare tool failure recovery",
  expectedChange: "A better investigation procedure", sourceRefs: ["source:tool-business"], allowance,
  destination: { plane: "agent" as const, domain: "tool" as const } };
const request: GroundedCentralResearch = { requestRef: "request:tool-research", domain: "tool", operation,
  intent: { intentId: "intent:tool-research", subject: { plane: "central", questionRef: "intent:tool-research" },
    goal: "Learn reusable recovery from repeated tool contract failures", rationale: "Solved tasks exposed a common tool limitation",
    conditions: ["structured tool outputs"], knowledge: [{ statement: "Retries did not fix mismatched contracts", conditions: "Same argument schema",
      sourceRefs: ["source:tool-business"] }], residual: ["What should the tool planner inspect first?"],
    commitment: { purpose: "Find reusable recovery", assumptions: ["Original business task is solved"], reconsiderWhen: ["Tool contract changes"] },
    revisionReason: "New comparative purpose", sourceRefs: ["source:tool-business"], continuation: { kind: "ready", operation } },
  materials: [{ ref: "source:tool-business", kind: "source", text: "Two solved tasks required correcting tool arguments after repeated failures.", sourceRefs: [] }],
  sourceRefs: ["source:tool-business"] };

for (const mode of ["original", "changed", "foreign", "partial", "tool_result", "unread", "uncited"] as const) {
  test(`central Tool requirement uses the exact scoped original user source (${mode})`, async t => {
    const root = await mkdtemp(testScratchPath("central-tool-user-source-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const sessionId = "ordinary-business", journalSequence = 2;
    const ref = sessionContentAddress({ sessionId, journalSequence });
    const originalRef = sessionContentRecordRef(sessionId, journalSequence);
    const text = "Accept only strings. Trim and lowercase each one. Keep the first occurrence of every normalized ID.";
    const page = { ref, originalRef, owner: "session" as const,
      origin: mode === "tool_result" ? "execution_result" as const : "user_statement" as const,
      originalScope: mode === "foreign" ? "workspace:foreign" : scope,
      start: mode === "partial" ? 1 : 0, end: text.length, totalChars: text.length,
      sourceHash: contentHashOf(text), coordinate: { runId: sessionId, sequence: journalSequence },
      text: mode === "partial" ? text.slice(1) : text };
    const material = centralMaterialFromPage(page);
    const dispatch = { ...request.operation, sourceRefs: [material.ref] };
    const grounded: GroundedCentralResearch = { ...request, operation: dispatch, sourceRefs: [material.ref, originalRef], materials: [material],
      intent: { ...request.intent, continuation: { kind: "ready", operation: dispatch },
        derivation: { relation: "Original business requirement", whenRelevant: "Same data transformation", parentRefs: [material.ref],
          citations: mode === "uncited" ? [] : [{ evidenceRef: material.ref, quote: page.text }] } } };
    const promiseReads: string[] = [];
    const signal = new AbortController().signal;
    const options = { boardRoot: root, scope, workspaceId, now: () => Date.parse(at), enabled: () => true,
      ...(mode === "unread" ? {} : { readMaterials: async (refs: readonly string[]) => {
        promiseReads.push(...refs);
        const changed = text + " Return only a count.";
        return mode === "changed" ? [centralMaterialFromPage({ ...page, text: changed,
          end: changed.length, totalChars: changed.length, sourceHash: contentHashOf(changed) })] : [material];
      } }) };
    const accepted = await acceptGroundedToolResearch(options, grounded, signal);
    assert.equal(accepted.status, "accepted", JSON.stringify(accepted));
    if (accepted.status !== "accepted") return;
    const board = await createBoardReader(root).load();
    assert.ok(board.ok);
    const issue = board.state.learningIssues!.find(row => row.issueId === accepted.issueId);
    const source = issue?.reports[0]?.source;
    assert.ok(source && "versionId" in source);
    const plan = planForJob(board.state, source.versionId);
    assert.ok(plan);
    const context = await prepareToolPlanningContext({ boardRoot: root, plan, jobId: source.versionId, attempt: 1,
      search: { status: "complete", candidates: [], failures: [] }, services: {}, signal },
    { grantId: "grant:context-only", maxTokens: 10000, maxCalls: 2, tokensRemaining: 10000, callsRemaining: 2, maxPromptChars: 12000 });
    assert.ok(context.ok, JSON.stringify(context));
    assert.deepEqual(context.context.requirements, toolRecordedRequirements(board.state, plan));
    assert.deepEqual(context.context.groundedSamples, []);
    if (mode === "original") {
      assert.deepEqual(promiseReads, [ref]);
      assert.equal(context.context.requirements.length, 1);
      assert.equal(context.context.requirements[0]?.kind, "user_requirement");
      assert.equal(context.context.requirements[0]?.ref, material.ref);
      assert.ok(context.context.requirements[0]?.text.endsWith(text));
      assert.equal(decodeToolLearningPlan({ ...plan, centralResearchTask: { ...plan.centralResearchTask, text: text + " silently edit originals" } }), undefined);
      assert.equal(decodeToolLearningPlan({ ...plan, trigger: { ...plan.trigger, evidenceRefs: [] } }), undefined);
    } else assert.deepEqual(context.context.requirements, []);
    if (mode === "unread") {
      const replay = await acceptGroundedToolResearch({ ...options, readMaterials: async () => [material] }, grounded, signal);
      assert.deepEqual(replay, accepted);
      const retained = await createBoardReader(root).load();
      assert.ok(retained.ok);
      assert.deepEqual(planForJob(retained.state, source.versionId), plan, "older native plans retain their original identity");
    }
  });
}

async function publish(boardRoot: string, pages: ReturnType<typeof centralMaterialFromPage>[] = []) {
  const store = createCentralRuntimeStore({ boardRoot, enabled: () => true });
  const before = await store.read(scope);
  const materials = [...request.materials, ...pages];
  const sourceRefs = materials.map(row => row.ref);
  const intent = { ...request.intent, continuation: { kind: "ready" as const, operation: { ...operation, sourceRefs } } };
  const result = await store.append({ expectedRevision: before.revision, previousRef: before.stateRef,
    state: { ...before.state, materials, intents: [intent] }, reason: "test_sources", sourceRefs });
  assert.equal(result.status, "written");
}

type Quote = Extract<CentralStagePreparation, { status: "ready" }>;

async function assign(boardRoot: string, quote: Quote, expectedIssueRevision: number) {
  const { source, stageRef, policyRef, offer } = quote;
  const input = { issueId: source.issueId, grantId: source.grantId, expectedIssueRevision, stageRef, policyRef,
    sourceBindingRef: source.sourceBindingRef, offer, ...(quote.sourceContext === undefined ? {} : { sourceContext: quote.sourceContext }) };
  const candidate: CentralPursuitCandidate = { opportunity: { opportunityId: offer.offerId, scope, offer,
    targetRef: "test:delivery", instanceRef: stageRef, sourceRef: input.sourceBindingRef, stage: source.domainStage.kind,
    conditionRef: "test:condition", baselineRef: "test:idle", windowRef: "test:window" }, source,
    readiness: { kind: "ready", sourceRef: input.sourceBindingRef, now: Date.parse(at), nextHandoff: null },
    target: { kind: "boundary-independent", sourceRef: "test:delivery" }, fee: { kind: "hard-budget-only", sourceRef: "budget:tool-research" },
    purpose: "focused_learning", objective: { instanceId: "test:objective", criterion: "proposal_delivered", definitionRef: "test:delivery",
      familyRef: "test:tool-source", familySourceRef: policyRef } };
  const stored = await retainFrozenStage({ boardRoot, candidate, input });
  assert.ok(stored.status === "retained", JSON.stringify(stored));
  const recorded = await recordCentralStageObservation({ boardRoot, candidate, input, enabled: () => true, mode: "initial",
    observed: { outcome: "pending", resultRefs: [], sourceRefs: [input.sourceBindingRef], reason: "test:assigned" } });
  assert.equal(recorded.status, "written", JSON.stringify(recorded));
  return stored.value;
}

for (const transfer of [false, true]) test(transfer ? "one new original resumes a managed Tool through the same Board, grant and worker"
  : "central tool purpose creates one truthful native plan and reaches the funded original pipeline", async t => {
  const root = await mkdtemp(testScratchPath("central-tool-research-"));

  t.after(async () => {
    assert.ok(root.startsWith(testScratchPath() + path.sep));
    await rm(root, { recursive: true, force: true });
  });
  const options = { boardRoot: root, scope, workspaceId, now: () => Date.parse(at), enabled: () => true };
  const signal = new AbortController().signal;
  const receptions = await Promise.all([acceptCentralToolResearch(options, request, signal),
    acceptCentralToolResearch({ ...options, now: () => Date.parse(at) + 1000 }, request, signal)]);
  const accepted = receptions.find(row => row.status === "accepted");
  assert.ok(accepted?.status === "accepted", JSON.stringify(receptions));
  assert.ok(receptions.every(row => row.status === "accepted" || row.reason === "multi_writer"));
  const repeated = await acceptCentralToolResearch({ ...options, now: () => Date.parse(at) + 1000 }, request, signal);
  assert.deepEqual(repeated, accepted);
  const load = async () => {
    const result = await createBoardReader(root).load();
    assert.ok(result.ok);
    return result.state;
  };
  let serial = 0;
  const apply = async (action: CoordinationAction) => {
    const result = await withBoardWriter(root, store => store.apply({ type: "coordinate_learning", commandId: `test:${++serial}`, issuedAt: at, action }));
    assert.ok(result.ok, JSON.stringify(result));
    return result.state;
  };
  const initial = (await load()).learningIssues!.find(row => row.issueId === accepted.issueId)!;

  assert.ok("subsystem" in initial.reports[0]!.source && initial.reports[0]!.source.subsystem === "tool");
  const jobId = "versionId" in initial.reports[0]!.source ? initial.reports[0]!.source.versionId : "";
  const plan = planForJob(await load(), jobId);
  assert.ok(plan);
  assert.equal(plan.trigger.action, "central_research");
  assert.equal(plan.trigger.proposalKey, request.requestRef);
  assert.ok(initial.reports[0]!.evidenceRefs.includes(request.intent.intentId));
  await apply({ kind: "decide", issueId: initial.issueId, expectedRevision: initial.revision, decision: "focused_learning", reason: "Test authorized tool research", sourceRefs: request.sourceRefs });
  await apply({ kind: "open_budget", expectedSequence: (await load()).sequence, budget: { schemaVersion: 1,
    budgetId: "budget:tool-research", scope, unit: "total_model_tokens", limits: { tokens: 20000, calls: 4, steps: 4 }, authorizationRef: "test:explicit" } });
  let plans = 0;
  if (transfer) await publish(root);
  const mode = transfer ? "after_turn" : "manual";
  const contextForIssue = transfer ? createCentralRuntimeContextReader(options)
    : async () => ({ ref: "context:tool-intent", text: canonicalJson({ intent: request.intent, materials: request.materials }) });
  const owner = createToolCentralLearning({ boardRoot: root, scope: workspaceId, centralScope: scope, now: options.now,
    authorized: () => true, modelRef: "scripted-tool", mode, contextForIssue,
    run: async (selected, binding, abort) => {
      const funding = createToolLearningFunding({ boardRoot: root, scope: workspaceId, centralScope: scope,
        now: options.now, managedBinding: binding });
      return workToolLearningPipeline({ boardRoot: root, scope: workspaceId, now: options.now, mode, signal: abort,
        ...(transfer ? { managedBinding: binding, centralScope: scope } : {}),
        jobIds: [selected], services: { ...(binding.centralSourceContext === undefined ? {} : { centralSourceContext: binding.centralSourceContext }),
          allowance: plan => funding.allowance(plan), releaseAllowance: () => funding.release(),
          search: async () => { throw new Error("No public search requested"); }, evolve: async () => { throw new Error("No construction requested"); },
          plan: async context => {
            plans += 1;
            assert.equal(context.plan.trigger.action, "central_research");
            assert.ok(context.centralSourceContext?.text.includes(request.intent.goal));
            assert.ok(context.centralSourceContext?.text.includes(request.intent.knowledge[0]!.statement));
            if (plans === 2) assert.ok(context.centralSourceContext?.text.includes("Arguments must be integers"));
            const call = `test:tool-planning-call:${plans}`;
            assert.ok((await funding.reserve(call, 1000)).ok);
            assert.ok((await funding.settle(call, { kind: "reported", totalTokens: 100, model: "scripted-tool" })).ok);

            return { action: "defer", reason: "more_evidence", neededEvidence: ["An authoritative tool contract"],
              rationale: "The source shows contract mismatch", existingInsufficiency: "Contract is unknown", expectedBenefit: "Avoid blind retries",
              constructionCost: "No construction", alternatives: ["Inspect the authoritative contract"] };
          } } });
    } });
  const authorizedAllowance = transfer ? { ...allowance, maxPromptChars: 24000 } : allowance;
  const quoted = await owner.prepare({ issueId: accepted.issueId, authorizedAllowance }, signal);
  assert.ok(quoted.status === "ready", JSON.stringify(quoted));
  const before = await load(), focused = before.learningIssues!.find(row => row.issueId === accepted.issueId)!;

  await apply({ kind: "fund", domain: "tool", issueId: focused.issueId, expectedRevision: focused.revision, grantId: quoted.source.grantId,
    allowance: authorizedAllowance, budgetId: "budget:tool-research", authorizationRef: "test:explicit", planRef: "test:plan", expectedSequence: before.sequence });
  const issue = (await load()).learningIssues!.find(row => row.issueId === accepted.issueId)!;
  const first = transfer ? await assign(root, quoted, issue.revision) : undefined;
  const result = await owner.dispatch(first?.input ?? { issueId: issue.issueId, grantId: quoted.source.grantId, expectedIssueRevision: issue.revision,
    stageRef: quoted.stageRef, policyRef: quoted.policyRef, sourceBindingRef: quoted.source.sourceBindingRef, offer: quoted.offer }, signal);

  assert.ok(result.ok, JSON.stringify(result));
  assert.equal(plans, 1);
  const board = await load(), native = board.jobs.find(row => row.jobId === jobId)!;

  assert.equal(native.state, "waiting_evidence");
  assert.equal(resultForJob(board, jobId, native.attempt)?.code, "more_evidence");
  assert.equal(board.centralLearningGrants!.length, 1);
  assert.equal(board.centralLearningGrants![0]!.reservations.length, 1);
  if (!first) return;

  const prepare = () => owner.prepare({ issueId: issue.issueId, authorizedAllowance }, signal);
  const continuation = async () => {
    const context = await contextForIssue(issue.issueId);
    assert.ok(context);
    return readToolCentralContinuation({ board: await load(), scope, issueId: issue.issueId,
      grantId: quoted.source.grantId, programRef: request.requestRef, lastStage: first },
    { workspaceId, mode, executionAuthorized: false, context });
  };
  assert.equal((await continuation()).kind, "waiting");
  assert.equal((await prepare()).status, "waiting");
  const text = "Arguments must be integers according to the user contract.";
  const fresh = centralMaterialFromPage({ ref: "source:contract", originalRef: "source:contract", originalScope: scope,
    owner: "session", origin: "user_statement", coordinate: { runId: "run", sequence: 2 }, start: 0, end: text.length,
    totalChars: text.length, sourceHash: contentHashOf(text), text });
  await publish(root, [fresh]);
  const resume = await continuation();
  assert.equal(resume.kind, "continuable", JSON.stringify(resume));
  const next = await prepare();
  assert.ok(next.status === "ready", JSON.stringify(next));
  const revision = (await load()).learningIssues!.find(row => row.issueId === issue.issueId)!.revision;
  const second = await assign(root, next, revision);
  const resumed = await owner.dispatch(second.input, signal);
  assert.ok(resumed.ok, JSON.stringify(resumed));
  assert.equal(plans, 2);
  const final = await load();
  assert.equal(final.centralLearningGrants!.length, 1);
  assert.equal(final.centralLearningGrants![0]!.reservations.length, 2);
  assert.equal(final.jobs.find(row => row.jobId === jobId)!.attempt, 2);
  assert.equal((await prepare()).status, "waiting", "the same page cannot wake a second time");
});
