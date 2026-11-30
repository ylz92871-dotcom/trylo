import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { createFileLedgerPort } from "../../integration/user-learning/ledger-file.js";
import { sha256Hex } from "../../learning/domains/shared/hash.js";
import { interpretArtifactEdit } from "../../learning/domains/user/artifact-edit.js";
import { decideScopeV2 } from "../../learning/domains/user/scope-v2.js";
import type { ProviderPort } from "../../ports/provider.js";
import type { ToolPort } from "../../ports/tools.js";
import type { JsonObject } from "../../protocol/envelope.js";
import { testScratchPath } from "../../testing/scratch.js";
import { createDenyAllPermission } from "./permission.js";
import { teamProfileForTurn } from "./team-profile-for-turn.js";
import { teamUserStandardFor, userLearningRoot } from "./user-learning-config.js";
import { buildSubagentPorts } from "./wiring-subagent.js";

const block = "<trylo_team_access>\ndecision: spawn_team\nteamRunId: artifact-team\n"
  + "- member_id=architect baseRole=architect displayName=Architect\n"
  + "- member_id=worker baseRole=worker displayName=Worker\n</trylo_team_access>";
const member = (baseRole: string) => ({ memberId: baseRole, baseRole, displayName: baseRole,
  overlay: { model: baseRole, skills: [], systemPromptOverlay: "Keep mandatory validation." } });
const profile = JSON.stringify({ frozenProfile: { members: [member("architect"), member("worker")] } });
const noTools: ToolPort = {
  snapshot: () => [],
  execute: async () => ({ outcome: "error", code: "no_tools", message: "No workspace tools configured." }),
  cancel: async () => {},
};

test("the existing Team dispatch delivers the eligible standard to the Worker and changes its response", async t => {
  const root = mkdtempSync(testScratchPath("user-edit-team-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const homeDir = path.join(root, "home");
  mkdirSync(homeDir);
  const workspaceId = "test-workspace";
  const env = { TRYLO_HOME: homeDir };
  const now = () => 1000;
  const userId = decideScopeV2({ workspaceId }).identity.userId;
  const before = "export function label(s: string): string { return s; }\n\nexport type Label = string;\n";
  const after = "export type Label = string;\n\nexport function label(s: string): string { return s; }\n";
  const edit = interpretArtifactEdit({ origin: { id: "origin", userId, workspaceId, surface: "code", family: "typescript_utility",
    path: "src/label.ts", conversationId: "conversation", sessionId: "session", taskId: "task", turnId: "turn", attemptId: "attempt",
    eventId: "write", beforeHash: sha256Hex(before), at: 500 }, before, after, editEventId: "human-edit", at: 800 });
  assert.ok(edit);
  const ledger = createFileLedgerPort(userLearningRoot(homeDir, env));
  assert.equal(ledger.append([{ record: "evidence", evidence: edit.evidence }, { record: "learning_version", version: edit.version }]).ok, true);

  for (const [task, expected] of [["Add a TypeScript utility module src/rank.ts.", "types-first"],
    ["Add a TypeScript utility module other/rank.ts.", "functions-first"]] as const) {
    const captured: { readonly model: string; readonly instructions: string; readonly answer: string }[] = [];
    const provider: ProviderPort = { async *stream(request) {
      const instructions = request.messages.map(item => item.content).join("\n");
      const answer = instructions.includes("Put exported types before exported functions.") ? "types-first" : "functions-first";
      captured.push({ model: request.model, instructions, answer });
      yield { type: "text_start", blockId: "result" };
      yield { type: "text_delta", blockId: "result", text: answer };
      yield { type: "text_end", blockId: "result" };
      yield { type: "finish", reason: "stop", rawReason: "stop", requiresFollowUp: false };
    } };
    const handoff = await teamProfileForTurn({ homeDir, env, newId: () => "team", readFile: () => profile, stderr() {} },
      { workspaceRoot: root, learning: "user", systemPrompt: { mode: "append", text: block } },
      undefined, undefined, undefined, surface => teamUserStandardFor({ homeDir, env, workspaceId, now, warn() {} }, surface, task));
    assert.ok(handoff.ok && handoff.team);
    const bound = buildSubagentPorts({ parentTools: noTools, workspaceTools: noTools, childProvider: provider, model: "parent",
      callerMessages: undefined, team: handoff.team, permission: createDenyAllPermission() });
    try {
      const signal = new AbortController().signal;
      const call = (name: string, toolCallId: string, args: JsonObject) => bound.tools.execute({ name, toolCallId, arguments: args }, signal);
      const started = await call("spawn_agent", "call-worker", { agent_type: "worker", member_id: "worker", message: task });
      assert.equal(started.outcome, "result");
      if (started.outcome !== "result") continue;

      const waited = await call("wait_agent", "wait-worker", { targets: [started.value.task_id ?? ""], timeout_ms: 1000 });
      assert.equal(waited.outcome, "result");
      assert.equal(captured[0]?.model, "worker");
      assert.equal(captured[0]?.answer, expected);
      assert.match(captured[0]?.instructions ?? "", /Keep mandatory validation/);
      assert.doesNotMatch(handoff.team.members[0]?.role.prompt ?? "", /Put exported types/);
    } finally {
      await bound.runtime.cancelAll();
    }
  }
});
