import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import path from "node:path";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { readdirSync, statSync } from "node:fs";
import { createBoardReader } from "../../adapters/learning-store/file-event-store.js";
import { createNdjsonSessionStore } from "../../adapters/session-store/ndjson.js";
import { readRuntimeIntent, runtimeScopePaths, tryAcquireRuntimeOwner } from "../../adapters/central-learning-runtime/files.js";
import { ensureCentralLearningBudget } from "../../integration/central-learning/budget.js";
import { contentStageRecords } from "../../integration/learning-content/staged-records.js";
import { contentHashOf } from "../../learning/control/hash.js";
import type { CentralLearningBudgetRootRef } from "../../learning/control/central-budget-contract.js";
import { testScratchPath } from "../../testing/scratch.js";
import { methodBoardRoot } from "./learning-sink.js";
import { sessionPath, SESSION_FILE_SUFFIX, sessionsDir } from "./session-paths.js";
import { workspaceIdentity } from "./wiring-catalog.js";
import { handleCentralSkill } from "./commands-central-skill.js";
import type { CliContext } from "./context.js";
import { EXIT_CODES } from "../../protocol/cli-stream.js";
import { TOOL_GAP_FENCE } from "../../loop/tool-gap-port.js";

const at = "2026-12-03T07:00:00.000Z";
const allowance = { schemaVersion: 2 as const, unit: "total_model_tokens" as const,
  maxTokens: 300_000, maxCalls: 1, maxSteps: 1, maxPromptChars: 200_000 };
const endpoint = "https://unit.invalid/chat/completions";

function withLocalProvider(ctx: CliContext): CliContext {
  return { ...ctx, env: { ...ctx.env, TRYLO_OPENAI_API_KEY: "synthetic-test-key" }, readFile: file =>
    path.basename(file) === "config.json" ? JSON.stringify({ provider: "openai-compatible", endpoint, model: "local-test-model" }) : undefined };
}

function localResponse(finish: "stop" | "tool_calls", args: Record<string, unknown> = { operation: "inspect" }, name = "central_learning") {
  const delta = finish === "stop" ? { content: "Done." } : { tool_calls: [
    { index: 0, id: `fixture-${contentHashOf([name, args]).slice(0, 16)}`, type: "function", function: { name, arguments: JSON.stringify(args) } },
  ] };
  return new Response(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: finish }],
    usage: { prompt_tokens: 18000, completion_tokens: 50, total_tokens: 18050 } })}\n\ndata: [DONE]\n\n`,
  { status: 200, headers: { "content-type": "text/event-stream" } });
}

async function completedSource(t: TestContext) {
  const base = testScratchPath("central-explicit-skill");
  await mkdir(base, { recursive: true });
  const homeDir = await mkdtemp(path.join(base, "case-"));
  t.after(() => rm(homeDir, { recursive: true, force: true, maxRetries: 5 }));
  const workspaceRoot = path.join(homeDir, "workspace"), env = { TRYLO_HOME: homeDir };
  const sessionId = "source-session", turnId = "completed-text-task";
  await mkdir(workspaceRoot);
  await mkdir(sessionsDir(homeDir, env));
  const session = createNdjsonSessionStore({ path: sessionPath(homeDir, env, sessionId) });
  const original = "Explain the repeated decision procedure for comparing these cases.";
  assert.ok((await session.start({ sessionId, createdAt: at,
    fingerprint: { schemaVersion: "1", providerId: "fixture", model: "fixture", toolCatalogHash: "tools",
      workspaceId: workspaceIdentity(workspaceRoot) } })).ok);

  try {
    assert.ok((await session.append({ type: "transcript_item", sessionId, turnId, at,
      payload: { kind: "user", sequence: 0, text: original } })).ok);
    assert.ok((await session.append({ type: "transcript_item", sessionId, turnId, at,
      payload: { kind: "assistant_text", sequence: 1, blockId: "answer", text: "First identify comparable conditions." } })).ok);
    assert.ok((await session.append({ type: "terminal", sessionId, turnId, at,
      payload: { reason: "completed", finishReason: "stop" } })).ok);
  } finally {
    await session.release();
  }

  const output: string[] = [], diagnostics: string[] = [];
  const unused = (): never => { throw new Error("unexpected fixture callback"); };
  let nextId = 0;
  const ctx: CliContext = { cwd: workspaceRoot, homeDir, env, nodeVersion: "v24", stdinIsTty: false,
    readFile: () => undefined, isDirectory: value => value === workspaceRoot,
    readDir: dir => dir === sessionsDir(homeDir, env) ? [{ name: sessionId + SESSION_FILE_SUFFIX, bytes: 0, modifiedAtMs: Date.parse(at) }] : [],
    writeFile: unused, readStdin: unused, readLine: unused, readSecret: unused,
    stdout: value => output.push(value), stderr: value => diagnostics.push(value), now: () => Date.parse(at),
    newId: prefix => `${prefix}-fixture-${++nextId}` };
  return { ctx, output, diagnostics, original, boardRoot: methodBoardRoot(homeDir, env),
    input: { workspaceRoot, sessionId, turnId, learnRequest: "Learn this reusable method.", allowance } };
}

function recordRuntime(f: Awaited<ReturnType<typeof completedSource>>, policy: "stopped" | "paused", rootRef?: CentralLearningBudgetRootRef) {
  const paths = runtimeScopePaths(f.ctx.homeDir, f.input.workspaceRoot), owner = tryAcquireRuntimeOwner(paths);
  assert.ok(owner.ok);
  try {
    assert.ok(owner.value.writeIntent({ schemaVersion: 1, homeRoot: paths.homeRoot, workspaceRoot: paths.workspaceRoot,
      enabled: policy === "paused", recoveryPolicy: policy === "paused" ? "paused" : "eligible",
      wakeSequence: 1, consumedSequence: 1, wakeReason: "fixture", sourceRefs: [],
      configuration: { schemaVersion: 1, providerId: "openai-compatible", model: "local-test-model", endpointHash: contentHashOf(endpoint),
        workspaceId: workspaceIdentity(f.input.workspaceRoot), userLearning: false, allowance,
        ...(rootRef === undefined ? {} : { rootRef }) } }).ok);
  } finally { owner.value.close(); }
  return paths;
}

test("an explicit skill request validates original user text before opening source or model hosts", async () => {
  for (const learnRequest of [null, {}, 7, "", "   ", "x".repeat(65537), "\ud800"]) {
    const output: string[] = [];
    const unavailable = (): never => { throw new Error("invalid_request_must_not_open_a_host"); };
    const ctx: CliContext = { cwd: "D:/workspace", homeDir: "D:/profile", env: {}, nodeVersion: "v24", stdinIsTty: false,
      readFile: unavailable, isDirectory: unavailable, readDir: unavailable, writeFile: unavailable,
      readStdin: unavailable, readLine: unavailable, readSecret: unavailable,
      stdout: value => output.push(value), stderr: unavailable, now: unavailable, newId: unavailable };

    assert.equal(await handleCentralSkill(ctx, { workspaceRoot: "D:/workspace", sessionId: "actual-session", learnRequest,
      allowance: { schemaVersion: 2, unit: "total_model_tokens", maxTokens: 4000, maxCalls: 1, maxSteps: 1, maxPromptChars: 4000 } }), EXIT_CODES.USAGE);
    assert.equal(output.length, 1);
    assert.equal(JSON.parse(output[0]!).reason, "central_skill_input_invalid");
  }
});

test("an explicit text-only journal reaches the original skill issue before model setup", async t => {
  const f = await completedSource(t), prepare = "fixture_stops_before_model_setup";
  const ctx = { ...f.ctx, newId: (prefix: string) => { if (prefix === "central-learning-session") throw new Error(prepare); return f.ctx.newId(prefix); } };

  assert.equal(await handleCentralSkill(ctx, f.input), EXIT_CODES.EXECUTION_FAILURE);
  assert.equal(JSON.parse(f.output.at(-1)!).reason, prepare);
  const loaded = await createBoardReader(f.boardRoot).load();

  assert.ok(loaded.ok);
  assert.equal(loaded.state.learningIssues?.length, 1);
  const issue = loaded.state.learningIssues![0]!;
  assert.equal(issue.decision.kind, "unreviewed");
  assert.equal(issue.grantId, undefined);
  const source = issue.reports[0]?.source;
  assert.ok(source !== undefined && "subsystem" in source);
  assert.equal(source.subsystem, "skill");
  assert.equal(source.taskId, f.input.turnId);
  assert.doesNotMatch(JSON.stringify(issue.reports), /Explain the repeated decision/);
});

test("a stopped workspace rejects an explicit skill action before reading its source or opening a model request", async t => {
  const f = await completedSource(t);
  const paths = recordRuntime(f, "stopped");

  let sourceReads = 0, posts = 0;
  const ctx = { ...withLocalProvider(f.ctx), readDir: (dir: string) => { sourceReads += 1; return f.ctx.readDir(dir); } };
  t.mock.method(globalThis, "fetch", async () => { posts += 1; return localResponse("stop"); });
  const exit = await handleCentralSkill(ctx, f.input);

  assert.equal(exit, EXIT_CODES.CONFIG);
  assert.equal(posts, 0);
  assert.equal(sourceReads, 0);
  assert.equal(JSON.parse(f.output.at(-1)!).reason, "runtime_disabled");
  const loaded = await createBoardReader(f.boardRoot).load();
  assert.ok(loaded.ok);
  assert.deepEqual(loaded.state.learningIssues ?? [], []);
  assert.deepEqual(loaded.state.centralLearningBudgets ?? [], []);
  const stopped = readRuntimeIntent(paths);
  assert.equal(stopped.ok && stopped.value?.enabled, false);
});

for (const workspace of ["new", "original", "paused"] as const) {
  test(`explicit skill coordination settles its provider request in the ${workspace} workspace root`, async t => {
    const f = await completedSource(t);
    const priorRoot = workspace !== "new";
    let paused: ReturnType<typeof recordRuntime> | undefined;
    if (priorRoot) {
      const root = await ensureCentralLearningBudget({ boardRoot: f.boardRoot, scope: f.input.workspaceRoot,
        allowance: { ...allowance, maxTokens: 400_000, maxCalls: 2, maxSteps: 2 }, authorizationRef: "existing-desktop-budget",
        enabled: () => true, now: () => at });
      assert.ok(root.ok, JSON.stringify(root));
      if (workspace === "paused") paused = recordRuntime(f, "paused", root.rootRef);
    }

    const posted: unknown[] = [], occupiedDuringRequest: number[] = [];
    const ctx = withLocalProvider(f.ctx);
    t.mock.method(globalThis, "fetch", async (resource: Parameters<typeof fetch>[0], init: Parameters<typeof fetch>[1]) => {
      assert.equal(String(resource), endpoint);
      posted.push(JSON.parse(String(init?.body)));
      const during = await createBoardReader(f.boardRoot).load();
      assert.ok(during.ok);
      occupiedDuringRequest.push(during.state.centralLearningBudgets?.[0]?.accounting?.filter(row => row.state === "reserved").length ?? 0);
      return localResponse("stop");
    });

    await handleCentralSkill(ctx, f.input);

    assert.equal(posted.length, 1, JSON.stringify(f.output));
    assert.deepEqual(occupiedDuringRequest, [1], "the real model POST must follow a committed reservation");
    const loaded = await createBoardReader(f.boardRoot).load();
    assert.ok(loaded.ok);
    const roots = loaded.state.centralLearningBudgets;
    assert.equal(roots?.length, 1);
    assert.equal(roots?.[0]?.limits.tokens, priorRoot ? 400_000 : 300_000);
    assert.equal(roots?.[0]?.accounting?.length, 1);
    assert.deepEqual(roots[0]?.accounting?.[0]?.usage, { kind: "reported", totalTokens: 18050,
      inputTokens: 18000, outputTokens: 50, model: "local-test-model" });
    assert.equal(loaded.state.centralLearningGrants?.length ?? 0, 0, "coordination accounting alone cannot create a native grant");
    if (paused !== undefined) {
      const saved = readRuntimeIntent(paused);
      assert.ok(saved.ok);
      assert.ok(saved.value);
      assert.equal(saved.value.recoveryPolicy, "paused");
      assert.equal(saved.value.wakeSequence, 1, "a one-source action does not resume the background owner");
    }
  });
}

test("the explicit coordination call limit applies to its next model request after a tool result", async t => {
  const f = await completedSource(t);
  let posts = 0;
  t.mock.method(globalThis, "fetch", async () => ++posts === 1 ? localResponse("tool_calls") : localResponse("stop"));

  const exit = await handleCentralSkill(withLocalProvider(f.ctx), f.input);
  assert.equal(posts, 1);
  assert.equal(exit, EXIT_CODES.EXECUTION_FAILURE);
  assert.equal(JSON.parse(f.output.at(-1)!).reason, "learning_budget_exhausted");
  const after = await createBoardReader(f.boardRoot).load();
  assert.ok(after.ok);
  const rows = after.state.centralLearningBudgets?.[0]?.accounting;
  assert.equal(rows?.length, 1);
  assert.equal(rows?.[0]?.usage?.kind, "reported", "tool-call transport has a complete bill before any follow-up");
});

test("explicit skill coordination reads the saved task through the staged source tool without live workspace tools", async t => {
  const f = await completedSource(t), catalogs: string[][] = [], toolGapPrompts: number[] = [];
  const directory = sessionsDir(f.ctx.homeDir, f.ctx.env);
  const ctx = withLocalProvider({ ...f.ctx, readDir(dir) {
    return dir !== directory ? [] : readdirSync(dir).map(name => {
      const stat = statSync(path.join(dir, name));
      return { name, bytes: stat.size, modifiedAtMs: stat.mtimeMs };
    });
  } });
  let stageRef: string | undefined, fragments = "", materialRead = false;
  let issueId: string | undefined, applyHash: string | undefined, resume = false, resumedPosts = 0;
  let residual: { stageRef: string; inputHash: string } | undefined, resumed = false;
  let archiveRef: string | undefined, catalogRef: string | undefined;
  let stagedRequirements: string[] = [];
  t.mock.method(globalThis, "fetch", async (_resource: Parameters<typeof fetch>[0], init: Parameters<typeof fetch>[1]) => {
    const request: { tools: { function: { name: string } }[]; messages: { role: string; content?: string }[] } = JSON.parse(String(init?.body));
    catalogs.push(request.tools.map(tool => tool.function.name));
    if (request.messages.some(message => message.role === "system" && message.content?.includes(TOOL_GAP_FENCE))) toolGapPrompts.push(catalogs.length);
    if (catalogs.length === 1) {
      const board = await createBoardReader(f.boardRoot).load();
      assert.ok(board.ok);
      const [issue] = board.state.learningIssues ?? [];
      assert.ok(issue);
      issueId = issue.issueId;
      return localResponse("tool_calls", { operation: "begin_content", issueId: issue.issueId });
    }

    if (resume && ++resumedPosts === 1) return localResponse("tool_calls", { operation: "begin_content", issueId });

    const reply = JSON.parse([...request.messages].reverse().find(message => message.role === "tool")?.content ?? "null");
    if (resume) {
      assert.ok(residual && archiveRef && catalogRef);
      const read = { operation: "read_material", domain: "skill", stageRef: residual.stageRef };
      if (resumedPosts === 2) {
        resumed = reply.status === "residual_review" && reply.stageRef === residual.stageRef && reply.request.inputHash === residual.inputHash;
        assert.ok(resumed, "a new coordinator receives the exact accepted stage and input hash");
        return localResponse("tool_calls", { ...read, evidenceRef: archiveRef });
      }
      if (resumedPosts === 3) {
        assert.equal(reply.materialStatus, "already_in_stage");
        assert.equal(reply.stageRef, residual.stageRef);
        assert.match(reply.source.text, /Explain the repeated decision procedure/);
        assert.equal(reply.next, undefined);
        return localResponse("tool_calls", { ...read, evidenceRef: catalogRef });
      }
      if (resumedPosts === 4) {
        assert.equal(reply.materialStatus, "source_catalog");
        assert.equal(reply.stageRef, residual.stageRef);
        assert.equal(reply.next, undefined);
        return localResponse("tool_calls", { ...residual, operation: "residual_review", domain: "skill",
          reviewJson: JSON.stringify({ schemaVersion: 1, assessments: [], comparisons: [], selectedRelationId: null,
            recommendation: { kind: "end", reason: "This review found no remaining relation.", citations: [] } }) });
      }
      assert.equal(reply.content?.status, "published", JSON.stringify(reply));
      return localResponse("stop");
    }
    if (catalogs.length === 2) {
      assert.equal(reply.reason, "learning_issue_not_focused");
      assert.equal(reply.currentDecision, "unreviewed");
      assert.deepEqual(reply.focus, { tool: "collaboration_decide", issueId, expectedRevision: 1,
        decision: "focused_learning", required: ["inspectionId", "reason", "sourceRefs"] });
      const board = await createBoardReader(f.boardRoot).load();
      assert.ok(board.ok);
      assert.deepEqual(contentStageRecords(board.state.rewardV2Facts ?? [], f.input.workspaceRoot, board.state.sequence), []);
      return localResponse("tool_calls", { issueId }, "collaboration_inspect");
    }
    if (catalogs.length === 3) {
      assert.equal(reply.ok, true);
      const [issue] = reply.state.issues;
      return localResponse("tool_calls", { inspectionId: reply.inspectionId, issueId: issue.issueId, expectedRevision: issue.revision,
        decision: "focused_learning", reason: "Review the original decision procedure.", sourceRefs: [] }, "collaboration_decide");
    }

    if (stageRef !== undefined) {
      if (materialRead) {
        assert.equal(reply.status, "residual_review");
        residual = { stageRef: reply.stageRef, inputHash: reply.request.inputHash };
        return localResponse("stop");
      }
      assert.equal(reply.ok, true);
      assert.match(reply.record.text, /Explain the repeated decision procedure/);
      materialRead = true;
      return localResponse("tool_calls", { operation: "apply_known", domain: "skill", stageRef, inputHash: applyHash,
        applicationJson: JSON.stringify({ schemaVersion: 1, knowledge: [], applications: [], relations: [], preparations: [] }) });
    }

    const page = reply.status === "paged_response" ? reply.firstPage : reply.status === "response_page" ? reply : undefined;
    if (page !== undefined) {
      fragments += page.text;
      if (page.nextStart !== null) return localResponse("tool_calls", { operation: "read_response", responseRef: page.responseRef, start: page.nextStart });
    }
    const focused = page === undefined ? reply : JSON.parse(fragments);
    const stage = focused.central;
    assert.equal(stage?.status, "apply_known", JSON.stringify(focused));
    assert.equal(stage.domain, "skill");
    stageRef = stage.stageRef;
    applyHash = stage.request.inputHash;
    const body: { packet: { records: { ref: string; origin: string; text: string }[];
      retrieval: { requestedRefs: string[] } } } = JSON.parse(stage.request.materialJson);
    archiveRef = body.packet.retrieval.requestedRefs.find(ref => ref.startsWith("skill-task:"));
    catalogRef = body.packet.retrieval.requestedRefs.find(ref => ref.startsWith("session-issue-source-catalog:"));
    const source = body.packet.records.find(record => record.text === f.original);
    assert.ok(source);
    stagedRequirements = body.packet.records.filter(record => record.origin === "user_statement" && record.text.includes(f.input.learnRequest))
      .map(record => record.text);
    return localResponse("tool_calls", { operation: "read_material", domain: "skill", stageRef, evidenceRef: source.ref });
  });

  const exit = await handleCentralSkill(ctx, { ...f.input, allowance: { ...allowance, maxCalls: 12, maxSteps: 12 } });
  assert.equal(exit, EXIT_CODES.OK, JSON.stringify(f.output));
  assert.ok(materialRead);
  assert.ok(residual);
  resume = true;
  const secondExit = await handleCentralSkill(ctx, { ...f.input, allowance: { ...allowance, maxCalls: 5, maxSteps: 5 } });
  assert.equal(secondExit, EXIT_CODES.OK, JSON.stringify(f.output));
  assert.equal(resumedPosts, 5);
  assert.equal(resumed, true, "a new coordinator on the original root receives the exact accepted residual stage and input hash");
  assert.deepEqual(stagedRequirements, [f.input.learnRequest], "the real learning request must not carry generated tool instructions into source evidence");
  for (const names of catalogs) assert.deepEqual([...names].sort(), ["central_learning", "collaboration_decide", "collaboration_inspect"]);
  assert.deepEqual(toolGapPrompts, [], "the explicit action must not solicit an unrelated ordinary Tool report");
  const final = await createBoardReader(f.boardRoot).load();
  assert.ok(final.ok);
  assert.deepEqual(final.state.jobs.filter(job => job.domain === "tool"), []);
  assert.equal(final.state.centralLearningBudgets?.length, 1);
  assert.equal(final.state.centralLearningBudgets[0]?.accounting?.filter(row => row.state === "settled" && row.usage.kind === "reported").length,
    catalogs.length);
});

test("explicit coordination tells the model which payload residual review requires", async t => {
  const f = await completedSource(t);
  const replies: string[] = [];
  let posts = 0;
  t.mock.method(globalThis, "fetch", async (_resource: Parameters<typeof fetch>[0], init: Parameters<typeof fetch>[1]) => {
    if (++posts === 1) return localResponse("tool_calls", { operation: "residual_review", domain: "skill",
      stageRef: "fixture-stage", inputHash: "fixture-input", applicationJson: "{}" });

    const wire: { messages: { role: string; content?: string }[] } = JSON.parse(String(init?.body));
    for (const message of wire.messages) if (message.role === "tool" && message.content !== undefined) replies.push(message.content);
    return localResponse("stop");
  });

  await handleCentralSkill(withLocalProvider(f.ctx), { ...f.input, allowance: { ...allowance, maxCalls: 2, maxSteps: 2 } });

  assert.equal(posts, 2);
  assert.deepEqual(replies.map(reply => JSON.parse(reply)), [{ status: "rejected", reason: "central_learning_arguments_invalid",
    requiredArgument: "reviewJson" }]);
});

for (const fault of ["http", "cancel"] as const) {
  test(`explicit coordination retains the original ${fault} request reservation with unknown usage`, async t => {
    const f = await completedSource(t);
    let interrupt: (() => void) | undefined, posts = 0;
    const ctx = { ...withLocalProvider(f.ctx), interrupts: { observe: (handler: () => void) => { interrupt = handler; }, exit: () => {} } };

    t.mock.method(globalThis, "fetch", async () => {
      posts += 1;
      if (fault === "cancel") interrupt?.();
      return new Response("{}", { status: 503 });
    });

    const exit = await handleCentralSkill(ctx, f.input);
    assert.equal(posts, 1);
    assert.equal(exit, fault === "cancel" ? EXIT_CODES.CANCELLED : EXIT_CODES.EXECUTION_FAILURE);
    const loaded = await createBoardReader(f.boardRoot).load();
    assert.ok(loaded.ok);
    const rows = loaded.state.centralLearningBudgets?.[0]?.accounting;
    assert.equal(rows?.length, 1);
    assert.deepEqual(rows?.[0]?.usage, { kind: "unknown", reason: fault === "cancel" ? "cancelled" : "provider_stream_failed" });
  });
}
