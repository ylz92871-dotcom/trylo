import { workflowFailure } from "../domain/trace-parse.js";
import type { WorkflowImprovementFeedback } from "../improvement/contracts.js";
import { contentHashOf } from "../../../../control/hash.js";
import { WORKFLOW_TOOL_EVIDENCE_WINDOW, type WorkflowImprovementEvidenceSnapshot,
  type WorkflowImprovementUseRecord } from "./improvement-contracts.js";

function sessionOwnsExecution(sessionId: string, executionId: string) {
  return executionId.startsWith(`${sessionId}/`) && executionId.length > sessionId.length + 1;
}

/** The durable write and replay paths must agree on the exact frozen use. */
export function workflowFeedbackMatchesUse(feedback: WorkflowImprovementFeedback, record: WorkflowImprovementUseRecord) {
  return feedback.useId === record.use.useId && feedback.versionId === record.use.versionId
    && contentHashOf(feedback.task) === contentHashOf(record.use.task)
    && sessionOwnsExecution(record.sessionId, feedback.executionId);
}

/** Explicit refs may select another real turn. A checker still needs its entire
 * business window, including failures the model did not mention. */
export function bindWorkflowFeedbackExecution(observed: WorkflowImprovementEvidenceSnapshot, record: WorkflowImprovementUseRecord,
  callId: string, exposure: string, requested: readonly string[] | undefined) {
  const receipts = observed.receipts.filter(item => item.tool !== "workflow_learning"
    && item.sequence > record.afterSequence && item.sequence <= observed.watermark
    && (item.issuedSequence === undefined || item.issuedSequence > record.afterSequence && item.issuedSequence <= item.sequence)
    && sessionOwnsExecution(record.sessionId, item.executionId));
  let executionId: string;

  if (requested === undefined) {
    const hooks = (observed.pendingHooks ?? []).filter(item => item.toolCallId === callId
      && item.operation === "feedback" && item.useId === record.use.useId);
    if (hooks.length !== 1) return workflowFailure("workflow_feedback_issuance_unavailable",
      "Automatic receipt binding requires this feedback call's unique durable workflow issuance");
    executionId = hooks[0]!.executionId;
  } else {
    const selected = receipts.filter(item => requested.includes(item.ref));
    if (requested.some(ref => !selected.some(item => item.ref === ref))) {
      return workflowFailure("workflow_feedback_unbound", "Feedback references must bind actual post-adoption business receipts");
    }
    const executions = new Set(selected.map(item => item.executionId));
    if (executions.size > 1) return workflowFailure("workflow_feedback_execution_mismatch", "One attributed feedback must concern one real execution");
    executionId = selected[0]?.executionId ?? observed.executionId;
  }

  if (!sessionOwnsExecution(record.sessionId, executionId)) return workflowFailure("workflow_feedback_unbound",
    "The reported execution must belong to the adopted session");

  const window = receipts.filter(item => item.executionId === executionId);
  const automatic = [...new Set(window.map(item => item.ref))];
  if (requested === undefined && exposure === "reported_used" && automatic.length === 0) {
    return workflowFailure("workflow_feedback_receipts_unavailable", "No post-adoption business receipt belongs to this actual feedback execution");
  }
  const refs = requested ?? automatic.slice(-WORKFLOW_TOOL_EVIDENCE_WINDOW);

  return { ok: true as const, value: { executionId, receipts: window, refs,
    omittedEvidenceCount: requested === undefined ? automatic.length - refs.length : 0 } };
}
