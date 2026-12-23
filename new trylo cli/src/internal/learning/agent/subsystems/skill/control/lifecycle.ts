import type { BoardState } from "../../../../control/state.js";
import { learningIssueOwner } from "../../../../control/learning-issue-owner.js";
import { contentHashOf } from "../../../../control/hash.js";
import type { JsonObject } from "../../../../../protocol/envelope.js";
import type { ContentDomainFeedbackChange } from "../../../../../integration/learning-content/sources/domain-feedback.js";
import { identity } from "../../../../../validation/json-shape.js";
import { isSkillLifecycleObservation, readSkillLifecycleFacts, skillLifecycleDraft,
  skillParentRef, supersededAssessments, type SkillLifecycleObservation, type SkillLoadObservation } from "./lifecycle-facts.js";

function record(value: unknown): value is Record<string, unknown> { return typeof value === "object" && value !== null && !Array.isArray(value); }

export function hasNativeSkillCommit(reply: unknown): boolean {
  return record(reply) && reply.ok === true && record(reply.result) && reply.result.success === true
    && reply.result.committed === true && reply.result.kept_pending === false;
}

/** Only the original successful native transaction can produce this draft.
 * A missing pending item, backup reason or current skill name is insufficient. */
export function skillApprovalDraft(input: { readonly board: BoardState; readonly pendingId: string;
  readonly expectedHash: string; readonly reply: unknown; readonly at: string }) {
  if (!identity(input.pendingId) || !hasNativeSkillCommit(input.reply) || !record(input.reply) || !record(input.reply.result)) return undefined;

  const native = input.reply.result;
  if (native.pendingId !== input.pendingId || native.payloadHash !== input.expectedHash) return undefined;

  const pendingRef = `hermes-pending:skills:${input.pendingId}`;
  const matches = input.board.jobs.flatMap(job => {
    if (!job.coordination?.resultRefs?.includes(pendingRef)) return [];

    const grant = input.board.centralLearningGrants?.find(item => item.grantId === job.coordination?.grantId
      && item.jobId === job.jobId && item.issueId === job.coordination.issueId && item.domain === "skill" && item.budgetId !== undefined);
    if (grant === undefined || job.scope !== grant.scope || job.domain !== "skill") return [];

    const issue = input.board.learningIssues?.find(item => item.issueId === grant.issueId && item.scope === grant.scope
      && learningIssueOwner(item) === "skill");

    return issue === undefined || grant.focusRevision > issue.revision ? [] : [{ issue, grant, job }];
  });
  if (matches.length !== 1) return undefined;

  const { issue, grant, job } = matches[0]!;
  const raw = { schemaVersion: 1, kind: "native_approved", at: input.at, issueId: issue.issueId, grantId: grant.grantId,
    jobId: job.jobId, pendingRef, payloadHash: native.payloadHash, action: native.action, name: native.skillName,
    instructionHash: native.instructionHash };

  if (!isSkillLifecycleObservation(raw)) return undefined;
  const history = readBoundLifecycle(input.board, issue.scope);
  if (history.status !== "ready") throw new Error(history.reason);

  // A delivery retry can have a different observation time. A native pending
  // item commits once, so replay cannot post-date or replace its first receipt.
  const prior = history.records.find(row => row.observation.kind === "native_approved"
    && row.observation.pendingRef === pendingRef)?.observation;
  if (prior && contentHashOf({ ...prior, at: input.at }) !== contentHashOf(raw)) {
    throw new Error("hermes_lifecycle_approval_conflict");
  }
  // The observer deduplicates writes. The notification reader still needs
  // the original fact id after the commit, including on delivery retries.
  return skillLifecycleDraft(issue.scope, prior ?? raw);
}

export type SkillInstructionLoad = Pick<SkillLoadObservation, "at" | "name" | "instructionHash" | "renderedContentHash"
  | "sessionId" | "turnId" | "toolCallId" | "transcriptSequence" | "journalSequence">;

export function readBoundLifecycle(board: BoardState, scope: string) {
  const parsed = readSkillLifecycleFacts(board.rewardV2Facts ?? [], scope);
  if (parsed.status !== "ready" || !parsed.records.length) return parsed;

  const issues = new Map((board.learningIssues ?? []).filter(issue => issue.scope === scope && learningIssueOwner(issue) === "skill")
    .map(issue => [issue.issueId, issue]));
  const grants = new Map((board.centralLearningGrants ?? []).map(grant => [grant.grantId, grant]));
  const jobs = new Map(board.jobs.map(job => [job.jobId, job]));

  // Every descendant was already checked against its parent by the decoder.
  for (const { observation } of parsed.records) {
    if (observation.kind !== "native_approved") continue;
    const issue = issues.get(observation.issueId), grant = grants.get(observation.grantId), job = jobs.get(observation.jobId);
    if (issue === undefined || grant?.scope !== scope || grant.domain !== "skill" || grant.budgetId === undefined
      || grant.issueId !== issue.issueId || grant.jobId !== observation.jobId || grant.focusRevision > issue.revision
      || job?.scope !== scope || job.domain !== "skill" || job.coordination?.issueId !== issue.issueId
      || job.coordination.grantId !== grant.grantId || !job.coordination.resultRefs?.includes(observation.pendingRef)) {
      return { status: "invalid" as const, reason: "hermes_lifecycle_source_binding" };
    }
  }
  return parsed;
}

export function skillInstructionLoadDrafts(board: BoardState, scope: string, loads: readonly SkillInstructionLoad[]) {
  const parsed = readBoundLifecycle(board, scope);
  if (parsed.status !== "ready") return parsed;

  const drafts = loads.flatMap(load => {
    const approved = parsed.records.filter(row =>
      row.observation.kind === "native_approved" && ["create", "edit", "patch"].includes(row.observation.action)
      && row.observation.name === load.name && row.observation.instructionHash === load.instructionHash
      && Date.parse(row.observation.at) < Date.parse(load.at)).at(-1);
    if (approved?.observation.kind !== "native_approved") return [];

    const prior = approved.observation;
    const draft = skillLifecycleDraft(scope, { schemaVersion: 1, kind: "instruction_loaded", ...load,
      approvalRef: approved.fact.id, issueId: prior.issueId, grantId: prior.grantId, jobId: prior.jobId, pendingRef: prior.pendingRef });

    return draft === undefined || board.rewardV2Facts?.some(fact => fact.id === draft.id) ? [] : [draft];
  });

  return { status: "ready" as const, drafts };
}

export function skillFeedbackKind(row: SkillLifecycleObservation): ContentDomainFeedbackChange["kind"] {
  switch (row.kind) {
    case "native_approved": return "approval";
    case "instruction_loaded": return "delivery";
    case "action_applied": return "adoption";
    case "application_assessed": return row.verdict === "user_correction" ? "correction" : "quality";
  }
}

export function skillFeedbackRefs(id: string, row: SkillLifecycleObservation) {
  const parent = skillParentRef(row);
  return [...new Set([id, row.pendingRef, row.grantId, row.jobId,
    ...(parent ? [parent] : []), ...(row.schemaVersion !== 1 ? [row.evidenceRef] : []),
    ...(row.schemaVersion === 3 ? [row.supersedesRef] : [])])];
}

const meanings = {
  native_approved: "Native pending approval committed this exact payload. This is not an instruction load, task success or measured benefit.",
  instruction_loaded: "A later complete normal-task skill_view loaded this exact approved raw instruction hash. Rendered text may include native template substitution. This is not verified application or task success.",
  action_applied: "Host attribution binds one actual action to the prior read. Execution alone does not establish benefit.",
  application_assessed: "Assessment of one attributed action. Only paired comparisons measure change. Other loaded procedures are unassessed.",
};

export function skillLifecycleProjection(board: BoardState, scope: string, issueId: string):
  { readonly sourceRef: string; readonly sourceRefs: readonly string[]; readonly records: readonly JsonObject[] }
  | undefined {
  const issue = board.learningIssues?.find(item => item.issueId === issueId && item.scope === scope && learningIssueOwner(item) === "skill");
  if (issue === undefined) return undefined;

  const parsed = readBoundLifecycle(board, scope);
  if (parsed.status !== "ready") throw new Error(parsed.reason);

  const rows = parsed.records.filter(row => row.observation.issueId === issueId);
  const superseded = supersededAssessments(rows);
  const records: JsonObject[] = rows.map(({ fact, observation }) => ({ ...observation, sourceRef: fact.id,
    interpretation: superseded.has(fact.id) ? "Historical assessment superseded by a later correction. Exclude from current evidence."
      : observation.schemaVersion === 3 ? "Replaces only the specified assessment. A withdrawn verdict gives no support or counterevidence."
      : meanings[observation.kind] }));
  const sourceRefs = rows.flatMap(row => skillFeedbackRefs(row.fact.id, row.observation));

  return { sourceRef: `hermes-lifecycle-projection:${contentHashOf([scope, issueId, records])}`,
    sourceRefs: [...new Set([issueId, ...sourceRefs])], records };
}

/** Format one exact original lifecycle fact from its already bound owner frame.
 * Projection prose and frame identity do not belong to the native observation. */
export function readSkillLifecycleFeedbackUnit(frame: { readonly records: readonly JsonObject[] }, change: ContentDomainFeedbackChange):
  { readonly kind: "found"; readonly recordKind: SkillLifecycleObservation["kind"];
    readonly payload: JsonObject; readonly sourceRefs: readonly string[] } | { readonly kind: "missing" } {
  if (change.domain !== "skill" || change.factRef !== change.revisionRef) return { kind: "missing" };

  for (const row of frame.records) {
    if (row.sourceRef !== change.factRef || row.pendingRef !== change.unitRef || row.issueId !== change.issueId) continue;
    const { sourceRef: _sourceRef, interpretation: _interpretation, ...payload } = row;
    if (!isSkillLifecycleObservation(payload) || skillFeedbackKind(payload) !== change.kind) return { kind: "missing" };

    return { kind: "found", recordKind: payload.kind, payload, sourceRefs: skillFeedbackRefs(change.factRef, payload) };
  }

  return { kind: "missing" };
}
