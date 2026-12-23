import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { saveWorkflowVersion } from "../../../integration/workflow-learning/archive.js";
import { enqueueWorkflowLearningJob, readWorkflowLearningJob } from "../../../integration/workflow-learning/automatic-jobs.js";
import { contentHashOf } from "../../../learning/control/hash.js";
import { learnWorkflow } from "../../../learning/domains/workflow/trace-learn.js";
import { testScratchPath } from "../../../testing/scratch.js";
import type { CliContext } from "../context.js";
import type { RunScaffold } from "../run-scaffold.js";
import { workflowBoardRoot } from "../workflow-paths.js";
import { workspaceIdentity } from "../workspace-identity.js";
import { createChoice, type ChoiceRequest } from "./choice.js";
import { displayWidth } from "./columns.js";
import type { TuiIo } from "./io.js";
import { workflowMenu } from "./workflow-menu.js";

function fixture(t: TestContext, files: Record<string, string> = {}) {
  const root = mkdtempSync(testScratchPath("tui-workflow-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const ctx: CliContext = {
    env: { TRYLO_HOME: home }, homeDir: root, cwd: root, stdinIsTty: true, nodeVersion: "v24", platform: "win32",
    readDir: dir => Object.keys(files).filter(key => path.resolve(root, key, "..") === path.resolve(dir))
      .map(key => ({ name: path.basename(key), bytes: 0, modifiedAtMs: 0 })),
    readFile: file => files[path.relative(root, file).replaceAll("\\", "/")],
    isDirectory: () => true, writeFile: () => assert.fail("unexpected write"),
    readStdin: async () => "", readLine: async () => undefined, readSecret: async () => undefined,
    stdout: () => assert.fail("UI output belongs on TuiIo"), stderr: () => assert.fail("unexpected stderr"),
    now: () => 0, newId: () => assert.fail("preview must not allocate a turn"),
  };
  const scaffold: RunScaffold = {
    workspaceRoot: root, workspaceId: workspaceIdentity(root), checkpointRoot: home, sessionId: "current",
    providerKind: "fixture", providerId: "fixture", model: "fixture", apiKey: undefined,
    endpoint: "", format: "text", close: async () => assert.fail("must preserve the session"), warnings: [],
  };
  const output: string[] = [];
  const requests: ChoiceRequest[] = [];
  const picks: string[] = [];
  const lines: string[] = [];
  const io: TuiIo = {
    size: () => ({ columns: 88, rows: 24 }), write: text => output.push(text), readLine: async () => lines.shift(),
    choose: async request => {
      requests.push(request);
      const pick = picks.shift();
      if (pick === undefined) return undefined;
      const chosen = request.items.find(item => item.label === pick || item.id === pick);
      assert.ok(chosen, `missing choice: ${pick}`);
      return chosen.id;
    },
  };
  return { ctx, io, scaffold, requests, picks, lines, text: () => output.join(""),
    open: (arg = "") => workflowMenu(ctx, io, scaffold, arg) };
}

test("project precedence, searchable user files, exact preview and explicit confirmation", async t => {
  const prompt = "/preserve @refs\n\n" + "核对输入和输出".repeat(30) + "\n  last line";
  const fx = fixture(t, {
    ".trylo/workflows/first.md": `---\nname: review\ndescription: 预览\n---\n${prompt}\n`,
    "home/workflows/review.md": "shadowed", "home/workflows/daily.md": "用户报告",
  });
  fx.picks.push("review", "run");
  assert.deepEqual(await fx.open(), { name: "review", prompt });
  const menu = fx.requests[0]!;
  assert.equal(menu.items.filter(item => item.label === "review").length, 1);
  assert.match(menu.items.find(item => item.label === "review")?.detail ?? "", /项目.*预览/);
  assert.match(menu.items.find(item => item.label === "daily")?.detail ?? "", /用户/);
  const choice = createChoice(menu);
  choice.key({ kind: "paste", text: "用户报告" });
  assert.match(choice.rows(88).join("\n"), /daily/);
  assert.match(fx.text(), /项目/);
  assert.match(fx.text(), /first\.md/);
  assert.match(fx.text(), /\/preserve @refs/);
  assert.equal(fx.text().match(/核/g)?.length, 30);
  assert.match(fx.text(), /  last line/);
  assert.ok(fx.text().split("\n").every(line => displayWidth(line) < 88));
  assert.doesNotMatch(fx.text(), /shadowed/);
  assert.equal(existsSync(workflowBoardRoot(fx.ctx)), false);
});

test("named workflow skips discovery picker only and has safe, cancellable preview", async t => {
  const fx = fixture(t, { "home/workflows/review.md": "start\x1b[2J\nfinish" });
  fx.picks.push("cancel");
  assert.equal(await fx.open(" review "), undefined);
  assert.equal(fx.requests.length, 1);
  assert.match(fx.text(), /用户/);
  assert.match(fx.text(), /finish/);
  assert.doesNotMatch(fx.text(), /\x1b/);
  assert.equal(await fx.open("review"), undefined);
  assert.equal(await fx.open("missing\x1b[2J"), undefined);
  assert.match(fx.text(), /找不到.*missing/);
  assert.doesNotMatch(fx.text(), /\x1b/);
});

test("empty local, learned and queue views give actionable feedback and leave no Board behind", async t => {
  const fx = fixture(t);
  assert.equal(await fx.open(), undefined);
  assert.match(fx.text(), /\.trylo\/workflows/);
  fx.picks.push("已学习的工作流", "学习队列");
  assert.equal(await fx.open(), undefined);
  assert.match(fx.text(), /暂无.*已学习/);
  assert.equal(await fx.open(), undefined);
  assert.match(fx.text(), /暂无.*学习任务/);
  assert.equal(existsSync(workflowBoardRoot(fx.ctx)), false);
});

const task = { scope: "project-a", taskFamily: { id: "report", intentClass: "compile-report", checkKind: "acceptance" as const } };
const issuedAt = "1970-01-01T00:00:00.000Z";

async function savedVersion(ctx: CliContext) {
  const derived = learnWorkflow({ ...task, subsystem: "workflow", requestId: "daily-report", collect: true,
    budget: { maxEpisodes: 2, maxSteps: 4, maxTokens: 4096 }, traces: [{
      ...task, schemaVersion: 1, traceId: "previous", source: "imported", outcome: "success", steps: [
        { nodeId: "prepare", input: "source.csv", output: "clean.csv", dependsOn: [],
          check: "node check-clean.mjs", status: "passed", evidenceRefs: ["receipt"] },
      ],
    }],
  });
  assert.ok(derived.ok);
  const saved = await saveWorkflowVersion(workflowBoardRoot(ctx), derived.value, issuedAt);
  assert.ok(saved.ok);
  return saved.value.versionId;
}

test("a selected learned version previews actual steps and returns only the checked task snapshot", async t => {
  const fx = fixture(t, { "task file.json": JSON.stringify({ ...task, unrelated: "never print" }) });
  const version = await savedVersion(fx.ctx);
  fx.picks.push("已学习的工作流", version, "run");
  fx.lines.push('"task file.json"');
  assert.deepEqual(await fx.open(), {
    name: version, prompt: "根据所选工作流和指定的任务上下文执行本次任务。", learned: { version, task },
  });
  assert.match(fx.text(), /node check-clean\.mjs/);
  assert.match(fx.text(), /source\.csv.*clean\.csv/);
  assert.match(fx.text(), /task file\.json/);
  assert.doesNotMatch(fx.text(), /never print/);
});

test("bad task and inapplicable branch return to the file prompt, cancellation never executes", async t => {
  const fx = fixture(t, { "bad.json": "{", "wrong.json": JSON.stringify({ ...task, scope: "elsewhere" }) });
  const version = await savedVersion(fx.ctx);
  fx.lines.push("bad.json", "wrong.json", "/cancel");
  assert.equal(await fx.open(version), undefined);
  assert.match(fx.text(), /invalid_task_json/);
  assert.match(fx.text(), /not_applicable/);
  assert.equal(fx.requests.length, 0);
  assert.equal(fx.lines.length, 0);
});

test("the optional JSON example describes the selected task family without adopting it", async t => {
  const fx = fixture(t);
  const version = await savedVersion(fx.ctx);
  fx.lines.push("?", "/cancel");
  assert.equal(await fx.open(version), undefined);
  assert.match(fx.text(), /任务文件示例/);
  assert.match(fx.text(), /"intentClass": "compile-report"/);
  assert.doesNotMatch(fx.text(), /unreadable|检查任务文件/);
  assert.equal(fx.requests.length, 0);
});

test("queue inspection respects workspace scope and spends no grant", async t => {
  const fx = fixture(t);
  const boardRoot = workflowBoardRoot(fx.ctx);
  const promptHash = contentHashOf("Offline task");
  for (const scope of [fx.scaffold.workspaceId, "other-workspace"]) {
    const input = { jobId: `classify-${scope}`, purpose: "classify", scope, sessionId: "sample-session",
      turnId: `input:${promptHash}`, promptHash, allowance: { grantId: `grant-${scope}`, maxCalls: 1, maxTokens: 4000 } };
    assert.ok((await enqueueWorkflowLearningJob({ boardRoot, issuedAt, input })).ok);
  }
  const jobId = `classify-${fx.scaffold.workspaceId}`;
  const before = await readWorkflowLearningJob({ boardRoot, jobId });
  fx.picks.push("学习队列", jobId);
  assert.equal(await fx.open(), undefined);
  assert.equal(fx.requests[1]?.items.length, 1);
  assert.match(fx.text(), /sample-session/);
  assert.match(fx.text(), /排队/);
  assert.deepEqual(await readWorkflowLearningJob({ boardRoot, jobId }), before);
});
