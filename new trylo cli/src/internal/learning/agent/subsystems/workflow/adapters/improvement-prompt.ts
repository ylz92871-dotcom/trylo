import type { WorkflowImprovementModelPort } from "../improvement/contracts.js";
import { workflowFailure } from "../domain/trace-parse.js";
import { WORKFLOW_IMPROVEMENT_LIMITS } from "../runtime/improvement-contracts.js";
import { workflowImprovementEditScope } from "../improvement/scoped-edit.js";
import { workflowFeedbackWindow } from "../runtime/improvement-feedback-evidence.js";
import { workflowImprovementInstructions, type WorkflowResearchSelection } from "./improvement-instructions.js";

export const WORKFLOW_IMPROVEMENT_INSTRUCTION = workflowImprovementInstructions("full");

/** Preserve nominated facts and parent quality; pack optional history without another model call. */
export function workflowImprovementPrompt(context: Parameters<WorkflowImprovementModelPort["propose"]>[0], allowance: number,
  maxPromptChars: number = WORKFLOW_IMPROVEMENT_LIMITS.maxPromptChars, hostMaxOutputTokens?: number,
  research?: WorkflowResearchSelection) {
  const requestedRefs = research?.materialRefs ?? [];
  const parent = context.parent;
  const targets = context.opportunity.affectedStepIds;
  const scope = targets === undefined ? undefined : workflowImprovementEditScope(parent, targets);
  if (scope !== undefined && !scope.ok) return scope;

  const editableSteps = scope?.ok === true ? scope.value : undefined;
  const instruction = editableSteps === undefined && research === undefined
    ? WORKFLOW_IMPROVEMENT_INSTRUCTION : workflowImprovementInstructions(editableSteps === undefined ? "full" : "local", research);
  const history = context.history?.filter(item => item.artifact.opportunity.opportunityId !== parent?.opportunity.opportunityId).slice(-4).map(item => ({
    versionId: item.versionId, task: item.artifact.opportunity.task, issueKey: item.artifact.opportunity.issueKey,
    diagnosis: item.artifact.proposal.diagnosis.hypothesis,
    actions: item.artifact.proposal.procedure.steps.map(step => ({ id: step.id, actionExcerpt: step.action.slice(0, 192),
      actionAbbreviated: step.action.length > 192, dependsOn: step.dependsOn, when: step.when,
      onFailure: step.onFailure.action === "goto" ? { action: "goto", target: step.onFailure.target, maxAttempts: step.onFailure.maxAttempts } : { action: step.onFailure.action } })),
    qualityExcerpts: item.artifact.proposal.procedure.qualityInvariants.map(text => text.slice(0, 192)),
    changes: item.artifact.proposal.changes.map(change => ({ kind: change.kind, stepIds: change.stepIds,
      beforeExcerpt: change.before.slice(0, 192), afterExcerpt: change.after.slice(0, 192) })),
  }));
  const feedback = workflowFeedbackWindow(context.feedback, 8).map(item => ({ feedbackId: item.feedbackId, useId: item.useId,
    versionId: item.versionId, executionId: item.executionId, exposure: item.exposure, quality: item.quality,
    followedStepIds: item.followedStepIds, userAssessment: item.userAssessment,
    processEvidence: item.processEvidence === undefined || item.processEvidence.kind === "unverified" ? { kind: "unverified" }
      : { kind: item.processEvidence.kind, checkerRef: item.processEvidence.checkerRef, checkedStepIds: item.processEvidence.checkedStepIds,
        ...(item.processEvidence.kind === "complete" ? { skippedStepIds: item.processEvidence.skippedStepIds } : {}) },
    explanationExcerpt: context.evidence.some(fact => fact.ref === item.feedbackId) ? undefined : item.explanation.slice(0, 256),
    explanationAbbreviated: true, hasContextEvidence: context.evidence.some(fact => fact.ref === item.feedbackId),
    comparison: item.comparison === undefined ? undefined : { unit: item.comparison.unit, baselineQuality: item.comparison.baselineQuality,
      baselineCost: item.comparison.baselineCost, candidateCost: item.comparison.candidateCost },
  }));
  const feedbackIds = new Set(context.feedback.map(item => item.feedbackId)), nominated = new Set([...context.opportunity.evidenceRefs, ...requestedRefs]);
  const requiredEvidence = context.evidence.filter(fact => nominated.has(fact.ref) || !feedbackIds.has(fact.ref));
  const adverseIds = [...new Set(context.feedback.filter(item => item.quality === "failed" || item.userAssessment?.judgment === "harmed")
    .filter(item => targets === undefined || item.followedStepIds.some(id => targets.includes(id)) || nominated.has(item.feedbackId))
    .map(item => item.feedbackId).reverse())];
  const optionalEvidence = adverseIds.flatMap(ref => context.evidence.filter(fact => fact.ref === ref && !nominated.has(ref))).slice(0, 4);
  const procedure = parent === undefined ? undefined : editableSteps === undefined ? parent.proposal.procedure : {
    ...parent.proposal.procedure, steps: undefined, editableSteps,
    stepsOutline: parent.proposal.procedure.steps.map(step => ({ id: step.id, dependsOn: step.dependsOn,
      actionExcerpt: step.action.slice(0, 96), actionAbbreviated: step.action.length > 96 })),
  };

  for (let details = optionalEvidence.length; details >= 0; details -= 1) {
    for (const count of [...new Set([history?.length ?? 0, Math.min(2, history?.length ?? 0), 0])]) {
      const evidence = [...requiredEvidence, ...optionalEvidence.slice(0, details)];
      const prompt = JSON.stringify({ opportunity: context.opportunity, evidence,
        ...(context.centralContent === undefined ? {} : { centralContent: context.centralContent }),
        ...(parent === undefined ? {} : { parent: { task: parent.opportunity.task, diagnosis: parent.proposal.diagnosis, procedure } }),
        history: count === 0 ? [] : history?.slice(-count), feedback,
        coverage: { localRewrite: targets !== undefined, unexposedEvidenceDetails: context.evidence.length - evidence.length,
          unexposedHistoryVersions: (history?.length ?? 0) - count, totalFeedbackRecords: context.feedback.length } });
      const reservedInput = new TextEncoder().encode(instruction + prompt).length + 512;
      const availableOutput = allowance - reservedInput;
      const maxOutputTokens = hostMaxOutputTokens === undefined ? availableOutput : Math.min(hostMaxOutputTokens, availableOutput);
      if (Number.isSafeInteger(allowance) && Number.isSafeInteger(maxPromptChars) && instruction.length + prompt.length <= maxPromptChars
        && maxOutputTokens >= WORKFLOW_IMPROVEMENT_LIMITS.minProposalOutputTokens) return { ok: true as const,
          value: { instruction, prompt, reservedInput, maxOutputTokens, visibleEvidenceRefs: evidence.map(fact => fact.ref) } };
    }
  }

  return workflowFailure("learning_budget_exhausted", "Nominated facts, immutable parent quality and a complete output do not fit this bounded allowance");
}
