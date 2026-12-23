import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { createProcessContext } from "../../../cmd/trylo/main.js";
import { createBoardReader } from "../../adapters/learning-store/file-event-store.js";
import type { ProviderPort } from "../../ports/provider.js";
import { testScratchPath } from "../../testing/scratch.js";
import { centralLearningTurnFactory } from "./central-learning-turn.js";
import { maybeFallbackTurn } from "./fallback-turn.js";
import { createHermesSkillRuntime } from "./hermes-skill-runtime.js";
import { executeTurn, isTurnFailure, type TurnHostInput } from "./host.js";
import { methodBoardRoot } from "./learning-sink.js";
import { createAllowToolsPermission } from "./permission.js";
import { isRunFailure, prepareRun } from "./run-command.js";

test("central Skill feedback uses the canonical fallback attempt after a transient model failure", async t => {
  const parent = testScratchPath(), root = mkdtempSync(path.join(parent, "central-skill-fallback-"));
  const processContext = createProcessContext();
  let close = async () => {};
  t.after(async () => {
    try { await close(); }
    finally {
      processContext.close();
      assert.equal(path.dirname(root), parent);
      rmSync(root, { force: true, recursive: true });
    }
  });
  const ctx = { ...processContext, cwd: root, homeDir: root, env: { TRYLO_HOME: path.join(root, "profile") }, stdout() {}, stderr() {} };
  writeFileSync(path.join(root, "procedure.txt"), "Verify the source manifest before release.");
  const scaffold = await prepareRun(ctx, { sink: ctx, permissionMode: "non_interactive", options: {
    message: [], readStdin: false, provider: "fixture", session: "skill-fallback", fallbackModel: "fixture-recovered",
    centralLearning: { schemaVersion: 2, unit: "total_model_tokens", maxTokens: 100000, maxCalls: 2, maxSteps: 2, maxPromptChars: 100000 },
  } });
  assert.ok(!isRunFailure(scaffold), JSON.stringify(scaffold));
  close = async () => { try { await scaffold.close(); } finally { await scaffold.execution?.close(); } };
  assert.ok(scaffold.execution && scaffold.session);

  let fallbackRequests = 0;
  const provider: ProviderPort = { async *stream(request) {
    if (request.model !== "fixture-recovered") {
      yield { type: "error", class: "server", retryable: false, phase: "before_headers", message: "Primary fixture unavailable" };
      return;
    }
    if (++fallbackRequests === 1) {
      yield { type: "tool_call", toolCallId: "fallback-read", name: "read_file", arguments: { path: "procedure.txt" } };
      yield { type: "finish", reason: "tool_calls", rawReason: "tool_calls", requiresFollowUp: true };
      return;
    }
    yield { type: "text_delta", blockId: "result", text: "The release procedure requires checking the source manifest." };
    yield { type: "finish", reason: "stop", rawReason: "stop", requiresFollowUp: false };
  } };
  const turnId = "original-attempt", hermes = createHermesSkillRuntime(ctx, scaffold);
  const closeScaffold = close;
  close = async () => { try { hermes.close(); } finally { await closeScaffold(); } };
  const input: TurnHostInput = { text: "Read the procedure and identify the release prerequisite.",
    sessionId: scaffold.sessionId, turnId, correlationId: ctx.newId("cor"), workspaceRoot: scaffold.workspaceRoot,
    workspaceId: scaffold.workspaceId, checkpointRoot: scaffold.checkpointRoot, execution: scaffold.execution, session: scaffold.session,
    providerId: scaffold.providerId, providerKind: scaffold.providerKind, model: scaffold.model, endpoint: scaffold.endpoint,
    apiKey: scaffold.apiKey, providerGuard: () => provider, format: "stream-json", sink: ctx, now: ctx.now,
    permission: createAllowToolsPermission(new Set(["read_file"])),
    collaborationLearning: { homeDir: ctx.homeDir, env: ctx.env },
    centralLearning: centralLearningTurnFactory({ ctx, scaffold, turnId, permissionChoice: {}, independent: true, hermes }) };
  const failed = await executeTurn(input);
  assert.ok(!isTurnFailure(failed) && failed.providerErrorClass === "server", JSON.stringify(failed));
  const recovered = await maybeFallbackTurn(ctx, scaffold, input, failed, "non_interactive");
  assert.ok(!isTurnFailure(recovered) && recovered.result.status === "completed", JSON.stringify(recovered));
  assert.notEqual(recovered.result.turnId, turnId);
  assert.equal(fallbackRequests, 2);
  assert.ok(recovered.transcript.some(item => item.kind === "tool_result" && item.toolCallId === "fallback-read"
    && item.outcome === "succeeded" && item.output.includes("Verify the source manifest")));

  const board = await createBoardReader(methodBoardRoot(ctx.homeDir, ctx.env)).load();
  assert.ok(board.ok);
  const reportedAttempts = (board.state.learningIssues ?? []).flatMap(issue => issue.reports.flatMap(({ source }) =>
    "subsystem" in source && source.subsystem === "skill" ? [source.taskId] : []));
  assert.deepEqual(reportedAttempts, [recovered.result.turnId]);
  assert.deepEqual(board.state.centralLearningGrants ?? [], []);
});
