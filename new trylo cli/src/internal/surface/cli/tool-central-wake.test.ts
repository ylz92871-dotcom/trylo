import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { runtimeScopePaths } from "../../adapters/central-learning-runtime/files.js";
import { serveCentralRuntime } from "../../adapters/central-learning-runtime/server.js";
import type { CentralRuntimeWake } from "../../adapters/central-learning-runtime/contracts.js";
import { createBoardReader } from "../../adapters/learning-store/file-event-store.js";
import { planVersionId } from "../../learning/agent/subsystems/tool/domain/evolution/pipeline.js";
import { testScratchPath } from "../../testing/scratch.js";
import type { CliContext } from "./context.js";
import { centralRuntimeConfiguration } from "./central-runtime-configuration.js";
import { isRunFailure, prepareRun, runOneTurn } from "./run-command.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(settle => { resolve = settle; });
  return { promise, resolve };
}

test("a real foreground tool report wakes the existing central owner while the foreground still awaits its answer", async t => {
  const base = testScratchPath("tool-central-wake-tests");
  await mkdir(base, { recursive: true });
  const root = await mkdtemp(path.join(base, "report-"));
  const homeRoot = path.join(root, "profile"), workspaceRoot = path.join(root, "workspace");
  await mkdir(workspaceRoot);
  t.after(() => rm(root, { recursive: true, force: true }));

  const allowAnswer = deferred<void>();
  const nextRequest = deferred<string>();
  const observed = deferred<CentralRuntimeWake>();
  let calls = 0;
  const provider = createServer(async (request, response) => {
    let wire = "";
    for await (const chunk of request) wire += String(chunk);

    const first = calls++ === 0;
    if (!first) {
      nextRequest.resolve(wire);
      await allowAnswer.promise;
    }

    const delta = first ? { tool_calls: [{ index: 0, id: "report-gap", type: "function", function: {
      name: "tool_learning_report", arguments: JSON.stringify({ operation: "opportunity", report: {
        kind: "opportunity", need: "Normalize names in repeated manifests", reason: "The read-only file tools do not return normalized names",
        existingCapability: "insufficient", toolCallIds: [],
      } }),
    } }] } : { content: "Task complete." };
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\ndata: ${JSON.stringify({
      choices: [{ index: 0, delta: {}, finish_reason: first ? "tool_calls" : "stop" }],
    })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>(resolve => provider.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => provider.close(() => resolve())));
  const address = provider.address();
  assert.ok(address && typeof address !== "string");

  let id = 0;
  const warnings: string[] = [];
  const ctx: CliContext = { cwd: workspaceRoot, homeDir: root, env: { TRYLO_HOME: homeRoot, TRYLO_API_KEY: "fixture-credential" },
    nodeVersion: "v24", stdinIsTty: false, readFile: () => undefined, isDirectory: value => value === workspaceRoot,
    readDir: () => [], writeFile: () => false, readStdin: async () => "", readLine: async () => undefined, readSecret: async () => undefined,
    stdout() {}, stderr: warning => warnings.push(warning), now: Date.now, newId: prefix => `${prefix}-${++id}` };
  const scaffold = await prepareRun(ctx, { options: { provider: "openai-compatible", model: "local-tool-probe",
    endpoint: `http://127.0.0.1:${address.port}/chat/completions`, message: [], readStdin: false, learning: "tool",
    toolSelection: ["read_file", "tool_learning_report"], allowTools: ["tool_learning_report"],
    centralLearning: { schemaVersion: 2, unit: "total_model_tokens", maxTokens: 80000, maxCalls: 6, maxSteps: 6, maxPromptChars: 90000 },
  }, sink: ctx, permissionMode: "non_interactive" });
  assert.ok(!isRunFailure(scaffold), JSON.stringify(scaffold));
  t.after(scaffold.close);
  const configuration = centralRuntimeConfiguration(scaffold);
  assert.ok(configuration);
  const runtime = await serveCentralRuntime({ paths: runtimeScopePaths(homeRoot, workspaceRoot), configuration, driver: {
    async drive({ wake }) {
      if (wake.reason === "tool_native_plan_queued") observed.resolve(wake);
      return { state: "waiting" };
    },
  } });
  t.after(() => runtime.close());

  const run = runOneTurn(ctx, scaffold, "Normalize repeated manifest names.", ctx, "non_interactive", {});
  const timeout = new AbortController();
  const toolJob = async () => {
    const board = await createBoardReader(path.join(homeRoot, "learning", "board")).load();
    assert.ok(board.ok);
    return board.state.jobs.find(item => item.domain === "tool");
  };
  try {
    const wire = await Promise.race([nextRequest.promise, run.then(result => {
      assert.fail(`the foreground ended before processing the tool report (${result.exitCode}): ${warnings.join(" ")}`);
    }), delay(8000, undefined, { signal: timeout.signal }).then(() => {
      assert.fail(`the foreground did not receive its tool result (${calls} requests): ${warnings.join(" ")}`);
    })]);
    assert.match(wire, /accepted/, "the real provider receives the admitted opportunity receipt");
    const wake = await Promise.race([observed.promise, delay(3500, undefined, { signal: timeout.signal }).then(async () => {
      assert.ok(await toolJob(), "the original tool job has already reached the Board");
      assert.fail("central tool wake did not arrive before turn close");
    })]);
    const job = await toolJob();
    assert.ok(job, "the tool job is committed before the independent owner wakes");
    assert.deepEqual(wake.sourceRefs, [job.jobId, planVersionId(job.jobId)]);
  } finally {
    timeout.abort();
    allowAnswer.resolve();
    await run;
  }
  const result = await run;
  assert.equal(result.exitCode, 0);
});
