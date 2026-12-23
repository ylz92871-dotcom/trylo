import { workflowRunLabel } from "../workflow-terminal-run.js";
import type { GoalStatus } from "../../../domain/goal.js";
import type { WorkflowStreamEvent } from "../../../protocol/workflow-stream.js";
import type { StatusSource } from "./status-bar.js";
import type { TuiSize } from "./io.js";
import { taskActivitySummary } from "./task-activity.js";
import { displayWidth } from "./columns.js";
import { fitText, singleLine } from "./text.js";
import { stripAnsi, type TuiPaint } from "./theme.js";

const FILE_PHASE = {
  running: "执行中", cancelled: "已取消", completed: "已完成", failed: "失败", unknown: "结果未知",
};

export const goalPhase: Record<GoalStatus, string> = {
  active: "进行中", paused_by_user: "已暂停", paused_by_system: "系统暂停", blocked: "受阻",
  budget_exhausted: "预算用尽", complete: "已达成", cancelled: "已取消",
};

export function workflowPhase(workflow: WorkflowStreamEvent): string {
  return workflowRunLabel(workflow.state, workflow.outcome);
}

export function workflowTitle(state: StatusSource): string {
  const { workflow, fileWorkflow } = state;
  if (fileWorkflow) return FILE_PHASE[fileWorkflow.status] + "  " + singleLine(fileWorkflow.name);
  if (!workflow) return "";
  return workflowPhase(workflow) + "  ·  " + workflow.steps.length + " 个检查点";
}

export function goalTitle({ goal }: StatusSource): string {
  return goal ? goalPhase[goal.status] + "  " + singleLine(goal.objective) : "";
}

/** A compact, persistent return path to the same facts shown in the wide rail. */
export function progressLine(state: StatusSource, width: number, paint: TuiPaint): string {
  const workflow = workflowTitle(state);
  const goal = goalTitle(state);
  const fields = [
    ...(workflow ? ["工作流 " + workflow] : []),
    ...(goal ? ["目标 " + goal] : []),
    ...(state.taskActivity ? taskActivitySummary(state.taskActivity) : []),
  ];
  if (fields.length === 0) return "";

  const link = state.running ? "" : "/tasks";
  const room = width - link.length;
  const content = fitText(fields.map(singleLine).join("   ·   "), room - 2);
  return paint("muted", content) + " ".repeat(Math.max(0, room - displayWidth(content))) + paint("accent", link);
}

export function railWidth(state: StatusSource, size: TuiSize): number {
  if (size.columns < 108 || size.rows < 20 || !(state.workflow || state.fileWorkflow || state.goal || state.taskActivity)) return 0;
  return Math.min(39, Math.floor(size.columns * 0.31));
}

export function withProgressRail(
  rows: readonly string[], state: StatusSource, size: TuiSize, room: number, paint: TuiPaint,
): readonly string[] {
  const width = railWidth(state, size);
  if (!width) return rows;
  const panel: string[] = [];
  const add = (value: string, tone: Parameters<TuiPaint>[0] = "muted") => {
    panel.push(paint("muted", "│  ") + paint(tone, fitText(singleLine(value), width - 4)));
  };
  const { workflow, goal, fileWorkflow, taskActivity } = state;
  if (workflow || fileWorkflow) {
    add("工作流", "accent");
    add(workflowTitle(state), "strong");
    if (workflow && !fileWorkflow) {
      add(workflow.workflowVersionId);
      for (const step of workflow.steps.slice(-4)) {
        const passed = step.status === "passed";
        add((passed ? "✓ " : "× ") + step.nodeId, passed ? "success" : "danger");
      }
      if (workflow.budgetReceipt) add("剩余 " + workflow.budgetReceipt.remainingTokens + " tokens");
    }
    add("");
  }
  if (goal) {
    add("目标 · " + goalPhase[goal.status], "accent");
    add(goal.objective, "strong");
    add("已用 " + goal.tokensUsed + (goal.tokenBudget === undefined ? "" : " / " + goal.tokenBudget) + " tokens");
    add("");
  }
  if (taskActivity) {
    add("任务进度", "accent");
    for (const summary of taskActivitySummary(taskActivity)) add(summary, "assistant");
    for (const item of taskActivity.todos ?? []) {
      if (item.status === "completed") add("✓ " + item.content, "success");
      else if (item.status === "in_progress") add("› " + item.content, "accent");
      else add("· " + item.content);
    }
  }
  const limit = Math.min(room, panel.length);
  return Array.from({ length: Math.max(rows.length, limit) }, (_, index) => {
    const left = rows[index] ?? "";
    if (index >= limit) return left;
    const pad = Math.max(0, size.columns - width - displayWidth(stripAnsi(left)));
    return left + " ".repeat(pad) + panel[index];
  });
}
