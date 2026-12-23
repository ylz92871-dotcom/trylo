import type { UserEvidence } from "../../learning/domains/user/contracts.js";
import { shortId, sha256Hex } from "../../learning/domains/shared/hash.js";
import { fingerprintScopeV2 } from "../../learning/domains/user/scope-v2.js";
import type { UserLearningRecord } from "../../learning/domains/user/scheduler-ports.js";
import type { LearnedUserRule, UserLearningVersion, UserPolicyFielding } from "../../learning/domains/user/learning-cycle-contract.js";
import { conflictsWithUserRequest, equivalentUserPolicyContext } from "../../learning/domains/user/explicit-policy.js";
import { safeUserPolicyInstruction } from "../../learning/domains/user/semantic-eligibility.js";
import { detectSpeechAct } from "../../learning/domains/user/speech-act.js";
import { memoryInstructionText } from "./memory-intent.js";
import type { UserPolicySelection } from "../../learning/domains/user/prepare.js";

export function readLearnedUserPolicy(input: { readonly records: readonly UserLearningRecord[];
  readonly userId: string; readonly workspaceId: string; readonly now: number }) {
  const scope = fingerprintScopeV2({ userId: input.userId, workspaceId: input.workspaceId });
  const version = input.records.filter(item => item.record === "learning_version")
    .map(item => item.version).filter(item => item.scopeFingerprint === scope && item.availability !== "candidate" && item.editContext === undefined).at(-1);
  if (version === undefined) return { status: "unavailable" as const, reason: "user_policy_not_learned" };

  const paused = new Set(input.records.filter(item => item.record === "policy_feedback")
    .map(item => item.feedback).filter(item => item.scopeFingerprint === scope && item.disposition === "pause")
    .flatMap(item => item.ruleIds));

  return { status: "ready" as const, policy: { ...version, policies: version.policies.filter(item => !paused.has(item.rule.id)) } };
}

function matchesTerm(task: string, value: string): boolean {
  const term = value.toLowerCase().trim();
  if (term.length < 2) return false;
  if (/[^\x00-\x7f]/u.test(term)) return task.includes(term);

  const escaped = term.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, "u").test(task);
}

/** Deterministic scope/condition selection. The current user's instruction always has precedence. */
export function selectLearnedUserPolicy(policy: UserLearningVersion, taskText: string, budgetChars: number): UserPolicySelection {
  const instruction = memoryInstructionText(taskText);
  const lower = instruction.toLowerCase();
  const matched = policy.policies.filter(item => safeUserPolicyInstruction(item.rule.instruction)
    && !conflictsWithUserRequest(instruction, item.rule.instruction)
    && !item.excludeTerms.some(term => matchesTerm(lower, term))
    && (item.includeTerms.length === 0 ? equivalentUserPolicyContext(instruction, item.applicability)
      : item.includeTerms.some(term => matchesTerm(lower, term) || equivalentUserPolicyContext(instruction, term))));
  return renderLearnedUserPolicies(matched, budgetChars);
}

export function renderLearnedUserPolicies(matched: readonly LearnedUserRule[], budgetChars: number): UserPolicySelection {
  const header = "[user policy] 适用的协作政策；当前用户明确要求优先；推断仅作可撤销建议，不改变权限或审批。";
  const lines: string[] = [], kept: string[] = [];

  for (const item of matched) {
    const line = `- [${item.rule.originMark === "explicit" ? "用户明确表达" : "推断建议"}] ${item.rule.instruction}（适用：${item.applicability}）`;
    if (`${header}\n${[...lines, line].join("\n")}`.length > budgetChars) continue;
    lines.push(line);
    kept.push(item.rule.id);
  }

  const segment = kept.length === 0 ? undefined : `${header}\n${lines.join("\n")}`;

  return { segment, adoptedRuleIds: kept, droppedRuleIds: matched.map(item => item.rule.id).filter(id => !kept.includes(id)), chars: segment?.length ?? 0 };
}

export function createUserFieldingRecords(input: { readonly policy: UserLearningVersion; readonly selectedRuleIds: readonly string[];
  readonly turnId: string; readonly attemptId: string; readonly beat: number; readonly at: number; readonly recipient?: UserPolicyFielding["recipient"] }): UserLearningRecord[] {
  const ruleIds = [...new Set(input.selectedRuleIds)].filter(id => input.policy.policies.some(item => item.rule.id === id));
  if (ruleIds.length === 0) return [];
  const fielding: UserPolicyFielding = { receiptId: shortId("user-fielding", [input.policy.versionId, input.attemptId, input.turnId,
    String(input.beat), ...ruleIds]), versionId: input.policy.versionId, scopeFingerprint: input.policy.scopeFingerprint,
    ...(input.recipient === undefined ? {} : { recipient: input.recipient,
      instructions: input.policy.policies.filter(item => ruleIds.includes(item.rule.id)).map(item => item.rule.instruction) }),
    ruleIds, attemptId: input.attemptId, turnId: input.turnId, beat: input.beat, at: input.at };
  return [{ record: "policy_fielding", fielding }];
}

export function readLatestScopeFielding(records: readonly UserLearningRecord[], scopeFingerprint: string, excludeTurnId?: string): UserPolicyFielding | undefined {
  return records.filter(item => item.record === "policy_fielding").map(item => item.fielding)
    .filter(item => item.scopeFingerprint === scopeFingerprint && item.turnId !== excludeTurnId).at(-1);
}

/** User text supplies the outcome. Task-only exceptions remain observations, never a global pause. */
export function createUserFeedbackRecords(input: { readonly records: readonly UserLearningRecord[]; readonly fielding: UserPolicyFielding;
  readonly eventId: string; readonly text: string; readonly signal: "steer" | "correction"; readonly at: number;
  readonly sourceEvidenceId?: string }): UserLearningRecord[] {
  const helpful = /(?:这样|这么)(?:更好|很好|就对了)|以后(?:就)?这样|符合预期|正是我要的|保持这样/u.test(input.text);
  const harmful = /不对|不是这样|恢复(?:以前|原来)|别再这样|这样不好|没帮助|反而更麻烦|撤销这个偏好/u.test(input.text);
  if (!helpful && !harmful && input.signal !== "correction") return [];

  const signal = harmful ? "explicit_unhelpful" : helpful ? "explicit_helpful" : "correction";
  const feedbackId = shortId("user-feedback", [input.eventId, input.fielding.receiptId, signal]);
  if (input.records.some(item => item.record === "policy_feedback" && item.feedback.feedbackId === feedbackId)) return [];

  return [{ record: "policy_feedback", feedback: { feedbackId, sourceEventId: input.eventId,
    ...(input.sourceEvidenceId === undefined ? {} : { sourceEvidenceId: input.sourceEvidenceId }),
    receiptId: input.fielding.receiptId, versionId: input.fielding.versionId, scopeFingerprint: input.fielding.scopeFingerprint,
    // Exposure is not attribution. Only a later source-grounded semantic revision
    // may target one policy; a generic complaint remains an observation.
    ruleIds: input.fielding.ruleIds, signal, disposition: "observe", at: input.at } }];
}

function sourcePrefix(refs: readonly string[][]): string {
  return "user-source:" + sha256Hex(JSON.stringify(refs));
}

/** Hash and present the same human messages, in order of first occurrence.
 * An earlier completed prefix can include historical retries. Honor its exact
 * bytes on recovery without giving those retries extra weight in the model. */
export function userSemanticSources(records: readonly UserLearningRecord[], scope: { workspaceId: string; scopeFingerprint: string },
  previousPrefix: string | undefined) {
  const evidence = new Map<string, UserEvidence>();
  const feedback = new Map<string, Extract<UserLearningRecord, { record: "policy_feedback" }>>();
  const refs: string[][] = [], original: string[][] = [];

  for (const row of records) {
    if (row.record === "evidence" && row.evidence.source.workspaceId === scope.workspaceId && row.evidence.source.artifactEdit === undefined) {
      const { id, sourceHash } = row.evidence;
      const ref = [id, sourceHash];
      original.push(ref);
      if (evidence.has(id)) continue;
      evidence.set(id, row.evidence);
      refs.push(ref);
    }
    if (row.record === "policy_feedback" && row.feedback.scopeFingerprint === scope.scopeFingerprint) {
      const { sourceEvidenceId, disposition, feedbackId } = row.feedback;
      const key = disposition === "observe" && sourceEvidenceId !== undefined ? "observation:" + sourceEvidenceId : "feedback:" + feedbackId;
      const ref = [feedbackId];
      original.push(ref);
      if (feedback.has(key)) continue;
      feedback.set(key, row);
      refs.push(ref);
    }
  }
  const sourcePrefixRef = original.length !== refs.length && previousPrefix !== undefined && sourcePrefix(original) === previousPrefix
    ? previousPrefix : sourcePrefix(refs);
  return { evidence: [...evidence.values()], feedback: [...feedback.values()], sourcePrefixRef };
}

/** A paid draft may be appended to its unchanged basis while newer ordinary tasks wait for their own analysis. */
export function userLearningBaseStillCurrent(before: readonly UserLearningRecord[], after: readonly UserLearningRecord[],
  identity: { readonly userId: string; readonly workspaceId: string; readonly scopeFingerprint: string; readonly questionRef: string }): boolean {
  const relevant = (row: UserLearningRecord): boolean => {
    switch (row.record) {
      case "evidence": return row.evidence.source.workspaceId === identity.workspaceId && row.evidence.source.artifactEdit === undefined;
      case "policy_feedback": return row.feedback.scopeFingerprint === identity.scopeFingerprint;
      case "explicit_policy_change": return row.change.userId === identity.userId
        && (row.change.workspaceId === undefined || row.change.workspaceId === identity.workspaceId);
      case "learning_version": return row.version.scopeFingerprint === identity.scopeFingerprint && row.version.editContext === undefined;
      case "learning_progress": return row.progress.questionRef === identity.questionRef;
      default: return false;
    }
  };
  const basis = before.filter(relevant), current = after.filter(relevant);

  return basis.length <= current.length
    && basis.every((row, index) => JSON.stringify(row) === JSON.stringify(current[index]))
    && current.slice(basis.length).every(row => row.record === "evidence" && row.evidence.eventKind === "explicit_statement"
      && row.evidence.signalKind === "task_requirement" && row.evidence.durability !== "long_term_candidate"
      && detectSpeechAct(row.evidence.rawText) === "not_explicit");
}
