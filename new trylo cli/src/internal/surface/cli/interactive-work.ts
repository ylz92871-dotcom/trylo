import type { CliContext } from "./context.js";
import { EXIT_CODES } from "../../protocol/cli-stream.js";
import type { CliSink } from "./render.js";
import { fail, type RunFailure } from "./run-failure.js";
import { runOneTurn, type RunScaffold } from "./run-command.js";
import type { GoalCommand } from "./goal-session.js";
import { prepareGoalRun } from "./goal-run.js";
import { restoredGoal } from "../../adapters/tools/workflow-history.js";
import { composeAdditionalTools } from "./additional-tools.js";
import { resolveLatestWorkflowInstance, type WorkflowRunNomination } from "../../integration/workflow-learning/run-adoption.js";
import { workflowBoardRoot } from "./workflow-paths.js";
import { workflowSnapshot } from "./workflow-stream.js";
import { openWorkflowRun } from "./workflow-run-wiring.js";
import type { AddressedUserInput } from "../../domain/input-queue.js";

export type WorkIntent =
  | { readonly kind: "file"; readonly name: string }
  | { readonly kind: "goal"; readonly command: GoalCommand }
  | { readonly kind: "workflow"; readonly nomination?: WorkflowRunNomination; readonly refill?: number };

/** Restore display facts only. Opening an old conversation must never start work or spend a grant. */
export async function readInteractiveWork(ctx: CliContext, scaffold: RunScaffold) {
  const records = scaffold.resumeRecords ?? [];
  const goal = restoredGoal(records);
  const issues: string[] = [];
  if (goal && "outcome" in goal) issues.push("目标记录无法恢复 · " + goal.code);
  const latest = await resolveLatestWorkflowInstance(workflowBoardRoot(ctx), records);
  if (!latest.ok) issues.push("工作流无法恢复 · " + latest.code + " · " + latest.message);
  return {
    issues, goal: goal && !("outcome" in goal) ? goal : undefined,
    workflow: latest.ok && latest.value ? workflowSnapshot(latest.value.trace) : undefined,
  };
}

function goalProblem(error: unknown): RunFailure {
  if (!(error instanceof Error)) throw error;
  const hints: Readonly<Record<string, string>> = {
    no_goal: "请先创建目标。", goal_exists: "当前目标尚未结束，可在 /goal 中继续或取消。",
    terminal: "目标已结束，可创建新目标。", invalid_budget: "新预算必须大于已用量，且不能降低原有预算。",
    invalid_goal_history: "请检查会话中的目标记录。", goal_usage_reconciliation_required: "用量待核对，未自动继续。",
    goal_budget_refill_required: "请先在 /goal 中指定新的总预算。", empty_objective: "请输入 1 至 2000 个字符。",
  };
  const hint = hints[error.message];
  if (hint === undefined) throw error;
  return fail(EXIT_CODES.CONFIG, error.message, hint);
}

/** Edits and cancellation only update the session goal. No model turn is dispatched. */
export async function changeInteractiveGoal(ctx: CliContext, scaffold: RunScaffold, command: GoalCommand) {
  if (command.action !== "edit" && command.action !== "cancel") throw new Error("invalid_goal_maintenance");
  if (!scaffold.session) return fail(EXIT_CODES.CONFIG, "goal_requires_durable_session", "请先打开持久会话。");
  const { openGoalSession } = await import("./goal-session.js");
  try {
    const owner = await openGoalSession({
      command, records: scaffold.resumeRecords ?? [], session: scaffold.session, sessionId: scaffold.sessionId,
      turnId: ctx.newId("turn"), now: ctx.now, emit: () => {},
    });
    const read = await scaffold.session.readRecords();
    if (!read.ok) return { ...fail(EXIT_CODES.CONFIG, read.code, "更新后无法读取会话，请重新打开。"), continuation: "session_closed" as const };
    return { scaffold: { ...scaffold, resumeRecords: read.view.records }, goal: owner.current() };
  } catch (error) {
    return goalProblem(error);
  }
}

type InteractiveInput = {
  readonly scaffold: RunScaffold;
  readonly text: string;
  readonly sink: CliSink;
  readonly signal: AbortSignal;
  readonly pending?: ((turnId: string) => readonly AddressedUserInput[]) | undefined;
  readonly intent?: WorkIntent | undefined;
};

/** Bind a single user selection to the existing interactive host. Tool grants and history stay with the session. */
export async function runInteractiveWork(ctx: CliContext, input: InteractiveInput) {
  const { text, sink, signal, pending, intent } = input;
  const scaffold = { ...input.scaffold, format: "stream-json" as const };
  if (intent?.kind === "goal") {
    let goal;
    try {
      goal = await prepareGoalRun(scaffold, { goalCommand: intent.command, goalAction: () => signal.aborted ? "pause" : undefined }, sink, ctx);
    } catch (error) {
      return goalProblem(error);
    }
    if (goal.kind !== "run") throw new Error("unexpected_goal_maintenance");
    const outcome = await runOneTurn(ctx, goal.scaffold, text, goal.sink, "interactive", {}, signal, pending);
    await goal.finish(outcome);
    return outcome;
  }
  if (intent?.kind !== "workflow") return runOneTurn(ctx, scaffold, text, sink, "interactive", {}, signal, pending);

  const observed: CliContext = {
    ...ctx,
    // The typed workflow snapshot already exposes this receipt to the terminal.
    stderr: line => { if (!line.startsWith("workflow_feedback ")) sink.stderr(line); },
  };
  const workflow = await openWorkflowRun(observed, {
    message: [], readStdin: false, format: "stream-json", workflowCollection: "disabled",
    ...(intent.refill === undefined ? {} : { workflowRefillTokens: intent.refill, workflowBudgetGrant: ctx.newId("workflow-grant") }),
  }, scaffold, intent.nomination, trace => {
    const event = workflowSnapshot(trace);
    if (event) sink.stdout(JSON.stringify(event) + "\n");
  });
  if (!workflow) return fail(EXIT_CODES.CONFIG, "no_active_workflow", "没有待恢复的工作流，使用 /workflow 选择。");
  if ("message" in workflow) return workflow;

  try {
    const base = workflow.scaffold.additionalTools;
    const additionalTools = base ? composeAdditionalTools(base, workflow.tools) : workflow.tools;
    const owner = { ...observed, onRunEnvelope: (event: import("../../protocol/envelope.js").Envelope) => {
      workflow.observe(event);
      ctx.onRunEnvelope?.(event);
    } };
    const outcome = await runOneTurn(owner, { ...workflow.scaffold, additionalTools }, text, sink, "interactive", {}, signal, pending);
    return { ...outcome, exitCode: workflow.codeFor(outcome.exitCode) };
  } finally {
    await workflow.finish();
  }
}
