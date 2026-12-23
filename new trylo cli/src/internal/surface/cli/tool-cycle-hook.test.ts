import { testScratchPath } from "../../testing/scratch.js";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { createToolGapRuntimeFor, toolGapHostFor } from "./tool-learning-config.js";
import { createBoardReader, withBoardWriter } from "../../adapters/learning-store/file-event-store.js";
import { readRuntimeIntent, runtimeScopePaths, tryAcquireRuntimeOwner } from "../../adapters/central-learning-runtime/files.js";
import { enqueueToolLearningPlan } from "../../learning/agent/subsystems/tool/runtime/pipeline-queue.js";
import { afterTurnToolCycle, runToolCycle } from "./tool-cycle-wiring.js";
import { createProcessContext } from "../../../cmd/trylo/main.js";

test("off and non-tool switches construct no tool host or post-turn worker", () => {
  let calls = 0;
  const facts = { homeDir: "unused", env: {}, now: () => 0, stderr: () => {}, afterEnqueue: async () => { calls++; } };
  for (const mode of [undefined, "user", "method"] as const) assert.deepEqual(toolGapHostFor(mode, facts), {});
  assert.equal(calls, 0);
});

test("an explicit task report hands work to the background boundary before turn close without changing the running catalog", { timeout: 3000 }, async t => {
  const base = testScratchPath("tool-cycle-hook-tests");
  await mkdir(base, { recursive: true });
  const root = await mkdtemp(path.join(base, "boundary-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  let calls = 0;
  let onDispatched: (ids: readonly string[]) => void = () => {};
  const dispatched = new Promise<readonly string[]>(resolve => { onDispatched = resolve; });
  const runtime = createToolGapRuntimeFor({ homeDir: root, env: { TRYLO_HOME: root }, workspaceId: "boundary-workspace", sessionId: "session",
    now: () => 0, warn: () => {}, afterEnqueue: async ids => {
      calls++;
      onDispatched(ids);
    } });

  await runtime.port.observe({ turnId: "task", beat: 1, failures: [], toolNames: ["read_file"],
    executions: [{ tool: "read_file", toolCallId: "read", execution: "returned" }] });
  const tools = runtime.toolsForTask!("task"), before = tools.snapshot();
  const result = await tools.execute({ toolCallId: "report", name: "tool_learning_report", arguments: { operation: "opportunity", report: {
    kind: "opportunity", need: "Read related sections together", reason: "Successful repeated navigation needed a batch operation",
    tool: "read_file", toolCallIds: ["read"], existingCapability: "insufficient",
  } } }, new AbortController().signal);

  assert.equal(result.outcome, "result");
  const ids = await dispatched;
  assert.equal(ids.length, 1);
  assert.deepEqual(tools.snapshot(), before, "background work never replaces a live task's frozen tools");
  await runtime.close();
  assert.equal(calls, 1);
});

test("post-turn hook queues only corroborated admitted gaps, flushes once, and isolates worker failure", async t => {
  const base = testScratchPath("tool-cycle-hook-tests");
  await mkdir(base, { recursive: true });
  const root = await mkdtemp(path.join(base, "case-"));
  assert.equal(path.dirname(root), base);
  t.after(() => rm(root, { recursive: true, force: true }));
  let calls = 0;
  const warnings: string[] = [];
  const runtime = createToolGapRuntimeFor({ homeDir: root, env: { TRYLO_HOME: root }, workspaceId: "test-workspace", now: () => 0,
    warn: text => warnings.push(text), afterEnqueue: async ids => {
      calls++;
      assert.equal(ids.length, 1);
      throw new Error("test worker failed");
    } });

  await runtime.port.observe({ turnId: "uncorroborated", beat: 1, toolNames: [], failures: [], selfReport: JSON.stringify({ need: "新工具:double" }) });
  assert.equal(runtime.proposals().length, 0);
  await runtime.port.observe({ turnId: "corroborated", beat: 1, toolNames: ["run_shell"], failures: Array.from({ length: 3 }, () => ({ tool: "run_shell", code: "tool_error", fingerprint: "fp" })),
    selfReport: JSON.stringify({ need: "改进:double", tool: "run_shell" }) });
  const board = path.join(root, "learning", "board"), before = await createBoardReader(board).load();
  assert.ok(before.ok);
  assert.equal(before.state.jobs.length, 0);
  await runtime.close();
  await runtime.close();
  const after = await createBoardReader(board).load();
  assert.ok(after.ok);
  assert.equal(after.state.jobs.length, 1);
  assert.equal(calls, 1);
  assert.ok(warnings.some(text => text.includes("post-turn work unavailable")));
});

test("post-turn backlog failure also cannot replace a turn with no new gaps", async () => {
  const warnings: string[] = [];
  const runtime = createToolGapRuntimeFor({ homeDir: "unused", env: {}, workspaceId: "test", now: () => 0, warn: text => warnings.push(text),
    afterEnqueue: async () => { throw new Error("test worker failure"); } });
  await runtime.close();
  assert.ok(warnings.some(text => text.includes("post-turn work unavailable")));
});

test("worker dispatch binds the resolved profile and cannot invent execution authorization", async t => {
  const base = testScratchPath("tool-cycle-hook-tests");
  await mkdir(base, { recursive: true });
  const root = await mkdtemp(path.join(base, "case-"));
  assert.equal(path.dirname(root), base);
  t.after(() => rm(root, { recursive: true, force: true }));
  const scope = "dispatch-test", profile = path.join(root, ".trylo");
  const queued = await enqueueToolLearningPlan(path.join(profile, "learning/board"), { type: "tool_learning_plan", schemaVersion: 1,
    scope, capability: "double", createdAt: new Date(0).toISOString(), trigger: { runId: "test", proposalKey: "test-gap", action: "replace_or_add", evidenceRefs: [] } });
  assert.ok(queued.ok);
  let called = 0;

  await afterTurnToolCycle({ homeDir: root, env: { TEST_PARENT_ENV: "retained" }, cwd: root, stderr: () => {} }, {
    workspaceId: scope, run: { message: [], readStdin: false }, dispatch: async input => {
      called++;
      assert.equal(path.resolve(input.env.TRYLO_HOME ?? ""), profile);
      assert.equal(input.env.TEST_PARENT_ENV, "retained");
      assert.equal(input.args.includes("--after-turn"), true);
      assert.equal(input.args.includes(queued.jobId), true);
      assert.equal(input.args.includes("--allow-tools"), false);
      return { ok: true, pid: 1 };
    },
  })([]);
  assert.equal(called, 1);
});

async function queuedToolFixture(t: TestContext, centralOwner?: "same" | "other") {
  const base = testScratchPath("tool-cycle-hook-tests");
  await mkdir(base, { recursive: true });
  const root = await mkdtemp(path.join(base, "routing-"));
  const profile = path.join(root, "profile"), workspace = path.join(root, "workspace");
  await mkdir(workspace);
  t.after(() => rm(root, { recursive: true, force: true }));
  const boardRoot = path.join(profile, "learning", "board"), scope = "workspace-id", at = new Date(0).toISOString();
  const openRoot = async (workspaceRoot: string) => {
    const budget = await withBoardWriter(boardRoot, async board => {
      const loaded = await board.load();
      assert.ok(loaded.ok);
      return board.apply({ type: "coordinate_learning", commandId: "test:root", issuedAt: at,
        action: { kind: "open_budget", expectedSequence: loaded.state.sequence, budget: { schemaVersion: 1,
          budgetId: "test:original-root", scope: workspaceRoot, unit: "total_model_tokens",
          limits: { tokens: 10000, calls: 2, steps: 2 }, authorizationRef: "test:original" } } });
    });
    assert.ok(budget.ok);
  };
  if (centralOwner !== undefined) await openRoot(centralOwner === "same" ? workspace : path.join(root, "other-workspace"));
  const job = await enqueueToolLearningPlan(boardRoot, { type: "tool_learning_plan", schemaVersion: 1, scope, capability: "batch conversion",
    createdAt: at, trigger: { runId: "test:run", proposalKey: "input-batch", action: "user_requested", evidenceRefs: [] } });
  assert.ok(job.ok);
  const warnings: string[] = [], ctx = { homeDir: profile, env: { TRYLO_HOME: profile }, cwd: workspace,
    stderr: (text: string) => warnings.push(text) };
  return { ctx, boardRoot, scope, jobId: job.jobId, warnings, paths: runtimeScopePaths(profile, workspace), openRoot,
    read: async () => {
      const loaded = await createBoardReader(boardRoot).load();
      assert.ok(loaded.ok);
      return loaded.state;
    } };
}

test("a same-scope central root without a runtime intent leaves the exact Tool job queued", async t => {
  const fixture = await queuedToolFixture(t, "same"), before = await fixture.read();
  let launches = 0;
  await afterTurnToolCycle(fixture.ctx, { workspaceId: fixture.scope, run: { message: [], readStdin: false },
    dispatch: async () => { launches++; return { ok: true, pid: 1 }; } })([fixture.jobId]);
  assert.equal(launches, 0);
  assert.ok(fixture.warnings.some(text => text.includes("tool_central_dispatch_required") && text.includes("queued")));
  assert.deepEqual(await fixture.read(), before);
  assert.deepEqual(readRuntimeIntent(fixture.paths), { ok: true, value: undefined });
});

test("a different central workspace does not take over independent Tool dispatch", async t => {
  const fixture = await queuedToolFixture(t, "other"), launched: string[] = [];
  await afterTurnToolCycle(fixture.ctx, { workspaceId: fixture.scope, run: { message: [], readStdin: false },
    dispatch: async ({ args }) => { launched.push(args[args.indexOf("--job-id") + 1]!); return { ok: true, pid: 1 }; } })([fixture.jobId]);
  assert.deepEqual(launched, [fixture.jobId]);
});

test("an offline original intent receives a durable Tool wake without a second launcher", async t => {
  const fixture = await queuedToolFixture(t, "same"), before = await fixture.read();
  const acquired = tryAcquireRuntimeOwner(fixture.paths);
  assert.ok(acquired.ok);
  try {
    const { homeRoot, workspaceRoot } = fixture.paths;
    assert.ok(acquired.value.writeIntent({ schemaVersion: 1, homeRoot, workspaceRoot, enabled: true,
      configuration: {}, wakeSequence: 0, consumedSequence: 0, wakeReason: "initial", sourceRefs: [] }).ok);
  } finally { acquired.value.close(); }

  const options = { workspaceId: fixture.scope, run: { message: [], readStdin: false },
    dispatch: async () => { assert.fail("a central job must never launch a legacy worker"); } };
  await afterTurnToolCycle(fixture.ctx, { ...options, centralRuntimePolicy: "pause" })([fixture.jobId]);
  const paused = readRuntimeIntent(fixture.paths);
  assert.ok(paused.ok && paused.value !== undefined);
  assert.equal(paused.value.wakeSequence, 0);

  await afterTurnToolCycle(fixture.ctx, options)([fixture.jobId]);

  const retained = readRuntimeIntent(fixture.paths);
  assert.ok(retained.ok && retained.value !== undefined);
  assert.equal(retained.value.wakeReason, "tool_native_plan_queued");
  assert.deepEqual(retained.value.sourceRefs, [fixture.jobId, `plan:${fixture.jobId}`]);
  assert.deepEqual(await fixture.read(), before);
});

test("a legacy launch selected before the central root opened cannot consume an attempt", async t => {
  const fixture = await queuedToolFixture(t), owned = createProcessContext();
  try {
    const run = { provider: "fixture", message: [], readStdin: false };
    let workerReached = false;
    await afterTurnToolCycle(fixture.ctx, { workspaceId: fixture.scope, run, dispatch: async () => {
      await fixture.openRoot(fixture.ctx.cwd);
      const before = await fixture.read();
      const result = await runToolCycle({ ...owned, ...fixture.ctx, now: () => 1 }, { boardRoot: fixture.boardRoot,
        scope: fixture.scope, mode: "after_turn", signal: new AbortController().signal, jobIds: [fixture.jobId], run });
      assert.ok(result.ok);
      assert.deepEqual(result.results, [{ jobId: fixture.jobId, code: "tool_central_dispatch_required" }]);
      assert.deepEqual(await fixture.read(), before);
      workerReached = true;
      return { ok: true, pid: 1 };
    } })([fixture.jobId]);
    assert.equal(workerReached, true);
  } finally { owned.close(); }
});
