import type { WorkflowLearningResult } from "../domain/trace-contracts.js";
import { workflowFailure } from "../domain/trace-parse.js";
import type { WorkflowImprovement, WorkflowImprovementEvidence, WorkflowImprovementProposal, WorkflowOpportunity } from "./contracts.js";
import { parseWorkflowImprovement } from "./parse.js";
import { validateImprovementRevision, workflowProcessMatches, workflowRecoveryAvailable } from "./validation.js";
import { validateWorkflowScopedRevision, workflowImprovementEditScope } from "./scoped-edit.js";

/** A reprojected tool receipt may add journal positions to the exact earlier
 * public body. Keep the immutable earlier fact, never replace or shorten it. */
function matchesOriginal(previous: WorkflowImprovementEvidence, current: WorkflowImprovementEvidence) {
  if (previous.kind !== current.kind || previous.executionId !== current.executionId) return false;
  if (previous.summary === current.summary) return true;
  if (previous.executionId === undefined || !previous.ref.startsWith("session:") || !previous.ref.includes("/tool:")
    || !current.summary.startsWith(previous.summary)) return false;

  const annotation = current.summary.slice(previous.summary.length);
  return /^\n\[workflow issued=\d+ settled=\d+(?: (?:repeated_failure|success_after_failure|same_read_result) previous=\S+(?: lastIntervening=\S+)?)?\]$/.test(annotation);
}

/** The worker may invent better actions; it may not invent evidence or proven benefit. */
export function buildWorkflowImprovement(input: {
  readonly opportunity: WorkflowOpportunity;
  readonly evidence: readonly WorkflowImprovementEvidence[];
  readonly proposal: WorkflowImprovementProposal;
  readonly parentVersionId?: string;
  readonly parent?: WorkflowImprovement;
  readonly history?: readonly { readonly versionId: string; readonly artifact: WorkflowImprovement }[];
}): WorkflowLearningResult<WorkflowImprovement> {
  if ((input.parent === undefined) !== (input.parentVersionId === undefined)) {
    return workflowFailure("improvement_parent_missing", "a revision needs both the immutable parent and its version identity");
  }

  if (input.opportunity.affectedStepIds !== undefined) {
    const scope = workflowImprovementEditScope(input.parent, input.opportunity.affectedStepIds);
    if (!scope.ok) return scope;
  }

  const sources = [...(input.history ?? []), ...(input.parent === undefined ? [] : [{ versionId: input.parentVersionId!, artifact: input.parent }])]
    .filter(item => workflowProcessMatches(item.artifact.opportunity.task, input.opportunity.task));
  const available = new Map<string, WorkflowImprovementEvidence>();
  const historical = sources.flatMap(item => item.artifact.evidence.map(fact => ({ ...fact, sourceVersionId: fact.sourceVersionId ?? item.versionId })));

  for (const fact of [...historical, ...input.evidence]) {
    const previous = available.get(fact.ref);
    if (previous !== undefined && !matchesOriginal(previous, fact)) {
      return workflowFailure("improvement_evidence_conflict", "an immutable evidence reference cannot change its observed meaning");
    }
    if (previous === undefined) available.set(fact.ref, fact);
  }

  const referenced = new Set([...input.opportunity.evidenceRefs, ...input.proposal.diagnosis.supportingRefs,
    ...input.proposal.diagnosis.counterEvidenceRefs, ...input.proposal.changes.flatMap(change => change.evidenceRefs)]);
  const evidence = [...available.values()].filter(fact => referenced.has(fact.ref));
  const parsed = parseWorkflowImprovement({ schemaVersion: 1, type: "workflow_improvement", claim: "proposed_improvement",
    opportunity: input.opportunity, proposal: input.proposal, evidence,
    ...(input.parentVersionId === undefined ? {} : { parentVersionId: input.parentVersionId }) });
  if (!parsed.ok) return parsed;

  if (!workflowRecoveryAvailable(parsed.value.proposal.procedure)) {
    return workflowFailure("invalid_workflow_improvement", "a recovery step cannot depend on the failed output");
  }

  if (parsed.value.opportunity.affectedStepIds !== undefined) {
    const scoped = validateWorkflowScopedRevision(parsed.value.proposal, input.parent!, parsed.value.opportunity.affectedStepIds);
    if (!scoped.ok) return scoped;
  }

  return input.parent === undefined ? parsed : validateImprovementRevision(parsed.value, input.parent);
}
