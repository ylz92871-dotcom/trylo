import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { registerHooks } from "node:module";
import path from "node:path";
import test from "node:test";
import { createBoardReader, withBoardWriter } from "../../adapters/learning-store/file-event-store.js";
import type { ProviderPort } from "../../ports/provider.js";
import type { BoardCommand } from "../../learning/control/commands.js";
import type { CoordinationAction } from "../../learning/control/coordination-contract.js";
import type { ToolEvolutionCandidate, ToolEvolutionRequest } from "../../learning/agent/subsystems/tool/domain/evolution/contracts.js";
import type { ToolEvolutionVerifier } from "../../learning/agent/subsystems/tool/domain/evolution/verification.js";
import { contentHashOf } from "../../learning/control/hash.js";
import { resultVersionId, type ToolLearningPlan } from "../../learning/agent/subsystems/tool/domain/evolution/pipeline.js";
import { toolLearningFundingIdentity } from "../../learning/agent/subsystems/tool/domain/evolution/funding-identity.js";
import { nominateToolLearningSource, type ManagedToolFundingBinding } from "../../learning/agent/subsystems/tool/runtime/learning-funding.js";
import { enqueueToolLearningPlan, registerToolLearningRecipe } from "../../learning/agent/subsystems/tool/runtime/pipeline-queue.js";
import { verifyRetainedToolGeneration } from "../../learning/agent/subsystems/tool/runtime/verification-recovery.js";
import { testScratchPath } from "../../testing/scratch.js";
import type { CliContext } from "./context.js";
import { parseRun } from "./args-run.js";
import { workspaceIdentity } from "./wiring-catalog.js";

const verificationFixtureAt = "2026-12-03T02:00:00.000Z";
const verificationFixtureNow = () => Date.parse(verificationFixtureAt);
const verificationFixtureCandidate: ToolEvolutionCandidate = {
  identity: "count_entries", description: "Count entries in an array.",
  source: "module.exports = items => { if (!Array.isArray(items)) throw Object.assign(new Error('invalid'), {code:'bad_input'}); return items.length; };",
  inputSchema: { type: ["array", "null"] },
  mastery: { whenToUse: ["Count array entries"], preconditions: ["Load the source array"], pitfalls: ["Null is invalid"] },
};

async function seedManagedVerificationJob(boardRoot: string, centralScope: string, scope: string) {
  const request: ToolEvolutionRequest = { schemaVersion: 1, requestId: "fixture:verification", scope, capability: "TEST ONLY count entries",
    operation: "create", evidence: [
      { sampleId: "original-a", role: "source", input: [1], expected: { kind: "value", value: 1 } },
      { sampleId: "original-b", role: "source", input: [2, 3], expected: { kind: "value", value: 2 } },
      { sampleId: "variation", role: "variation", input: [], expected: { kind: "value", value: 0 } },
      { sampleId: "counterexample", role: "counterexample", input: null, expected: { kind: "error", code: "bad_input" } },
    ] };
  const plan: ToolLearningPlan = { type: "tool_learning_plan", schemaVersion: 1, scope, capability: request.capability,
    trigger: { runId: "fixture:original-task", proposalKey: "local-verifier", evidenceRefs: ["task:original"], action: "user_requested" },
    createdAt: verificationFixtureAt };
  const job = await enqueueToolLearningPlan(boardRoot, plan);
  assert.ok(job.ok);
  const recipe = await registerToolLearningRecipe(boardRoot, { type: "tool_learning_recipe", schemaVersion: 1, automation: "manual", request },
    verificationFixtureAt);
  assert.ok(recipe.ok);
  const load = async () => {
    const loaded = await createBoardReader(boardRoot).load();
    assert.ok(loaded.ok);
    return loaded.state;
  };
  const apply = async (entry: BoardCommand) => {
    const applied = await withBoardWriter(boardRoot, store => store.apply(entry));
    assert.ok(applied.ok);
  };
  let serial = 0;
  const act = (action: CoordinationAction) => apply({ type: "coordinate_learning", commandId: `verification-fixture:${++serial}`,
    issuedAt: verificationFixtureAt, action });
  const identity = toolLearningFundingIdentity(plan);
  const nominated = await nominateToolLearningSource({ boardRoot, scope, centralScope, now: verificationFixtureNow }, plan, new AbortController().signal);
  assert.ok(nominated.ok);
  await act({ kind: "decide", issueId: identity.issueId, expectedRevision: 1, decision: "focused_learning",
    reason: "TEST ONLY exact original source", sourceRefs: ["task:original"] });
  const budget = { schemaVersion: 1 as const, budgetId: "fixture:root", scope: centralScope, unit: "total_model_tokens" as const,
    limits: { tokens: 96000, calls: 4, steps: 4 }, authorizationRef: "fixture:authorization" };
  await act({ kind: "open_budget", expectedSequence: (await load()).sequence, budget });
  await act({ kind: "fund", issueId: identity.issueId, expectedRevision: 2, grantId: identity.grantId, domain: "tool",
    allowance: { schemaVersion: 2, unit: "total_model_tokens", maxTokens: 64000, maxCalls: 3, maxSteps: 3, maxPromptChars: 48000 },
    budgetId: budget.budgetId, expectedSequence: (await load()).sequence, authorizationRef: budget.authorizationRef, planRef: "fixture:assignment" });
  const binding: ManagedToolFundingBinding = { issueId: identity.issueId, grantId: identity.grantId, budgetId: budget.budgetId,
    expectedIssueRevision: (await load()).learningIssues!.find(row => row.issueId === identity.issueId)!.revision };
  return { jobId: job.jobId, binding, load, apply };
}

test("existing exact Tool work verifies managed retained source without another provider request", async t => {
  let verifier: ToolEvolutionVerifier = { verify: async () => assert.fail("no verifier step selected") };
  let providerCalls = 0, verificationCalls = 0, serial = 0;
  const slot = "__tryloLocalToolVerificationFixture";
  Reflect.set(globalThis, slot, () => ({ verifier, permission: {} }));
  const hooks = registerHooks({ load(url, context, nextLoad) {
    if (url.endsWith("/tool-evolution-execution.js")) return { format: "module", shortCircuit: true,
      source: `export const toolEvolutionExecution = () => globalThis.${slot}();` };
    if (url.endsWith("/tool-research-wiring.js")) return { format: "module", shortCircuit: true,
      source: 'export const toolResearchServices = () => ({ search: async () => ({ status: "complete", candidates: [], failures: [] }) });' };
    return nextLoad(url, context);
  } });
  t.after(() => {
    hooks.deregister();
    Reflect.deleteProperty(globalThis, slot);
  });
  const { handleTools } = await import("./commands-tools.js");
  const { runToolCycle } = await import("./tool-cycle-wiring.js");
  const parent = testScratchPath("tool-verification-recovery");
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(path.join(parent, "case-"));
  t.after(async () => {
    assert.equal(path.dirname(path.resolve(root)), parent);
    await rm(root, { recursive: true, force: true });
  });
  const signal = new AbortController().signal;
  const parsed = parseRun(["--allow-tools", "run_shell", "fixture local verification"]);
  assert.equal(parsed.kind, "run");
  if (parsed.kind !== "run") return;
  const run = parsed.options;

  async function originate(name: string, measured: boolean) {
    const workspace = path.join(root, name, "workspace"), profile = path.join(root, name, "profile");
    const boardRoot = path.join(profile, "learning", "board");
    await mkdir(workspace, { recursive: true });
    const scope = workspaceIdentity(workspace);
    const f = await seedManagedVerificationJob(boardRoot, workspace, scope);
    let output = "";
    const ctx: CliContext = { cwd: workspace, homeDir: profile, env: { TRYLO_HOME: profile }, stdinIsTty: false, nodeVersion: "v24.0.0",
      readFile: () => undefined, writeFile: () => false, readDir: () => [], isDirectory: () => true, readStdin: async () => "",
      readLine: async () => undefined, readSecret: async () => assert.fail("recovery must not resolve a provider credential"),
      stdout: text => { output += text; }, stderr: () => {}, now: verificationFixtureNow, newId: label => `fixture:${label}:${++serial}` };
    const provider: ProviderPort = { async *stream(request) {
      providerCalls++;
      assert.equal(request.tools.length, 0);
      yield { type: "stream_start", providerId: "fixture", model: request.model, warnings: [] };
      yield { type: "text_delta", blockId: "candidate", text: JSON.stringify(verificationFixtureCandidate) };
      if (measured) yield { type: "usage", usage: { mode: "snapshot", inputTokens: 1000, outputTokens: 500, totalTokens: 1500,
        cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 } };
      yield { type: "finish", reason: "stop", rawReason: "stop", requiresFollowUp: false };
    } };
    const generation = await runToolCycle(ctx, { boardRoot, scope, centralScope: workspace, run, mode: "manual",
      signal, jobIds: [f.jobId], managedBinding: f.binding, frozenModel: { provider, model: "fixture", maxOutputTokens: 4000 } });
    assert.ok(generation.ok);
    assert.deepEqual(generation.results, [{ jobId: f.jobId, code: "verification_unavailable" }]);

    const current = await f.load();
    const grab = (state: typeof current) => ({
      reservations: state.centralLearningGrants!.find(row => row.grantId === f.binding.grantId)!.reservations,
      result: state.assets.find(row => row.versionId === resultVersionId(f.jobId, 1)),
      job: state.jobs.find(row => row.jobId === f.jobId),
    });
    const canonical = grab(current);
    assert.equal(canonical.reservations.length, 1);
    assert.equal(canonical.reservations[0]?.usage?.kind, measured ? "reported" : "unknown");
    assert.equal(canonical.job?.state, "failed");
    assert.equal(current.approvals.length, 0);
    assert.equal(current.activations.length, 0);
    assert.equal(current.assets.some(row => row.kind === "tool_package"), false);

    const work = async () => {
      output = "";
      const code = await handleTools(ctx, ["work", "--job-id", f.jobId, "--allow-tools", "run_shell", "--json"]);
      const state = await f.load();
      assert.deepEqual(grab(state), canonical);
      assert.equal(state.approvals.length, 0);
      assert.equal(state.activations.length, 0);
      return { code, body: JSON.parse(output), state };
    };
    return { ...f, selection: { boardRoot, scope, centralScope: workspace, jobId: f.jobId }, current, work };
  }

  const observe = (good: boolean): ToolEvolutionVerifier => ({ async verify(candidate, request) {
    verificationCalls++;
    assert.deepEqual(candidate, verificationFixtureCandidate);
    assert.deepEqual(request.evidence.map(sample => sample.sampleId), ["original-a", "original-b", "variation", "counterexample"]);
    return { verdict: good ? "pass" : "fail", candidateHash: contentHashOf(candidate), samplesHash: contentHashOf(request.evidence),
      checks: request.evidence.map(sample => ({ sampleId: sample.sampleId, role: sample.role,
        outcome: good || sample.role !== "counterexample" ? "passed" : "wrong_result", detail: "fixture executed exact frozen samples" })) };
  } });

  verifier = { verify: async () => { throw new Error("fixture verifier could not open the local execution environment"); } };
  const reported = await originate("reported", true);
  const draft = reported.current.assets.find(row => row.versionId.startsWith("tool-unverified-generation:"));
  assert.ok(draft && draft.kind === "workflow");
  assert.equal(JSON.stringify(draft.content).includes(verificationFixtureCandidate.identity), true);

  verifier = observe(true);
  const good = await reported.work();
  assert.equal(good.code, 0);
  assert.equal(good.body.results[0]?.code, "candidate_pending_review");
  assert.match(good.body.results[0]?.candidateVersionId, /^tool-evolution_v1_[a-f0-9]{64}$/);
  assert.equal(good.state.assets.filter(row => row.kind === "tool_package").length, 1);
  assert.deepEqual((await reported.work()).body, good.body);
  assert.equal(verificationCalls, 1, "the same verified candidate is returned without rerunning its source");

  verifier = { verify: async () => { throw new Error("fixture local execution is down"); } };
  const unknown = await originate("unknown", false);
  verifier = observe(false);
  const wrong = await unknown.work();
  assert.equal(wrong.body.code, "sample_checks_failed");
  assert.equal(wrong.state.assets.some(row => row.kind === "tool_package"), false);
  verifier = observe(true);
  assert.equal((await unknown.work()).body.code, "sample_checks_failed");
  assert.equal(verificationCalls, 2, "known business checks reject same-source retry");

  verifier = { verify: async (candidate, request) => ({ verdict: "unavailable", permissionBlocked: "denied", checks: [],
    candidateHash: contentHashOf(candidate), samplesHash: contentHashOf(request.evidence) }) };
  const denied = await originate("denied", true);
  assert.equal(denied.current.assets.some(row => row.versionId.startsWith("tool-unverified-generation:")), false);
  verifier = { verify: async () => assert.fail("an explicit denial cannot become a retained recovery") };
  const blocked = await denied.work();
  assert.deepEqual(blocked.body.results, []);
  assert.equal(blocked.state.assets.some(row => row.kind === "tool_package"), false);

  verifier = { verify: async () => { throw new Error("fixture verifier temporarily offline"); } };
  const withdrawn = await originate("withdrawn-during-check", true);
  const withdrawnDraft = withdrawn.current.assets.find(row => row.versionId.startsWith("tool-unverified-generation:"));
  assert.ok(withdrawnDraft);
  verifier = { async verify(candidate, request, abort) {
    await withdrawn.apply({ type: "tombstone", entityId: withdrawnDraft.versionId, entityType: "asset",
      commandId: "fixture:withdraw-draft", issuedAt: new Date(verificationFixtureNow()).toISOString(), reason: "fixture withdrew original source" });
    return observe(true).verify(candidate, request, abort);
  } };
  const stale = await withdrawn.work();
  assert.equal(stale.body.code, "verification_checkpoint_unavailable");
  assert.equal(stale.state.assets.some(row => row.kind === "tool_package"), false);

  verifier = { verify: async () => { throw new Error("fixture original verifier unavailable"); } };
  const concurrent = await originate("concurrent-recovery", true);
  let entered = 0, release: (() => void) | undefined;
  const both = new Promise<void>(resolve => { release = resolve; });
  const parallel = (label: string) => verifyRetainedToolGeneration(concurrent.selection, () => ({
    async verify(candidate, request, abort) {
      const report = await observe(true).verify(candidate, request, abort);
      entered++;
      if (entered === 2) release?.();
      await both;
      return { ...report, checks: report.checks.map(check => ({ ...check, detail: label })) };
    },
  }), signal);
  const [left, right] = await Promise.all([parallel("first valid report"), parallel("second valid report")]);
  assert.ok(left?.ok && right?.ok);
  assert.equal(left.versionId, right.versionId);
  assert.equal((await concurrent.load()).assets.filter(row => row.kind === "tool_package").length, 1);
  assert.equal(providerCalls, 5, "only the original construction requests were sent to the scripted provider");
});
