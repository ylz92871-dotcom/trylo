import type { WorkflowTrace } from "../../learning/domains/workflow/trace-contracts.js";
import type { WorkflowStreamEvent } from "../../protocol/workflow-stream.js";
import type { CliContext } from "./context.js";
import type { RunCommandOptions } from "./args-primitives.js";
import { workflowFeedbackText, workflowStatusText } from "./workflow-terminal-run.js";

/** Stream facts from the same journal projection used for checkpoint recovery. */
export function workflowSnapshot(trace: WorkflowTrace): WorkflowStreamEvent | undefined {
  if (trace.workflowVersionId === undefined || trace.sessionId === undefined) return undefined;

  return { type: "workflow_state", version: 1, workflowVersionId: trace.workflowVersionId,
    traceId: trace.traceId, sessionId: trace.sessionId, state: trace.runState ?? "interrupted", outcome: trace.outcome,
    steps: trace.steps.map(step => ({ nodeId: step.nodeId, status: step.status, input: step.input, output: step.output, evidenceRefs: step.evidenceRefs,
      dependsOn: step.dependsOn, ...(step.inputBindings === undefined ? {} : { inputBindings: step.inputBindings }),
      ...(step.outputDigest === undefined ? {} : { outputDigest: step.outputDigest }), ...(step.recoveryTo === undefined ? {} : { recoveryTo: step.recoveryTo }) })),
    ...(trace.executionId === undefined ? {} : { executionId: trace.executionId }),
    ...(trace.adoptedBranchId === undefined ? {} : { branchId: trace.adoptedBranchId }),
    ...(trace.cost === undefined ? {} : { cost: trace.cost }),
    ...(trace.budgetReceipt === undefined ? {} : { budgetReceipt: trace.budgetReceipt }) };
}

/** A terminal and the subsequent journal commit can describe the same visible progress. */
export function workflowSnapshotEmitter(ctx: CliContext, options: RunCommandOptions) {
  let previous: string | undefined;
  return (trace: WorkflowTrace) => {
    previous = emitWorkflowSnapshot(ctx, options, trace, previous);
  };
}

export function emitWorkflowSnapshot(ctx: CliContext, options: RunCommandOptions, trace: WorkflowTrace, previous?: string): string | undefined {
  const event = workflowSnapshot(trace);
  if (event === undefined) return previous;

  if (options.format === "stream-json") {
    ctx.stdout(`${JSON.stringify(event)}\n`);
  } else if (ctx.stderrIsTty === true && options.permissionPromptTool !== "stdio") {
    const status = workflowStatusText(ctx, event);
    if (status !== previous) ctx.stderr(status);
    return status;
  } else {
    ctx.stderr(`workflow ${event.workflowVersionId} ${event.state}, ${event.steps.length} checkpoints\n`);
  }
  return undefined;
}

type WorkflowFeedback = {
  readonly workflowVersionId: string;
  readonly sessionId: string;
  readonly traceId: string;
  readonly collected: boolean;
  readonly feedbackVersionId?: string;
  readonly outcome: WorkflowTrace["outcome"];
  readonly runState: WorkflowTrace["runState"];
  readonly checkpoints: number;
};

export function emitWorkflowFeedback(ctx: CliContext, options: RunCommandOptions, feedback: WorkflowFeedback): void {
  if (ctx.stderrIsTty === true && options.format !== "stream-json" && options.permissionPromptTool !== "stdio") {
    ctx.stderr(workflowFeedbackText(ctx, feedback));
  } else {
    ctx.stderr(`workflow_feedback ${JSON.stringify(feedback)}\n`);
  }
}
