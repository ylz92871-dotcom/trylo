import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { EXIT_CODES } from "../../protocol/cli-stream.js";
import { parseWorkflow } from "./args-workflow.js";
import { handleWorkflowList, handleWorkflowRun, handleWorkflowShow } from "./commands-workflow.js";
import type { CliContext } from "./context.js";
import type { CliSink } from "./render.js";
import { runWorkflowLearning } from "../../integration/workflow-learning/runtime.js";
import { workflowFeedback } from "../../integration/workflow-learning/archive.js";
import { decodeJournal } from "../../adapters/session-store/codec.js";
import { sessionPath } from "./session-paths.js";
import { handleWorkflowLearning, workflowBoardRoot } from "./commands-workflow-learning.js";
import { familyHelp } from "./usage.js";
import { displayWidth } from "./tui/columns.js";
import { stripAnsi } from "./tui/theme.js";
import { emitWorkflowSnapshot } from "./workflow-stream.js";
import type { WorkflowTrace } from "../../learning/domains/workflow/trace-contracts.js";
import { handleRun } from "./run-command.js";
import { handleStdioRun } from "./run-stdio.js";
import { createNdjsonSessionStore } from "../../adapters/session-store/ndjson.js";
import { createWorkflowExecution } from "../../integration/workflow-learning/execution.js";
import { testScratchPath } from "../../testing/scratch.js";
import { readWorkflowVersion } from "../../integration/workflow-learning/archive.js";
import { selectWorkflowPath } from "../../learning/domains/workflow/trace-learn.js";
import { resolveActiveWorkflowAdoption } from "../../integration/workflow-learning/run-adoption.js";
import type { Envelope, JsonObject } from "../../protocol/envelope.js";
import { createBoardReader } from "../../adapters/learning-store/file-event-store.js";

/**
 * Workflow regression (WP24.2 / A08).
 *
 * Discovery is real files; `run` executes through the ordinary run
 * pipeline with the offline fixture provider, so the test proves a
 * workflow produces a genuine turn result without a second executor.
 * The new-behavior red proof (unknown `workflow` command before this
 * package) is recorded in `evidence/2026-10-06-WP24/wp24-red-examples.md`.
 */

function workspace(files: Readonly<Record<string, string>>): { readonly dir: string; readonly cleanup: () => void } {
  const dir = mkdtempSync(testScratchPath("trylo-wf-"));

  for (const [relative, text] of Object.entries(files)) {
    const absolute = join(dir, relative);
    mkdirSync(join(absolute, ".."), { recursive: true });
    writeFileSync(absolute, text);
  }

  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function ctxFor(dir: string): { readonly ctx: CliContext; readonly sink: CliSink; readonly out: string[]; readonly err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  const readFile = (path: string): string | undefined => {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return undefined;
    }
  };
  const ctx: CliContext = {
    env: { TRYLO_HOME: join(dir, "home") },
    homeDir: dir,
    cwd: dir,
    nodeVersion: "v20.0.0",
    platform: "linux",
    stdinIsTty: false,
    readFile,
    isDirectory: () => true,

    readDir: (absolutePath: string) => {
      try {
        return readdirSync(absolutePath).map((name) => {
          let bytes = 0;
          let modifiedAtMs = 0;

          try {
            const info = statSync(join(absolutePath, name));
            bytes = info.size;
            modifiedAtMs = info.mtimeMs;
          } catch {
            // Vanished between listing and stat: unsized, still listed.
          }

          return { name, bytes, modifiedAtMs };
        });
      } catch {
        return [];
      }
    },

    writeFile: () => true,
    readStdin: async () => "",
    readLine: async () => undefined,
    readSecret: async () => undefined,
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
    now: () => 0,
    newId: (prefix) => `${prefix}-test`,
  };

  return { ctx, sink: { stdout: (text: string) => out.push(text), stderr: (text: string) => err.push(text) }, out, err };
}

test("list names project workflows and show prints the prompt", () => {
  const ws = workspace({ ".trylo/workflows/deploy.md": "---\ndescription: Ship it\n---\n\nRun the checks.\n" });
  try {
    const fx = ctxFor(ws.dir);
    assert.equal(handleWorkflowList(fx.ctx, { json: false }), EXIT_CODES.OK);
    assert.match(fx.out.join(""), /deploy/);
    const shown = ctxFor(ws.dir);
    assert.equal(handleWorkflowShow(shown.ctx, { name: "deploy", json: false }), EXIT_CODES.OK);
    assert.match(shown.out.join(""), /Run the checks/);
  } finally {
    ws.cleanup();
  }
});

test("workflow discovery follows stdout, fits CJK and keeps show, pipe and JSON distinct", () => {
  const description = "审阅变更，检查测试与部署风险".repeat(4);
  const prompt = "先核对分支。\n\n然后检查变更。\x1b[2J";
  const ws = workspace({
    ".trylo/workflows/review.md": `---\ndescription: ${description}\n---\n${prompt}`,
    "home/workflows/summary.md": "整理会议记录。",
  });
  try {
    const fx = ctxFor(ws.dir);
    const tty = { ...fx.ctx, stdoutIsTty: true, terminalSize: () => ({ columns: 36, rows: 20 }) };
    const take = () => fx.out.splice(0).join("");
    handleWorkflowList(tty, { json: false });
    const colored = take();
    assert.match(colored, /\x1b\[/);
    const list = stripAnsi(colored);
    assert.match(list, /工作流/);
    assert.match(list, /review.*项目/);
    assert.match(list, /summary.*用户/);
    assert.match(list, /trylo workflow show/);
    assert.ok(list.split("\n").every(line => displayWidth(line) <= 36));

    const plain = { ...tty, env: { ...tty.env, NO_COLOR: "1" } };
    handleWorkflowList(plain, { json: false });
    assert.equal(take(), list);
    handleWorkflowShow(plain, { name: "review", json: false });
    const view = take();
    assert.match(view, /先核对分支。\n\n.*然后检查变更。/);
    assert.match(view, /trylo workflow run review/);
    assert.doesNotMatch(view, /\x1b/);
    assert.ok(view.split("\n").every(line => displayWidth(line) <= 36));

    handleWorkflowShow(tty, { name: "review", json: true });
    assert.deepEqual(JSON.parse(take()), { workflow: { name: "review", source: "project", description }, prompt });
    const pipe = { ...tty, stdinIsTty: true, stdoutIsTty: false };
    handleWorkflowShow(pipe, { name: "review", json: false });
    assert.equal(take(), `${prompt}\n`);
    handleWorkflowList(pipe, { json: false });
    assert.equal(take(), `review  [project]  ${description}\nsummary  [user]  整理会议记录。\n`);
  } finally { ws.cleanup(); }
});

test("empty workflow discovery and a missing file offer an actionable next step", () => {
  const ws = workspace({});
  try {
    const fx = ctxFor(ws.dir);
    const tty = { ...fx.ctx, stdoutIsTty: true, stderrIsTty: true };
    handleWorkflowList(tty, { json: false });
    assert.match(fx.out.join(""), /\.trylo\/workflows\//);
    assert.equal(handleWorkflowShow(tty, { name: "none", json: false }), EXIT_CODES.CONFIG);
    assert.match(fx.err.join(""), /未找到.*none/);
    assert.match(fx.err.join(""), /trylo workflow list/);
  } finally { ws.cleanup(); }
});

test("a long workflow name does not displace shorter rows or hide suffixes", () => {
  const long = "very-long-template-name-that-wraps-at-forty-columns";
  const ws = workspace({ ".trylo/workflows/check.md": "检查当前分支", [`.trylo/workflows/${long}.md`]: "例行检查" });
  try {
    for (const columns of [36, 80]) {
      const fx = ctxFor(ws.dir);
      handleWorkflowList({ ...fx.ctx, stdoutIsTty: true, terminalSize: () => ({ columns, rows: 20 }) }, { json: false });
      const view = stripAnsi(fx.out.join(""));
      assert.match(view, /check  项目  检查当前分支/);
      assert.ok(view.replace(/\s/g, "").includes(long));
      assert.ok(view.split("\n").every(line => displayWidth(line) <= columns));
    }
  } finally { ws.cleanup(); }
});

test("file workflow reports the actual run on stderr only for human text", async () => {
  const ws = workspace({ ".trylo/workflows/hello.md": "Say hello." });
  try {
    const run = { message: [], readStdin: false, provider: "fixture" };
    const fx = ctxFor(ws.dir);
    const tty = { ...fx.ctx, stderrIsTty: true, stdoutIsTty: true };
    assert.equal(await handleWorkflowRun(tty, { name: "hello", run }, fx.sink), EXIT_CODES.OK);
    assert.match(fx.out.join(""), /The package name is/);
    assert.doesNotMatch(fx.out.join(""), /工作流/);
    assert.match(stripAnsi(fx.err.join("")), /工作流.*hello.*运行中[\s\S]*已完成/);
    assert.match(stripAnsi(fx.err.join("")), /工具.*read_file/);
    assert.doesNotMatch(fx.err.join(""), /session .* turn |usage in=|result status=/);
    const pipe = ctxFor(ws.dir);
    await handleWorkflowRun(pipe.ctx, { name: "hello", run }, pipe.sink);
    assert.match(pipe.err.join(""), /session .* turn [\s\S]*usage in=[\s\S]*result status=completed/);
    assert.equal(pipe.out.join(""), fx.out.join(""));
    for (const configured of [false, true]) {
      const fx = ctxFor(ws.dir);
      if (configured) writeFileSync(join(ws.dir, ".trylo/config.json"), JSON.stringify({ format: "stream-json" }));
      const stream = configured ? run : { ...run, format: "stream-json" as const };
      assert.equal(await handleWorkflowRun({ ...fx.ctx, stderrIsTty: true, stdoutIsTty: true }, { name: "hello", run: stream }, fx.sink), EXIT_CODES.OK);
      assert.doesNotMatch(fx.err.join(""), /工作流|\x1b/);
      const events = fx.out.join("").trim().split("\n").map(line => JSON.parse(line));
      assert.equal(events.at(-1).type, "run_result");
    }
  } finally { ws.cleanup(); }
});

test("workflow checkpoints keep unknown outcomes distinct from completed checks and protect event bytes", () => {
  const trace: WorkflowTrace = { schemaVersion: 1, source: "runtime", traceId: "trace", sessionId: "s", scope: "local",
    taskFamily: { id: "report", intentClass: "compile", checkKind: "acceptance" }, workflowVersionId: "wfl_x",
    runState: "completed", outcome: "unknown", steps: [{ nodeId: "prepare", input: "sensitive.csv", output: "out",
      check: "check", evidenceRefs: ["private"], dependsOn: [], status: "passed" }] };
  const ws = workspace({});
  try {
    const fx = ctxFor(ws.dir);
    const tty = { ...fx.ctx, stderrIsTty: true, env: { ...fx.ctx.env, NO_COLOR: "1" } };
    const run = { message: [], readStdin: false };
    emitWorkflowSnapshot(tty, run, trace);
    const status = fx.err.splice(0).join("");
    assert.match(status, /未验证/);
    assert.match(status, /prepare/);
    assert.doesNotMatch(status, /已完成|sensitive|private|\x1b/);
    emitWorkflowSnapshot(fx.ctx, run, trace);
    assert.equal(fx.err.splice(0).join(""), "workflow wfl_x completed, 1 checkpoints\n");
    emitWorkflowSnapshot(tty, { ...run, format: "stream-json" }, trace);
    const event = JSON.parse(fx.out.join(""));
    assert.equal(event.type, "workflow_state");
    assert.equal(event.outcome, "unknown");
    assert.equal(event.steps[0].input, "sensitive.csv");
    assert.equal(fx.err.length, 0);
  } finally { ws.cleanup(); }
});

test("show of a missing workflow refuses with CONFIG, not an empty page", () => {
  const ws = workspace({});
  try {
    const fx = ctxFor(ws.dir);
    assert.equal(handleWorkflowShow(fx.ctx, { name: "nosuch", json: false }), EXIT_CODES.CONFIG);
    assert.equal(fx.out.join(""), "");
  } finally {
    ws.cleanup();
  }
});

test("run executes the workflow body as the run prompt on the fixture provider", async () => {
  const ws = workspace({ ".trylo/workflows/hello.md": "Say hello.\n" });
  try {
    const fx = ctxFor(ws.dir);
    const code = await handleWorkflowRun(
      fx.ctx,
      { name: "hello", run: { message: [], readStdin: false, provider: "fixture" } },
      fx.sink,
    );

    assert.equal(code, EXIT_CODES.OK);
    // The fixture provider's scripted answer: the point is the workflow body
    // drove a genuine turn through the ordinary pipeline (exit 0 plus model
    // text), not that the fixture echoes the prompt.
    assert.match(fx.out.join(""), /The package name is/);
  } finally {
    ws.cleanup();
  }
});

test("the parser owns run flags after -- and refuses them before it", () => {
  const ok = parseWorkflow(["run", "deploy", "--", "--provider", "fixture"]);

  assert.equal(ok.kind, "workflow_run");

  if (ok.kind === "workflow_run") {
    assert.equal(ok.options.name, "deploy");
    assert.equal(ok.options.run.provider, "fixture");
  }

  assert.equal(parseWorkflow(["run", "deploy", "--json"]).kind, "error");
  assert.equal(parseWorkflow(["run", "../escape"]).kind, "error");
  assert.equal(parseWorkflow(["bogus"]).kind, "error");
});

test("workflow help identifies how to request structured read-only results", () => {
  const help = familyHelp("workflow") ?? "";
  for (const query of ["learned", "inspect <versionId>", "feedback <versionId>", "jobs [--scope <scope>] [--limit n]", "job <id>"]) {
    assert.ok(help.includes(`trylo workflow ${query} [--json]`), query);
  }
});

test("learned runs persist a durable session without an explicit session flag and keep unchecked feedback unknown", async () => {
  const task = { scope: "project-a", taskFamily: { id: "report", intentClass: "compile-report", checkKind: "acceptance" } };
  const ws = workspace({ "task.json": JSON.stringify(task) });

  try {
    const fx = ctxFor(ws.dir);
    const boardRoot = workflowBoardRoot(fx.ctx);
    const learned = await runWorkflowLearning({ boardRoot, issuedAt: "1970-01-01T00:00:00.000Z", request: {
      ...task, subsystem: "workflow", requestId: "durable-session", collect: true,
      budget: { maxEpisodes: 2, maxSteps: 4, maxTokens: 4096 }, traces: [{ ...task, schemaVersion: 1, traceId: "prior-success",
        source: "imported", outcome: "success", steps: [{ nodeId: "prepare", input: "source.csv", output: "clean.csv",
          dependsOn: [], check: "node check-clean.mjs", status: "passed", evidenceRefs: ["imported-check"] }] }],
    } });

    assert.equal(learned.ok, true);

    if (!learned.ok) return;

    // The fixture never calls workflow_record_step. Its normal completed
    // terminal must remain distinct from verified workflow completion.
    const code = await handleWorkflowRun(fx.ctx, { name: learned.value.versionId, task: "task.json",
      run: { message: [], readStdin: false, provider: "fixture" } }, fx.sink);

    assert.equal(code, EXIT_CODES.EXECUTION_FAILURE);
    const raw = fx.ctx.readFile(sessionPath(fx.ctx.homeDir, fx.ctx.env, "workflow-run-test"));

    assert.notEqual(raw, undefined, "a learned run must retain the journal addressed by its evidence references");
    const decoded = decodeJournal(raw!);

    assert.equal(decoded.ok, true);

    if (!decoded.ok) return;

    assert.ok(decoded.records.some(record => record.type === "session_start" && record.sessionId === "workflow-run-test"));
    assert.ok(decoded.records.some(record => record.type === "terminal"));
    assert.ok(decoded.records.some(record => record.type === "envelope" && record.payload.envelope !== undefined));
    const feedback = await workflowFeedback(boardRoot, learned.value.versionId);

    assert.equal(feedback.ok, true);

    if (feedback.ok) {
      assert.equal(feedback.value.length, 1);
      assert.equal(feedback.value[0]?.outcome, "unknown");
      assert.equal(feedback.value[0]?.steps.length, 0);
    }

    assert.match(fx.err.join(""), /workflow_feedback .*"outcome":"unknown"/);
  } finally { ws.cleanup(); }
});

async function dailyFixture() {
  const task = { scope: "project-a", taskFamily: { id: "report", intentClass: "compile-report", checkKind: "acceptance" } };
  const ws = workspace({ "task.json": JSON.stringify(task), "different.json": JSON.stringify({ ...task, conditions: { mode: "different" } }) });
  const fx = ctxFor(ws.dir);
  let id = 0;
  const ctx: CliContext = { ...fx.ctx, newId: prefix => `${prefix}-${++id}` };
  const learned = await runWorkflowLearning({ boardRoot: workflowBoardRoot(ctx), issuedAt: "1970-01-01T00:00:00.000Z", request: {
    ...task, subsystem: "workflow", requestId: "daily", collect: true, budget: { maxEpisodes: 2, maxSteps: 4, maxTokens: 4096 }, traces: [
      { ...task, schemaVersion: 1, traceId: "previous", source: "imported", outcome: "success", steps: [
        { nodeId: "prepare", input: "source.csv", output: "clean.csv", dependsOn: [], check: "node check-clean.mjs", status: "passed", evidenceRefs: ["check"] },
      ] },
    ],
  } });
  if (!learned.ok) {
    ws.cleanup();
    throw new Error(learned.message);
  }

  const records = () => {
    const decoded = decodeJournal(readFileSync(sessionPath(ctx.homeDir, ctx.env, "daily"), "utf8"));
    if (!decoded.ok) throw new Error(decoded.detail);
    return decoded.records;
  };

  return { ...fx, ctx, ws, versionId: learned.value.versionId, records };
}

test("learned workflow discovery, inspection and execution show the stored facts without terminal duplicates", async () => {
  const fx = await dailyFixture();
  try {
    const tty = { ...fx.ctx, stdoutIsTty: true, stderrIsTty: true, env: { ...fx.ctx.env, NO_COLOR: "1" } };
    const take = () => fx.out.splice(0).join("");
    assert.equal(await handleWorkflowLearning(tty, ["learned"]), EXIT_CODES.OK);
    const learned = take();
    assert.match(learned, /已学习/);
    assert.ok(learned.includes(fx.versionId));
    assert.match(learned, /trylo workflow inspect/);
    assert.equal(await handleWorkflowLearning(tty, ["learned", "--json"]), EXIT_CODES.OK);
    assert.equal(JSON.parse(take()).value[0].versionId, fx.versionId);
    assert.equal(await handleWorkflowLearning(tty, ["inspect", fx.versionId]), EXIT_CODES.OK);
    assert.match(take(), /prepare/);
    assert.equal(await handleWorkflowRun(tty, { name: fx.versionId, task: "task.json",
      run: { message: [], readStdin: false, provider: "fixture" } }, fx.sink), EXIT_CODES.EXECUTION_FAILURE);
    const err = fx.err.join("");
    assert.doesNotMatch(err, /workflow_feedback|已完成|\x1b/);
    assert.match(err, /反馈/);
    assert.equal(err.match(/未验证/g)?.length, 1, err);
    take();
    assert.equal(await handleWorkflowLearning(tty, ["feedback", fx.versionId]), EXIT_CODES.OK);
    assert.match(take(), /未验证/);
  } finally { fx.ws.cleanup(); }
});

test("ordinary run and stdio restore the same frozen workflow without repeating adoption", async () => {
  for (const stdio of [false, true]) {
    const fx = await dailyFixture();
    try {
      const run = stdio ? handleStdioRun : handleRun;
      const context = (): CliContext => {
        let initial = true;
        return { ...fx.ctx, readLine: async () => {
          if (initial) {
            initial = false;
            return JSON.stringify({ type: "user", message: { role: "user", content: "Continue the task." } });
          }
          return new Promise<undefined>(() => {});
        } };
      };
      const first = await run(context(), { message: ["Do the task."], readStdin: false, provider: "fixture", session: "daily",
        workflowVersion: fx.versionId, workflowTask: "task.json", ...(stdio ? { format: "stream-json" } : {}) }, fx.sink);

      assert.equal(first, EXIT_CODES.EXECUTION_FAILURE);
      const resumed = await run(context(), { message: ["Continue."], readStdin: false, provider: "fixture", resume: "daily",
        ...(stdio ? { format: "stream-json" } : {}) }, fx.sink);

      assert.equal(resumed, EXIT_CODES.EXECUTION_FAILURE);
      assert.equal(fx.records().filter(record => record.type === "execution_extension").length, 1);
      assert.equal(fx.records().filter(record => record.type === "terminal").length, 2);
      const before = fx.records().length;

      assert.equal(await handleRun(fx.ctx, { message: ["Change context."], readStdin: false, provider: "fixture", resume: "daily",
        workflowVersion: fx.versionId, workflowTask: "different.json" }, fx.sink), EXIT_CODES.CONFIG);
      assert.equal(fx.records().length, before, "refused context drift performs no new turn");
    } finally { fx.ws.cleanup(); }
  }
});

test("restart preserves an explicit workflow allowance while unknown effects remain inspectable", async () => {
  for (const failure of ["budget", "unknown_effect"] as const) {
    const fx = await dailyFixture();
    try {
      await handleRun(fx.ctx, { message: ["Do the task."], readStdin: false, provider: "fixture", session: "daily",
        workflowVersion: fx.versionId, workflowTask: "task.json", ...(failure === "budget" ? { maxTokens: 1 } : {}) }, fx.sink);

      if (failure === "unknown_effect") {
        const store = createNdjsonSessionStore({ path: sessionPath(fx.ctx.homeDir, fx.ctx.env, "daily") });
        assert.equal((await store.attach()).ok, true);
        try { assert.equal((await store.append({ type: "effect_issued", sessionId: "daily", turnId: "interrupted-turn",
          at: "1970-01-01T00:00:00.000Z", payload: { key: "tool:write-outcome-unknown" } })).ok, true); }
        finally { await store.release(); }
      }

      const before = fx.records().length;

      const code = await handleRun(fx.ctx, { message: ["Inspect the current result; do not repeat the interrupted action."], readStdin: false, provider: "fixture", resume: "daily" }, fx.sink);
      if (failure === "budget") {
        assert.equal(code, EXIT_CODES.CONFIG);
        assert.equal(fx.records().length, before, "an explicit allowance is never silently refilled");
        assert.match(fx.err.join(""), /workflow_budget_exhausted/);
      } else {
        assert.equal(code, EXIT_CODES.EXECUTION_FAILURE, "the fixture's unverified workflow can report its actual state");
        assert.ok(fx.records().length > before, "unknown effects do not prevent a new turn");
        assert.equal(fx.records().filter(record => record.type === "effect_issued" && record.payload.key === "tool:write-outcome-unknown").length, 1);
      }
    } finally { fx.ws.cleanup(); }
  }
});

test("valid workflow context is not rejected by an arbitrary file-size cutoff", async () => {
  const fx = await dailyFixture();
  try {
    const file = join(fx.ws.dir, "task.json");
    writeFileSync(file, readFileSync(file, "utf8") + " ".repeat(20000));
    const code = await handleRun(fx.ctx, { message: ["Run with this valid context."], readStdin: false, provider: "fixture", session: "daily",
      workflowVersion: fx.versionId, workflowTask: "task.json" }, fx.sink);
    assert.equal(code, EXIT_CODES.EXECUTION_FAILURE, "workflow validation applies to parsed content, not JSON formatting size");
    assert.ok(fx.records().some(record => record.type === "turn_start"));
  } finally { fx.ws.cleanup(); }
});

test("verified completion before a process interruption permits a different next task in the same session", async () => {
  const fx = await dailyFixture();
  try {
    await handleRun(fx.ctx, { message: ["First task."], readStdin: false, provider: "fixture", session: "daily",
      workflowVersion: fx.versionId, workflowTask: "task.json" }, fx.sink);
    const version = await readWorkflowVersion(workflowBoardRoot(fx.ctx), fx.versionId);
    if (!version.ok) throw new Error(version.message);

    const selected = selectWorkflowPath(version.value, version.value);
    if (!selected.ok) throw new Error(selected.message);

    const projection = createWorkflowExecution({ artifact: selected.value.artifact, versionId: fx.versionId, traceId: "unit-completion", sessionId: "daily" });
    const store = createNdjsonSessionStore({ path: sessionPath(fx.ctx.homeDir, fx.ctx.env, "daily") });

    assert.equal((await store.attach()).ok, true);

    try {
      let sequence = 0;
      const emit = async (kind: string, payload: JsonObject) => {
        sequence += 1;
        const envelope: Envelope = { protocolVersion: "0.0", eventId: `unit-${sequence}`, sequence,
          timestamp: "1970-01-01T00:00:00.000Z", sessionId: "daily", turnId: "unit-finished-turn", producerId: "loop", producerSequence: sequence, kind, payload };
        projection.observe(envelope);
        assert.equal((await store.append({ type: "envelope", sessionId: "daily", turnId: "unit-finished-turn",
          at: envelope.timestamp, payload: { envelope: { ...envelope } } })).ok, true);
      };

      await emit("turn_start", {});
      await emit("tool_use", { name: "run_shell", toolCallId: "unit-check", arguments: { command: "node check-clean.mjs" } });
      await emit("tool_result", { toolCallId: "unit-check", status: "succeeded", value: { exitCode: 0 } });
      const args = { nodeId: "prepare", input: "source.csv", output: "clean.csv", checkToolCallId: "unit-check" };

      await emit("tool_use", { name: "workflow_record_step", toolCallId: "unit-record", arguments: args });
      const accepted = await projection.tools.execute({ name: "workflow_record_step", toolCallId: "unit-record", arguments: args }, new AbortController().signal);

      assert.equal(accepted.outcome, "result");

      if (accepted.outcome !== "result") return;

      await emit("tool_result", { toolCallId: "unit-record", status: "succeeded", value: accepted.value });
      await emit("terminal", { reason: "completed" });
      await store.append({ type: "terminal", sessionId: "daily", turnId: "unit-finished-turn", at: "1970-01-01T00:00:00.000Z", payload: { reason: "completed" } });
    } finally { await store.release(); }

    // No completion seal was written: this is the exact process-interruption
    // window after durable execution success and before the finish hook.
    const active = await resolveActiveWorkflowAdoption(workflowBoardRoot(fx.ctx), fx.records());

    assert.deepEqual(active, { ok: true, value: undefined });
    const task = { scope: "project-b", taskFamily: { id: "audit", intentClass: "audit-data", checkKind: "acceptance" } };

    writeFileSync(join(fx.ws.dir, "next-task.json"), JSON.stringify(task));
    assert.equal(await handleRun(fx.ctx, { message: ["Another scope."], readStdin: false, provider: "fixture", resume: "daily",
      workflowVersion: fx.versionId, workflowTask: "next-task.json" }, fx.sink), EXIT_CODES.CONFIG);
    const next = await runWorkflowLearning({ boardRoot: workflowBoardRoot(fx.ctx), issuedAt: "1970-01-01T00:00:00.000Z", request: {
      ...task, subsystem: "workflow", requestId: "next-instance", collect: true, budget: { maxEpisodes: 2, maxSteps: 4, maxTokens: 4096 },
      traces: [{ ...task, schemaVersion: 1, traceId: "audit-success", source: "imported", outcome: "success", steps: [
        { nodeId: "audit", input: "audit.csv", output: "audit.json", dependsOn: [], check: "node check-audit.mjs", status: "passed", evidenceRefs: ["audit-check"] },
      ] }],
    } });
    if (!next.ok) throw new Error(next.message);

    assert.equal(await handleRun(fx.ctx, { message: ["Next task."], readStdin: false, provider: "fixture", resume: "daily",
      workflowVersion: next.value.versionId, workflowTask: "next-task.json" }, fx.sink), EXIT_CODES.EXECUTION_FAILURE);
    assert.equal(fx.records().filter(record => record.type === "execution_extension" && record.payload.configuration !== undefined).length, 3,
      "old adoption, proven completion seal and independent next adoption all remain durable");
  } finally { fx.ws.cleanup(); }
});

test("host token grants resume exhausted instances, remain idempotent and reserve unknown prior usage", async () => {
  for (const unknownUsage of [false, true]) {
    const fx = await dailyFixture();
    try {
      await handleRun(fx.ctx, { message: ["First bounded task."], readStdin: false, provider: "fixture", session: "daily",
        workflowVersion: fx.versionId, workflowTask: "task.json", maxTokens: unknownUsage ? 1000 : 1 }, fx.sink);

      if (unknownUsage) {
        const store = createNdjsonSessionStore({ path: sessionPath(fx.ctx.homeDir, fx.ctx.env, "daily") });

        assert.equal((await store.attach()).ok, true);

        try {
          for (const [kind, payload] of [["turn_start", {}], ["api_call", { attemptId: "unknown-stream" }]] as const) {
            const envelope: Envelope = { protocolVersion: "0.0", eventId: `unknown-${kind}`, sequence: kind === "turn_start" ? 0 : 1,
              timestamp: "1970-01-01T00:00:00.000Z", sessionId: "daily", turnId: "interrupted-stream", producerId: "loop", producerSequence: 1, kind, payload };
            await store.append({ type: "envelope", sessionId: "daily", turnId: "interrupted-stream", at: envelope.timestamp, payload: { envelope: { ...envelope } } });
          }
        } finally { await store.release(); }
      }

      const granted = { message: ["Continue with explicit additional allowance."], readStdin: false, provider: "fixture", resume: "daily",
        workflowRefillTokens: 10000, workflowBudgetGrant: "host-grant-1" };

      assert.equal(await handleRun(fx.ctx, granted, fx.sink), EXIT_CODES.EXECUTION_FAILURE);
      const grants = () => fx.records().filter(item => item.type === "execution_extension" &&
        typeof item.payload.configuration === "object" && item.payload.configuration !== null && !Array.isArray(item.payload.configuration)
        && "kind" in item.payload.configuration && item.payload.configuration.kind === "budget_grant");

      assert.equal(grants().length, 1);
      const configuration = grants()[0]!.payload.configuration as JsonObject;

      assert.equal(configuration.tokens, 10000);
      assert.equal(typeof configuration.unknownReservation === "number" && configuration.unknownReservation > 0, unknownUsage);
      assert.equal(await handleRun(fx.ctx, granted, fx.sink), EXIT_CODES.EXECUTION_FAILURE);
      assert.equal(grants().length, 1, "redelivered host grant does not refill again");
      const before = fx.records().length;

      assert.equal(await handleRun(fx.ctx, { ...granted, workflowRefillTokens: 20000 }, fx.sink), EXIT_CODES.CONFIG);
      assert.equal(fx.records().length, before);
      assert.equal(await handleRun(fx.ctx, { ...granted, workflowBudgetGrant: "overflow", workflowRefillTokens: Number.MAX_SAFE_INTEGER }, fx.sink), EXIT_CODES.CONFIG);
      assert.equal(fx.records().length, before, "overflowing grants are refused before appending immutable allowance");
    } finally { fx.ws.cleanup(); }
  }
});

test("disabled collection preserves execution recovery and performs no new Board writes", async () => {
  const fx = await dailyFixture();
  try {
    const root = workflowBoardRoot(fx.ctx);
    const before = await createBoardReader(root).load();

    assert.equal(before.ok, true);
    assert.equal(await handleRun(fx.ctx, { message: ["Private task."], readStdin: false, provider: "fixture", session: "daily",
      workflowVersion: fx.versionId, workflowTask: "task.json", workflowLearning: true, workflowCollection: "disabled" }, fx.sink), EXIT_CODES.EXECUTION_FAILURE);
    const after = await createBoardReader(root).load();

    assert.deepEqual(after, before, "no feedback asset, learning job, proposal or model allowance is written");
    assert.equal(fx.records().filter(item => item.type === "terminal").length, 1);
    assert.equal(await handleRun(fx.ctx, { message: ["Continue privately."], readStdin: false, provider: "fixture", resume: "daily",
      workflowCollection: "disabled" }, fx.sink), EXIT_CODES.EXECUTION_FAILURE);
    assert.deepEqual(await createBoardReader(root).load(), before);
    assert.equal(fx.records().filter(item => item.type === "terminal").length, 2);
    assert.match(fx.err.join(""), /"collected":false/);
  } finally { fx.ws.cleanup(); }
});
