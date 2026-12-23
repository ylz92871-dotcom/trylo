import type { GoalStatus } from "../../../domain/goal.js";
import type { CliStreamEvent } from "../../../protocol/cli-stream.js";
import type { WorkflowStreamEvent } from "../../../protocol/workflow-stream.js";
import { memberPhase } from "../terminal-event-text.js";
import type { TuiLine, TuiState, TuiTone } from "./state.js";
import { fitText, singleLine } from "./text.js";
import { goalPhase, workflowPhase } from "./work-progress.js";

type MemberEvent = Extract<CliStreamEvent, { type: "subagent" }>;

const goalTone: Record<GoalStatus, TuiTone> = {
  active: "tool", paused_by_user: "warning", paused_by_system: "warning", blocked: "warning",
  budget_exhausted: "warning", cancelled: "system", complete: "success",
};
const memberTone: Record<MemberEvent["status"], TuiTone> = {
  running: "tool", waiting: "warning", done: "success", failed: "danger", cancelled: "system",
};

function label(value: string): string {
  return fitText(singleLine(value).trim(), 32);
}

function memberLines(state: TuiState, event: MemberEvent): readonly TuiLine[] {
  const prior = state.taskActivity?.members?.get(event.id);
  if (prior?.kind === "end" || (event.round ?? Infinity) < (prior?.round ?? 0)) return [];
  if (prior?.status === event.status && Boolean(prior.parked) === Boolean(event.parked)) return [];
  if (!prior && event.kind === "update" && event.status === "running") return [];

  const name = event.displayName || prior?.displayName || event.memberId || prior?.memberId || event.id;
  const phase = event.parked ? "已暂存" : memberPhase[event.status];
  const tone = event.parked ? "system" : memberTone[event.status];
  return [{ milestone: "agent", tone, text: `成员 ${label(name)} · ${phase}` }];
}

function workflowTone(event: WorkflowStreamEvent, failedStep: boolean): TuiTone {
  if (failedStep || event.state === "failed" || event.outcome === "failure") return "danger";
  if (event.state === "completed" && event.outcome === "success") return "success";
  return event.state === "running" ? "tool" : "warning";
}

function workflowLines(state: TuiState, event: WorkflowStreamEvent): readonly TuiLine[] {
  if (event.sessionId !== state.facts.sessionId) return [];

  const last = state.workflow;
  const previous = last && last.workflowVersionId === event.workflowVersionId
    && (last.executionId ?? last.traceId) === (event.executionId ?? event.traceId) ? last : undefined;
  const phase = workflowPhase(event);
  const step = event.steps.at(-1);
  const prior = previous?.steps.at(-1);
  const newStep = previous?.steps.length !== event.steps.length
    || prior?.nodeId !== step?.nodeId || prior?.status !== step?.status ? step : undefined;

  // A heartbeat, a new usage receipt and the journal echo describe the same visible step.
  if (previous && !newStep && workflowPhase(previous) === phase) return [];
  const details = newStep
    ? ` · 检查点 ${event.steps.length} · ${label(newStep.nodeId)} ${newStep.status === "passed" ? "通过" : "失败"}` : "";
  return [{
    milestone: "workflow", tone: workflowTone(event, newStep?.status === "failed"),
    text: `工作流 · ${phase}${details}`,
  }];
}

/** Compare with the pre-event snapshot. Arguments, reports and goal contents stay in their own views. */
export function milestoneLines(state: TuiState, event: CliStreamEvent): readonly TuiLine[] {
  switch (event.type) {
    case "subagent": return memberLines(state, event);
    case "workflow_state": return workflowLines(state, event);
    case "goal_state": {
      const { status, createdAtTurn } = event.goal;
      if (state.goal?.createdAtTurn === createdAtTurn && state.goal.status === status) return [];
      return [{ milestone: "goal", tone: goalTone[status], text: `目标 · ${goalPhase[status]}` }];
    }
    default: return [];
  }
}
