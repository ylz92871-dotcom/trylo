import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { test } from "node:test";
import { sha256Hex } from "../../learning/domains/shared/hash.js";
import { ARTIFACT_TRIAL_MS, interpretArtifactEdit, type ArtifactOrigin } from "../../learning/domains/user/artifact-edit.js";
import { fingerprintScopeV2 } from "../../learning/domains/user/scope-v2.js";
import { testScratchPath } from "../../testing/scratch.js";
import { artifactPolicyFor, observeArtifactOrigin } from "./artifact-runtime.js";
import { createFileLedgerPort } from "./ledger-file.js";
import { compactArtifactHistory } from "./ledger-maintenance.js";

const identity = { userId: "local-user", workspaceId: "project" };
const scope = fingerprintScopeV2(identity);
const first = "# Report\n\n## Background\nIn review.\n\n## Conclusion\nProceed.\n";
const second = "# Report\n\n## Conclusion\nProceed.\n\n## Background\nIn review.\n";
const task = "Prepare weekly status report reports/follow-up.md.";

test("conflicting edits replace the current policy and maintenance removes expired state across restarts", t => {
  const directory = mkdtempSync(testScratchPath("artifact-history-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const edit = (id: string, before: string, after: string, at: number, artifactPath = "reports/one.md") => {
    const origin: ArtifactOrigin = { ...identity, id, conversationId: "conversation", family: "weekly_update",
      surface: "work", path: artifactPath, sessionId: "session", taskId: "goal", turnId: id,
      attemptId: id, eventId: id, beforeHash: sha256Hex(before), at };
    const result = interpretArtifactEdit({ origin, before, after, at, editEventId: `save-${id}` });
    assert.ok(result);

    const port = createFileLedgerPort(directory);
    assert.equal(port.append([{ record: "artifact_origin", origin }, { record: "evidence", evidence: result.evidence },
      { record: "learning_version", version: result.version }]).ok, true);
    return result.version.versionId;
  };
  const policy = (at: number, text = task) => {
    const restarted = createFileLedgerPort(directory).readOnline?.();
    assert.ok(restarted?.ok && restarted.unreadable === 0);
    return artifactPolicyFor({ records: restarted.records, scope, surface: "work", task: text, at });
  };

  const initial = edit("a", first, second, 1);
  const afterNoise = createFileLedgerPort(directory);
  assert.equal(afterNoise.append(Array.from({ length: 600 }, (_, index) => ({
    record: "signal" as const, signal: "steer" as const, eventId: `noise-${index}`, at: 1,
  }))).ok, true);
  const cold = afterNoise.read();
  assert.ok(cold.ok && cold.records.some(row => row.record === "artifact_origin" && row.origin.id === "a"));
  assert.equal(policy(2)?.versionId, initial);
  const correction = edit("b", second, first, 3);
  assert.equal(policy(4)?.versionId, correction);
  assert.match(policy(4)?.policies[0]?.rule.instruction ?? "", /^先交代背景/u);
  const independent = edit("c", first, second, 5, "other/one.md");
  const compacted = compactArtifactHistory(directory, 3 + ARTIFACT_TRIAL_MS);
  assert.ok(compacted.ok && compacted.removed >= 5);
  assert.equal(policy(3 + ARTIFACT_TRIAL_MS), undefined);
  assert.equal(policy(3 + ARTIFACT_TRIAL_MS, task.replace("reports/", "other/"))?.versionId, independent);
});

test("the actual goal and native write identities survive two turns", () => {
  const host = { surface: "work" as const, taskId: "goal-creation-turn", conversationId: "desktop-conversation",
    readArtifact: () => first };
  const find = (turnId: string) => observeArtifactOrigin({ host, ...identity, at: 100,
    taskText: "Prepare a weekly status report",
    event: { kind: "file_write", eventId: `write-${turnId}`, sessionId: "native-session", turnId, attemptId: `attempt-${turnId}`,
      payload: { path: `.trylo/out/${turnId}.md`, mode: "created" } },
  });
  const a = find("turn-a"), b = find("turn-b");
  assert.ok(a && b);
  assert.equal(a.taskId, "goal-creation-turn");
  assert.equal(b.taskId, a.taskId);
  assert.equal(b.conversationId, a.conversationId);
  assert.equal(b.sessionId, "native-session");
  assert.notEqual(b.turnId, a.turnId);
  assert.notEqual(b.attemptId, a.attemptId);
  assert.notEqual(b.eventId, a.eventId);
});
