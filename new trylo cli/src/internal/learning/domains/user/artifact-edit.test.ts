import assert from "node:assert/strict";
import { test } from "node:test";
import { sha256Hex } from "../shared/hash.js";
import { interpretArtifactEdit, matchesEditContext, type ArtifactOrigin } from "./artifact-edit.js";
import { buildSemanticUserVersion } from "./semantic-version.js";
import { isUserLearningVersion } from "./learning-cycle-codec.js";

const changed = {
  before: "# 第一周\n\n## 背景\n当前在评审。\n\n## 结论\n准备交付。\n",
  after: "# 第一周\n\n## 结论\n准备交付。\n\n## 背景\n当前在评审。\n",
};
const origin: ArtifactOrigin = { id: "origin", userId: "local-user", workspaceId: "workspace", surface: "work",
  path: "reports/first.md", family: "weekly_update", conversationId: "conversation", sessionId: "session",
  taskId: "task", turnId: "turn", attemptId: "attempt", eventId: "file-write", beforeHash: sha256Hex(changed.before), at: 100 };

test("a block move carries its execution and human edit source through the user policy version", () => {
  const result = interpretArtifactEdit({ origin, ...changed, editEventId: "human-save", at: 200 });
  assert.ok(result?.version.editContext);
  assert.equal(result.evidence.source.artifactEdit?.afterHash, sha256Hex(changed.after));
  assert.deepEqual(result.evidence.source.artifactEdit?.origin, origin);
  assert.equal(result.evidence.source.actionId, "human-save");
  assert.equal(result.version.eligibility[0]?.classification, "personalization_candidate");
  assert.equal(result.version.models[0]?.distance, "D1");
  assert.equal(result.version.policies[0]?.rule.originMark, "inferred");
  assert.equal(isUserLearningVersion(result.version), true);

  const context = result.version.editContext;
  assert.equal(matchesEditContext(context, "work", "写下一期周报 reports/second.md", 300), true);
  assert.equal(matchesEditContext(context, "work", "写下一期周报 sales/second.md", 300), false);
  assert.equal(matchesEditContext(context, "work", "事实核查周报 reports/second.md", 300), false);
  assert.equal(matchesEditContext(context, "work", "写下一期周报 reports/second.md", context.expiresAt), false);
  assert.equal(matchesEditContext(context, "code", "写下一期周报 reports/second.md", 300), false);
});

test("formatting, unchanged artifacts, generated targets and changes to content yield no user preference", () => {
  const input = { origin, ...changed, editEventId: "human-save", at: 200 };
  for (const after of [changed.before, changed.before.replaceAll("\n", "\r\n"),
    changed.after.replace("准备交付", "尚未交付"), changed.after + "修复数据\n"]) {
    assert.equal(interpretArtifactEdit({ ...input, after }), undefined);
  }
  assert.equal(interpretArtifactEdit({ ...input, origin: { ...origin, path: "generated/first.md" } }), undefined);
  assert.equal(interpretArtifactEdit({ ...input, origin: { ...origin, beforeHash: "unrelated bytes" } }), undefined);
});

test("a Work report at the normal output root applies to a pathless weekly update", () => {
  const result = interpretArtifactEdit({ origin: { ...origin, path: ".trylo/out/first.md" }, ...changed, editEventId: "save", at: 200 });
  assert.ok(result?.version.editContext);
  assert.equal(matchesEditContext(result.version.editContext, "work", "写下一期周报", 300), true);
  assert.equal(matchesEditContext(result.version.editContext, "work", "写下一期周报 external/next.md", 300), false);
});

test("a trait extrapolation cannot become a model or policy even with a real edit as evidence", () => {
  const edit = interpretArtifactEdit({ origin, ...changed, editEventId: "save", at: 200 });
  assert.ok(edit);
  const version = buildSemanticUserVersion({ evidence: [edit.evidence], questionRef: "trait-try", sourcePrefixRef: "fixture",
    userId: origin.userId, scopeFingerprint: "project", now: 300, draft: {
      schemaVersion: 1,
      progress: { state: "completed", understanding: "fixture", remaining: "", nextAction: "", clarification: null },
      eligibility: [{ evidenceId: edit.evidence.id, classification: "personalization_candidate", rationale: "fixture" }],
      conclusions: [{ key: "layout", statement: "调整报告结构", dimension: "reporting_information_density",
        evidenceIds: [edit.evidence.id], counterEvidenceIds: [], conditions: "周报" }],
      models: [{ key: "trait", conclusionKeys: ["layout"], statement: "这个用户性格没有耐心", distance: "D1", alternatives: [] }],
      policies: [{ modelKey: "trait", instruction: "先给结论", evidenceIds: [edit.evidence.id], applicability: "周报", includeTerms: [], excludeTerms: [] }],
    } });
  assert.deepEqual(version.models, []);
  assert.deepEqual(version.policies, []);
});
