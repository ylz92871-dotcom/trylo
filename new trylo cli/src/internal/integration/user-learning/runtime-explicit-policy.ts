import { sha256Hex } from "../../learning/domains/shared/hash.js";
import type { LearnedUserRule, UserLearningVersion, UserPolicyFielding } from "../../learning/domains/user/learning-cycle-contract.js";
import type { UserLearningRecord } from "../../learning/domains/user/scheduler-ports.js";
import { explicitPolicyChanges, resolveExplicitPolicy, userPolicyTaskFamily, type ExplicitPolicyChange } from "../../learning/domains/user/explicit-policy.js";
import { memoryInstructionText } from "./memory-intent.js";

type Context = {
  readonly records: readonly UserLearningRecord[];
  readonly userId: string;
  readonly workspaceId: string;
  readonly at: number;
};

function previousTarget(input: Context & { readonly latestFielding: UserPolicyFielding | undefined }): ExplicitPolicyChange | Pick<ExplicitPolicyChange, "family" | "workspaceId"> | undefined {
  const fielding = input.latestFielding;
  if (fielding === undefined) return undefined;
  const explicit = [...input.records].reverse().find(row => row.record === "explicit_policy_change"
    && row.change.userId === input.userId && (row.change.workspaceId === undefined || row.change.workspaceId === input.workspaceId)
    && fielding.ruleIds.includes(row.change.id));
  if (explicit?.record === "explicit_policy_change") return explicit.change;

  const version = input.records.find(row => row.record === "learning_version" && row.version.versionId === fielding.versionId);
  if (version?.record !== "learning_version") return undefined;
  const families = new Set(version.version.policies.filter(policy => fielding.ruleIds.includes(policy.rule.id))
    .flatMap(policy => [policy.applicability, ...policy.includeTerms].map(userPolicyTaskFamily)).filter(family => family !== undefined));
  const [family] = families;
  return families.size === 1 && family !== undefined ? { family, workspaceId: input.workspaceId } : undefined;
}

export function captureExplicitPolicy(input: Context & {
  readonly evidence: UserLearningRecord | undefined;
  readonly latestFielding: UserPolicyFielding | undefined;
}): readonly UserLearningRecord[] {
  if (input.evidence?.record !== "evidence") return [];
  const exposed = previousTarget(input);
  const evidence = input.evidence.evidence;
  const changes = explicitPolicyChanges({
    instruction: memoryInstructionText(evidence.rawText),
    evidence,
    userId: input.userId,
    workspaceId: input.workspaceId,
    at: input.at,
    ...(exposed === undefined ? {} : { exposed }),
  });
  return changes.map(change => ({ record: "explicit_policy_change", change }));
}

export function selectExplicitPolicy(input: Context & {
  readonly taskText: string;
  readonly scopeFingerprint: string;
}): { readonly state: "suppress" | "uncovered" } | { readonly state: "apply"; readonly policy: UserLearningVersion } {
  const decision = resolveExplicitPolicy({
    changes: input.records.filter(row => row.record === "explicit_policy_change").map(row => row.change),
    instruction: memoryInstructionText(input.taskText),
    userId: input.userId,
    workspaceId: input.workspaceId,
    at: input.at,
  });
  if (decision.state !== "apply") return decision;

  const { change, instruction, dimension } = decision;
  const rule: LearnedUserRule = {
    rule: { id: change.id, bundleId: change.id, domain: dimension, kind: "prompt_directive", strength: "strong_default",
      originMark: "explicit", instruction, sourceUserModelIds: [], sourceConclusionIds: [],
      sourceEvidenceIds: [change.evidenceId], sourceCommitmentIds: [], status: "active", version: 1, createdAt: change.at },
    includeTerms: [], excludeTerms: [], applicability: "当前任务与用户明确指定的协作场景相符",
  };
  return { state: "apply", policy: {
    schemaVersion: 1, versionId: change.id, availability: "ready", questionRef: change.evidenceId,
    sourcePrefixRef: change.evidenceId, scopeFingerprint: input.scopeFingerprint, evidenceIds: [change.evidenceId],
    eligibility: [], conclusions: [], models: [], policies: [rule], at: change.at,
    bundleChecksum: sha256Hex(JSON.stringify([[rule.rule.id, rule.rule.instruction]])),
  } };
}
