import type { BoardState } from "../../../../control/state.js";
import type { AssessmentDecision, SkillApplication, SkillAssessment, SkillLifecycleFact, SkillLoadObservation, SkillVerdict } from "./lifecycle-facts.js";
import { readSkillLifecycleFacts, skillLifecycleDraft, supersededAssessments } from "./lifecycle-facts.js";
import { readBoundLifecycle } from "./lifecycle.js";

/** Validate the proposed edge with the same decoder used on restart. One
 * original receipt cannot credit two skills, even across stale Board retries. */
export function followUpDrafts(board: BoardState, scope: string, row: SkillApplication | SkillAssessment) {
  const draft = skillLifecycleDraft(scope, row);
  if (!draft) throw new Error("hermes_lifecycle_payload");

  const facts = board.rewardV2Facts ?? [];
  if (facts.some(item => item.id === draft.id)) return [];

  const next = readSkillLifecycleFacts([...facts, { ...draft, sequence: board.sequence + 1 }], scope);
  if (next.status !== "ready") throw new Error(next.reason);
  return [draft];
}

export function lifecycleRecords(board: BoardState, scope: string) {
  const parsed = readBoundLifecycle(board, scope);
  if (parsed.status !== "ready") throw new Error(parsed.reason);
  return parsed.records;
}

export function followUpBinding(parent: SkillLoadObservation | SkillApplication) {
  const { name, instructionHash, issueId, jobId, grantId, pendingRef } = parent;
  return { schemaVersion: 2 as const, name, instructionHash, issueId, jobId, grantId, pendingRef };
}

export type SkillAssessmentInput = Pick<SkillAssessment, "at" | "applicationRef" | "evidenceRef">
  & AssessmentDecision & { readonly scope: string };

export function assessmentDrafts(board: BoardState, input: SkillAssessmentInput) {
  const { scope, at, applicationRef, evidenceRef } = input;
  const parent = lifecycleRecords(board, scope).find(item => item.fact.id === applicationRef)?.observation;
  if (parent?.kind !== "action_applied") throw new Error("hermes_lifecycle_application_missing");

  const row = { ...followUpBinding(parent), kind: "application_assessed" as const, applicationRef, evidenceRef, at };
  return followUpDrafts(board, scope, input.supersedesRef === undefined ? { ...row, verdict: input.verdict }
    : { ...row, schemaVersion: 3, supersedesRef: input.supersedesRef, verdict: input.verdict });
}

type TaskOutcome = { readonly at: string; readonly verdicts: Set<SkillVerdict> };
type Version = Pick<SkillApplication, "name" | "instructionHash">;
export type SkillRecommendations = {
  readonly withheld: readonly Version[];
  readonly passed: readonly Version[];
  readonly caution: readonly Version[];
};

/** One attributed, confirmed counterexample is sufficient. Ordinary procedure
 * failures require recurrence in different tasks. Aggregate in action order,
 * so a late verdict cannot join failures separated by a successful transfer. */
function recommendation(tasks: readonly TaskOutcome[]): keyof SkillRecommendations | undefined {
  let previousFailure = false;
  let signal: "passed" | "caution" | undefined;
  for (const { verdicts } of tasks) {
    if (verdicts.has("user_correction") || verdicts.has("environment_mismatch")
      || verdicts.has("independent_failure") || verdicts.has("comparison_regressed")) return "withheld";
    if (verdicts.has("procedure_failure") && previousFailure) return "withheld";
    previousFailure = verdicts.has("procedure_failure");
    if (previousFailure) signal = "caution";
    else if (verdicts.has("independent_pass") || verdicts.has("comparison_improved")) signal = "passed";
  }
  return signal;
}

/** Read-only offer projection. New or reverted instruction bytes are assessed
 * on their own evidence. No deletion, applied patch or authority to execute. */
export function skillRecommendations(records: readonly SkillLifecycleFact[]): SkillRecommendations {
  const superseded = supersededAssessments(records);
  const applications = new Map<string, TaskOutcome>();
  const versions = new Map<string, { name: string; instructionHash: string; tasks: Map<string, TaskOutcome> }>();

  for (const { fact, observation: row } of records) {
    if (row.kind === "action_applied") {
      const key = JSON.stringify([row.name, row.instructionHash]);
      const version = versions.get(key) ?? { name: row.name, instructionHash: row.instructionHash, tasks: new Map<string, TaskOutcome>() };
      const task = JSON.stringify([row.sessionId, row.turnId]);
      const outcome = version.tasks.get(task) ?? { at: row.at, verdicts: new Set<SkillVerdict>() };
      version.tasks.set(task, outcome);
      versions.set(key, version);
      applications.set(fact.id, outcome);
    } else if (row.kind === "application_assessed" && !superseded.has(fact.id) && row.verdict !== "withdrawn") {
      applications.get(row.applicationRef)?.verdicts.add(row.verdict);
    }
  }

  const result: Record<keyof SkillRecommendations, Version[]> = { withheld: [], passed: [], caution: [] };
  for (const { name, instructionHash, tasks } of versions.values()) {
    const ordered = [...tasks.values()].sort((a, b) => a.at.localeCompare(b.at));
    const decision = recommendation(ordered);
    if (decision) result[decision].push({ name, instructionHash });
  }
  return result;
}
