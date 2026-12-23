import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { execPath } from "node:process";
import test, { type TestContext } from "node:test";
import { testScratchPath } from "../../../../../testing/scratch.js";
import { createBoardReader } from "../../../../../adapters/learning-store/file-event-store.js";
import { createFilePermissionStore } from "../../../../../adapters/permission-store/file-ledger.js";
import { issueAgentMethodReceipt, openRegistryHarness } from "../../../../../integration/testing/authority-fixtures.js";
import { runOneTurn } from "../../../../../surface/cli/run-one-turn.js";
import { methodBoardRoot } from "../../../../../surface/cli/learning-sink.js";
import type { CliContext } from "../../../../../surface/cli/context.js";
import type { JsonObject } from "../../../../../protocol/envelope.js";
import { contentHashOf } from "../../../../control/hash.js";
import { toolProductionScope, toolProductionVersion } from "../domain/evolution/production-plan.js";
import { candidateToolName } from "../domain/evolution/use.js";
import { productionTestTime, seedToolProduction } from "../testing/production-fixtures.js";
import { activateToolProduction, reviewToolProductionActivation, stopToolProduction } from "./production-activation.js";
import { saveToolProductionPlan, TOOL_PRODUCTION_GENERATOR, TOOL_PRODUCTION_VERIFIER } from "./production-assets.js";
import { admitToolProductionVerification } from "./production-evidence.js";
import * as feedbackLearning from "./feedback-learning.js";
import { enqueueToolLearningPlan, planForJob } from "./pipeline-queue.js";
import { openToolProductionUse } from "./production-use.js";
import { readToolTaskFeedback } from "./tool-task-feedback.js";
import { createCentralToolExecutor } from "../../../../../integration/central-learning/tool-executor.js";
import { createCentralRuntimeSource } from "../../../../../integration/central-learning/runtime-source.js";
import { originalQuestion, deliveryWire } from "../testing/delivery-question.js";
import { projectToolCentralFeedbackChanges } from "./central-feedback-changes.js";

// D2 source-g and the independent held-out result, frozen before the scripted calls.
const input = { items: [" Node_C03 ", "node_c03", " CODE_A005 ", " b7", null, "QA2", ["QA2"], { id: "qa2" }, " north_2 ",
  "NORTH_2", "North-02", "a__", 45, "z12345678901", "z123456789012", " A1_ ", "", " z10_2 ", "Z10_2", "22wind", "東京4",
  "NX4", false, " Dev_8 ", "DEV_8", "q__", " Q__ ", " AX_4\n", "b1*", true, "G_0", " \thost093 ", "HOST093",
  "snake_case_", "snake_case_9", " snake_case_09 "] };
const expected = {
  normalized: ["node_c03", "code_a005", "qa2", "north_2", "a__", "z12345678901", "a1_", "z10_2", "nx4", "dev_8", "q__", "ax_4", "g_0", "host093", "snake_case_", "snake_case_9"],
  rejected: [" b7", null, ["QA2"], { id: "qa2" }, "North-02", 45, "z123456789012", "", "22wind", "東京4", false, "b1*", true, " snake_case_09 "],
};
const wrong = { ...expected, rejected: [...expected.rejected.slice(0, -1), "snake_case_09"] };
const raw = JSON.stringify(expected, null, 2);
const fenced = "```json\n" + raw + "\n```";
const direct = "核对清单。最终只交付工具返回的原始 JSON。";
const sessionId = "delivery-session";

async function fixture(t: TestContext) {
  const home = await mkdtemp(testScratchPath("tool-task-delivery-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const harness = await openRegistryHarness();
  t.after(harness.close);
  const env = { TRYLO_HOME: home }, boardRoot = methodBoardRoot(home, env);
  const fx = await seedToolProduction(t, { root: boardRoot, harness, identity: "manifest" }, { type: "object" });
  const plan = { ...fx.plan, checks: { ...fx.plan.checks, evidence: [...fx.plan.checks.evidence,
    { sampleId: "manifest36", role: "variation" as const, input, expected: { kind: "value" as const, value: expected } }] } };
  const versionId = toolProductionVersion(plan), scope = toolProductionScope(plan);
  const selection = { ...fx.selection, versionId };
  const saved = await saveToolProductionPlan(boardRoot, plan, productionTestTime);
  assert.ok(saved.ok, JSON.stringify(saved));
  const receipt = await issueAgentMethodReceipt(harness, { ...fx.record, packageVersionId: versionId },
    { scope, verifierId: TOOL_PRODUCTION_VERIFIER, generatorId: TOOL_PRODUCTION_GENERATOR });
  const issuedAt = productionTestTime;
  assert.ok((await admitToolProductionVerification({ ...selection, receiptId: receipt.receiptId, issuedAt })).ok);
  const review = await reviewToolProductionActivation(selection);
  assert.ok(review.ok);
  const permission = createFilePermissionStore({ path: path.join(home, "permission.ndjson") });
  const issued = await permission.issue({ action: "activate", candidateId: review.reviewId, packageVersionId: versionId,
    scope, issuedAt, expiry: "2026-10-31T00:01:00.000Z" });
  assert.ok(issued.ok);
  assert.ok((await activateToolProduction({ ...selection, reviewId: review.reviewId, permission, token: { grantId: issued.grant.grantId }, issuedAt })).ok);

  const name = candidateToolName(plan.candidate.identity, contentHashOf(plan));
  const workspaceId = plan.workspaceId;
  const read = async () => {
    const loaded = await createBoardReader(boardRoot).load();
    assert.ok(loaded.ok);
    const history = await readToolTaskFeedback(boardRoot, versionId, workspaceId);
    assert.ok(history.ok);
    const actions = loaded.state.jobs.filter(job => job.domain === "tool").map(job => planForJob(loaded.state, job.jobId)?.trigger.action);
    return { history: history.records, uses: loaded.state.toolUses ?? [], jobs: loaded.state.jobs, actions };
  };
  return { home, env, boardRoot, name, workspaceId, selection, versionId, read, origin: fx.origin.versionId };
}

type Scenario = { readonly answer: string; readonly prompt?: string; readonly schema?: JsonObject; readonly calls?: number;
  readonly unavailable?: true; readonly result?: JsonObject; readonly args?: JsonObject; readonly deny?: true; readonly privateTurn?: true;
  readonly limit?: "length" | "continued"; readonly beforeAnswer?: () => Promise<void> };

async function run(t: TestContext, fx: Awaited<ReturnType<typeof fixture>>, scenario: Scenario) {
  const { name, home, workspaceId, env } = fx;
  let requests = 0, calls = 0, ids = 0;
  const stdout: string[] = [], warnings: string[] = [];
  const ctx: CliContext = { env, homeDir: home, cwd: home, nodeVersion: "24", stdinIsTty: false,
    ...(scenario.privateTurn ? { userSourceAvailable: false as const } : {}),
    readFile: () => undefined, readDir: () => [], isDirectory: () => true, writeFile: () => false,
    readStdin: async () => "", readLine: async () => undefined, readSecret: async () => undefined,
    now: () => Date.parse(productionTestTime), newId: prefix => `${prefix}-${++ids}`,
    stdout: line => stdout.push(line), stderr: line => warnings.push(line),
    toolProduction: { authority: fx.selection.authority, check: async () => assert.fail("no new checker"),
      execute: async () => {
        calls++;
        return scenario.unavailable ? { kind: "unavailable", detail: "environment" } : { kind: "value", value: scenario.result ?? expected };
      } } };
  t.mock.method(globalThis, "fetch", async () => {
    const first = ++requests === 1;
    if (!first) await scenario.beforeAnswer?.();
    const split = requests === 2 && scenario.limit === "continued";
    const delta = first ? { tool_calls: Array.from({ length: scenario.calls ?? 1 }, (_, index) => ({
      index, id: `call-${index}`, type: "function", function: { name, arguments: JSON.stringify({ input: scenario.args ?? input }) },
    })) } : { content: split ? '{"normalized":' : scenario.answer };
    const chunk = { choices: [{ index: 0, delta, finish_reason: first ? "tool_calls" : split || scenario.limit === "length" ? "length" : "stop" }],
      usage: { prompt_tokens: 20, completion_tokens: 4, total_tokens: 24 } };
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { "Content-Type": "text/event-stream" } });
  });
  const result = await runOneTurn(ctx, { close: async () => {}, warnings: [], workspaceId, workspaceRoot: home, checkpointRoot: path.join(home, "undo"),
    sessionId, learning: "tool", ...(scenario.deny ? {} : { toolSelection: [name] }), providerKind: "openai-compatible", providerId: "fixture-local",
    endpoint: "https://fixture.invalid/chat/completions", apiKey: "fixture", model: "fixture", format: "stream-json",
    ...(scenario.limit === "length" ? { maxTokens: 8 } : {}),
    ...(scenario.schema === undefined ? {} : { responseSchema: scenario.schema }) },
  scenario.prompt ?? direct, ctx, "non_interactive", scenario.deny ? { denyTools: [name] } : { allowTools: [name] });
  assert.ok("result" in result, JSON.stringify(result));
  const terminal = result.result;
  assert.equal(terminal.status, scenario.limit === "length" ? "failed" : "completed", JSON.stringify({ terminal, warnings }));
  assert.equal(terminal.lastMessage, scenario.answer);
  assert.equal(stdout.filter(line => line.includes('"type":"run_result"')).length, 1);
  assert.equal(requests, scenario.limit === "continued" ? 3 : 2);
  assert.equal(calls, scenario.deny ? 0 : scenario.calls ?? 1, warnings.join("\n"));
  t.diagnostic(JSON.stringify({ calls, requests, usage: terminal.usage, answerHash: contentHashOf(terminal.lastMessage) }));
  return { terminal, warnings };
}

for (const [label, answer, result, outcome, attribution, recommendation] of [
  ["plain", raw, expected, "solved", "unknown", "retain"],
  ["fenced", fenced, expected, "partial", "usage", "change_usage"],
  ["wrong value", JSON.stringify(wrong), wrong, "unsolved", "implementation", "improve"],
  ["answer changed", JSON.stringify(wrong), expected, "partial", "usage", "change_usage"],
] as const) test(`CLI delivery: ${label} survives a fresh reader without rewriting the use`, async t => {
  const fx = await fixture(t);
  const { terminal } = await run(t, fx, { answer, result });
  const { history, uses, actions } = await fx.read();
  assert.equal(uses.length, 1);
  assert.equal(uses[0]?.quality, "unverified");
  assert.equal(uses[0]?.outputHash, contentHashOf(result));
  assert.equal(history.length, 1, "one independent assessment after final projection");
  const feedback = history[0]!;
  assert.deepEqual([feedback.source, feedback.outcome, feedback.attribution, feedback.recommendation], ["verifier", outcome, attribution, recommendation]);
  assert.deepEqual(actions, recommendation === "retain" ? [] : [attribution === "usage" ? "light_upgrade" : "heavy_upgrade"]);
  assert.equal(feedback.taskId, terminal.turnId);
  assert.equal(feedback.sessionId, terminal.sessionId);
  assert.deepEqual(feedback.useIds, [uses[0]?.useId]);
  assert.ok(!JSON.stringify(feedback).includes("snake_case"));
  if (answer !== fenced) return;

  const reader = new URL("./tool-task-feedback.js", import.meta.url);
  const code = `import { readToolTaskFeedback } from ${JSON.stringify(reader.href)};
    console.log(JSON.stringify(await readToolTaskFeedback(...process.argv.slice(1))));`;
  const restarted = JSON.parse(execFileSync(execPath, ["--input-type=module", "-e", code, fx.boardRoot, fx.versionId, fx.workspaceId], { encoding: "utf8" }));
  assert.deepEqual(restarted.records, history);
  const mounted = await openToolProductionUse({ ...fx.selection, sessionId: "next", now: () => 0, newId: () => "unused",
    warn: message => assert.fail(message), executor: { execute: async () => assert.fail("no replay") } });
  assert.ok(mounted.ok);
  t.after(mounted.mount.close);
  assert.match(mounted.mount.binding.description, /Keep the tool.*raw JSON without Markdown/);
  const other = await readToolTaskFeedback(fx.boardRoot, fx.versionId, "foreign");
  assert.ok(!other.ok && other.code === "tool_feedback_workspace_mismatch");
});

test("multiple real calls share one verdict, one use set and at most one usage inquiry", async t => {
  const fx = await fixture(t);
  await run(t, fx, { answer: fenced, calls: 2 });
  const { uses, history, jobs } = await fx.read();
  assert.equal(uses.length, 2);
  assert.equal(history.length, 1);
  assert.deepEqual(history[0]?.useIds, uses.map(use => use.useId).sort());
  assert.equal(history[0]?.observedMetrics?.toolCalls, 2);
  assert.equal(jobs.filter(job => job.domain === "tool").length, 1);
});

test("plain JSON under a schema alone leaves business content unknown", async t => {
  const fx = await fixture(t);
  await run(t, fx, { answer: raw, prompt: "核对清单。", schema: { type: "object" }, args: { items: [] } });
  const { history } = await fx.read();
  assert.equal(history[0]?.outcome, "unknown");
  assert.match(history[0]!.summary, /content=unknown/);
});

for (const [label, scenario] of [
  ["no independent standard", { prompt: "Explain JSON with an example." }],
  ["a question about JSON", { prompt: "Return only JSON?" }],
  ["an example instruction", { prompt: "Translate this example:\nReturn only JSON." }],
  ["private turn", { privateTurn: true }],
  ["denied call", { deny: true }],
  ["withdrawn before delivery", {}],
] as const) test(`CLI delivery skips ${label}`, async t => {
  const fx = await fixture(t);
  await run(t, fx, { answer: raw, ...scenario, ...(label === "withdrawn before delivery" ? { beforeAnswer: async () => {
    const stopped = await stopToolProduction({ ...fx.selection, action: "withdraw", issuedAt: productionTestTime, commandId: "withdraw" });
    assert.ok(stopped.ok);
  } } : {}) });
  assert.equal((await fx.read()).history.length, 0);
});

test("the archived strict JSON instruction rejects a fence without inventing a content verdict", async t => {
  const fx = await fixture(t);
  await run(t, fx, { answer: fenced, prompt: "核对清单。最终只交付完整 JSON。", args: { items: ["new"] } });
  const { history } = await fx.read();
  assert.equal(history[0]?.outcome, "partial");
  assert.match(history[0]!.summary, /content=unknown/);
  assert.equal(history[0]?.recommendation, "change_usage");
});

test("a shape violation contradicts the task schema, not the algorithm", async t => {
  const fx = await fixture(t);
  await run(t, fx, { answer: "[]", prompt: "Return the report.", schema: { type: "object" } });
  const { history } = await fx.read();
  assert.equal(history[0]?.outcome, "partial");
  assert.equal(history[0]?.attribution, "usage");
  assert.match(history[0]!.summary, /schema=fail/);
});

test("late independent receipt, duplicate order and recovery never duplicate the assessment or job", async t => {
  const fx = await fixture(t);
  const { terminal } = await run(t, fx, { answer: fenced, prompt: "Check the input.", calls: 2 });
  const { uses, history } = await fx.read();
  assert.equal(history.length, 0);
  const input = { workspaceId: fx.workspaceId, sessionId, taskId: terminal.turnId, useIds: uses.map(use => use.useId),
    terminal: "delivered" as const, requirement: "json" as const, answer: terminal.lastMessage };
  const record = (overrides: Partial<typeof input>) => feedbackLearning.recordAndScheduleToolTaskDelivery(fx.boardRoot,
    { ...input, ...overrides }, productionTestTime);

  assert.equal((await record({ workspaceId: "different" })).ok, false);
  assert.equal((await record({ sessionId: "different" })).ok, false);
  assert.equal((await record({ useIds: [...input.useIds, "missing"] })).ok, false);
  assert.equal((await fx.read()).history.length, 0);

  const first = await record({});
  assert.ok(first.ok && !first.duplicate);
  const repeated = await record({ useIds: [...input.useIds].reverse() });
  assert.ok(repeated.ok && repeated.duplicate);
  assert.equal(repeated.feedbackVersionId, first.feedbackVersionId);
  assert.equal((await record({ answer: raw })).ok, false);
  assert.equal((await record({ taskId: "other-turn" })).ok, false);
  assert.equal((await record({ useIds: input.useIds.slice(0, 1) })).ok, false);
  const after = await fx.read();
  const jobs = after.jobs.filter(job => job.domain === "tool");
  assert.equal(jobs.length, 1);
  const recovered = await feedbackLearning.resumeToolFeedbackLearning(fx.boardRoot, jobs[0]!.scope);
  assert.ok(recovered.ok);
  assert.deepEqual(await fx.read(), after);
  assert.deepEqual(after.uses, uses);
  assert.equal(after.history.length, 1);
});

test("output cutoff remains unknown even if a JSON prefix looks like a format error", async t => {
  const fx = await fixture(t);
  await run(t, fx, { answer: '{"normalized":', limit: "length" });
  const { history, jobs } = await fx.read();
  assert.equal(history[0]?.outcome, "unknown");
  assert.match(history[0]!.summary, /delivery=truncated/);
  assert.equal(history[0]?.attribution, "environment");
  assert.equal(jobs.length, 0);
});

test("no final answer is not independent proof of a content or formatting failure", async t => {
  const fx = await fixture(t);
  await run(t, fx, { answer: "" });
  const { history } = await fx.read();
  assert.equal(history[0]?.outcome, "unknown");
  assert.match(history[0]!.summary, /delivery=missing/);
  assert.equal(history[0]?.recommendation, "unknown");
});

test("unavailable feedback leaves the original CLI result, execution and request count intact", async t => {
  const fx = await fixture(t);
  const parked = path.join(fx.home, "parked");
  const { warnings } = await run(t, fx, { answer: raw, beforeAnswer: async () => {
    await rename(fx.boardRoot, parked);
    await writeFile(fx.boardRoot, "fixture unavailable");
  } });
  await rm(fx.boardRoot);
  await rename(parked, fx.boardRoot);
  assert.match(warnings.join(""), /tool_delivery_feedback_unavailable/);
  const { history, uses } = await fx.read();
  assert.equal(history.length, 0);
  assert.equal(uses.length, 1);
});

test("a length continuation exposing only a tail never becomes a usage correction", async t => {
  const fx = await fixture(t);
  await run(t, fx, { answer: '[],"rejected":[]}', limit: "continued" });
  const { history, jobs } = await fx.read();
  assert.equal(history[0]?.outcome, "unknown");
  assert.match(history[0]!.summary, /delivery=truncated/);
  assert.equal(history[0]?.attribution, "environment");
  assert.equal(jobs.length, 0);
});

test("an unavailable executor cannot earn a verifier pass from a matching answer", async t => {
  const fx = await fixture(t);
  await run(t, fx, { answer: raw, unavailable: true });
  const { history, uses } = await fx.read();
  assert.equal(uses[0]?.execution, "unavailable");
  assert.equal(history[0]?.outcome, "unknown");
  assert.equal(history[0]?.attribution, "environment");
  assert.equal(history[0]?.recommendation, "unknown");
});

test("a valid deep JSON value outside oracle limits is not malformed delivery", async t => {
  const fx = await fixture(t);
  await run(t, fx, { answer: "[".repeat(30) + "1" + "]".repeat(30), prompt: "Return only JSON." });
  const { history } = await fx.read();
  assert.equal(history[0]?.outcome, "unknown");
  assert.equal(history[0]?.recommendation, "unknown");
});

test("an unsupported schema is unavailable, even for a value matching the frozen input check", async t => {
  const fx = await fixture(t);
  await run(t, fx, { answer: raw, schema: { type: "object", unevaluatedProperties: false } });
  const { history } = await fx.read();
  assert.equal(history[0]?.outcome, "unknown");
  assert.match(history[0]!.summary, /schema=unavailable/);
});

for (const [name, scenario, action] of [
  ["accepted", { answer: raw }, "retain_without_extra_spend"],
  ["implementation", { answer: JSON.stringify(wrong), result: wrong }, "consider_implementation_review"],
  ["usage", { answer: fenced, calls: 2 }, "review_delivery_before_rebuild"],
  ["unknown", { answer: raw, limit: "length" }, "wait_for_acceptance"],
] as const) test(`natural consult returns ${name} to the original question`, async t => {
  const fx = await fixture(t), consult = await originalQuestion(fx);
  await run(t, fx, scenario);
  const before = await fx.read();
  const row = await consult();
  assert.equal(row?.suggestion, action);
  assert.equal(row.incrementalGain, null);
  assert.equal(row.versionId, fx.versionId);
  assert.equal(row.relation, "linked");
  assert.equal(row.tasks, 1);
  assert.equal(row.last.feedbackId, before.history[0]!.feedbackId);
  assert.equal(row.last.cost, before.history[0]!.observedMetrics?.cost ?? null);
  assert.equal(await consult("purpose:other"), undefined);
  assert.deepEqual(await fx.read(), before);
  t.diagnostic(JSON.stringify(row));
  const stopped = await stopToolProduction({ ...fx.selection, action: "withdraw", issuedAt: productionTestTime, commandId: "withdraw" });
  assert.ok(stopped.ok);
  assert.equal((await consult())?.suggestion, "withhold_inactive_version");
});

test("natural consult follows a late receipt and ordinary source snapshot without another execution", async t => {
  const fx = await fixture(t), consult = await originalQuestion(fx, "target");
  const { terminal } = await run(t, fx, { answer: fenced, prompt: "Check the input.", calls: 2 });
  const { uses } = await fx.read();
  assert.equal(await consult(), undefined);
  const delivery = { workspaceId: fx.workspaceId, sessionId, taskId: terminal.turnId, useIds: uses.map(use => use.useId),
    terminal: "delivered" as const, requirement: "json" as const, answer: terminal.lastMessage, cost: 0.125 };
  const record = () => feedbackLearning.recordAndScheduleToolTaskDelivery(fx.boardRoot, delivery, productionTestTime);
  const first = await record();
  assert.ok(first.ok);
  assert.ok((await record()).ok);
  const scope = "central:manifest";
  const source = createCentralRuntimeSource({ scope, boardRoot: fx.boardRoot, enabled: () => true, ports: [],
    toolWorkspaceId: fx.workspaceId, nativeFeedbackChanges: board => projectToolCentralFeedbackChanges(board, { scope, workspaceId: fx.workspaceId }) });
  const subject = { plane: "central" as const, questionRef: "purpose:manifest" };
  const snapshot = await source.snapshot(scope, new AbortController().signal, { subjects: [subject], sourceRefs: [] });
  const advice = snapshot.materials.find(row => row.kind === "numerical_advice" && row.text.includes("review_delivery_before_rebuild"));
  assert.ok(advice);
  assert.match(deliveryWire(scope, snapshot), /review_delivery_before_rebuild/);
  const row = await consult();
  assert.equal(row.tasks, 1);
  assert.equal(row.relation, "target");
  assert.equal(row.last.cost, 0.125);
  assert.equal(row.last.factRef, first.feedbackVersionId);
  assert.deepEqual((await fx.read()).uses, uses);
});

test("natural consult separates generic claims before a real receipt", async t => {
  const fx = await fixture(t);
  const { terminal } = await run(t, fx, { answer: raw, prompt: "Check the input." });
  const { uses } = await fx.read();
  const claim = { schemaVersion: 1, versionId: fx.versionId, sessionId, taskId: terminal.turnId,
    useIds: uses.map(use => use.useId), situation: "json", source: "verifier", summary: "claim", recommendation: "change_usage",
    evidenceRefs: [`json-requirement:${contentHashOf("fake")}`, `delivery:${contentHashOf(raw)}`],
    feedbackId: `delivery:${contentHashOf("claim")}`, outcome: "partial", attribution: "usage" };
  const forged = await feedbackLearning.recordAndScheduleToolTaskFeedback(fx.boardRoot, claim, productionTestTime);
  assert.ok(!forged.ok);
  assert.equal(forged.code, "invalid_tool_feedback");
  const valid = await feedbackLearning.recordAndScheduleToolTaskDelivery(fx.boardRoot, {
    workspaceId: fx.workspaceId, sessionId, taskId: terminal.turnId, useIds: claim.useIds,
    terminal: "delivered", requirement: "tool_json", answer: raw,
  }, productionTestTime);
  assert.ok(valid.ok);
  assert.equal((await fx.read()).history[0]?.outcome, "solved");
});

test("natural consult changes the next ordinary opportunity", async t => {
  const fx = await fixture(t);
  await run(t, fx, { answer: raw });

  const scope = "central:manifest", signal = new AbortController().signal;
  const plan = { type: "tool_learning_plan" as const, schemaVersion: 1 as const, scope: fx.workspaceId,
    capability: "manifest", createdAt: productionTestTime, targetVersionId: fx.versionId,
    trigger: { action: "user_requested" as const, runId: "review", proposalKey: "review:manifest", evidenceRefs: ["user:review"] } };
  assert.ok((await enqueueToolLearningPlan(fx.boardRoot, plan)).ok);
  const native = createCentralToolExecutor({ boardRoot: fx.boardRoot, centralScope: scope, scope: fx.workspaceId,
    now: () => Date.parse(productionTestTime), authorized: () => true, mode: "after_turn", modelRef: "test:local",
    run: async () => assert.fail("a comparison cannot dispatch") });
  const options = { scope, boardRoot: fx.boardRoot, enabled: () => true, ports: [native], toolWorkspaceId: fx.workspaceId };
  const source = createCentralRuntimeSource(options);
  const next = async () => deliveryWire(scope, await source.snapshot(scope, signal));
  assert.match(await next(), /observed:retain/);
  assert.ok((await stopToolProduction({ ...fx.selection, action: "withdraw", issuedAt: productionTestTime, commandId: "stop" })).ok);
  assert.match(await next(), /observed:inactive/);
});
