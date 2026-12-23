import type { WorkflowStreamEvent } from "../../protocol/workflow-stream.js";
import type { CliContext } from "./context.js";
import { workflowTerminal } from "./workflow-terminal.js";

/** Finishing a model turn does not establish that the workflow passed its checks. */
export function workflowRunLabel(state: WorkflowStreamEvent["state"], outcome: WorkflowStreamEvent["outcome"]): string {
  if (state === "completed") {
    return { success: "已完成", failure: "检查失败", unknown: "回合结束 · 结果未验证" }[outcome];
  }
  return { running: "运行中", waiting: "等待中", cancelled: "已取消", budget_exhausted: "额度已用完",
    interrupted: "已中断", failed: "运行失败" }[state];
}

export function workflowStatusText(ctx: CliContext, event: WorkflowStreamEvent): string {
  const view = workflowTerminal(ctx);
  const label = workflowRunLabel(event.state, event.outcome);
  const tone = event.state === "failed" || event.outcome === "failure" ? "danger"
    : event.state === "running" ? "accent" : event.outcome === "success" ? "success" : "warning";
  view.line(`▍ 工作流 · ${label} · ${event.steps.length} 个检查点`, tone);
  view.field("版本", event.workflowVersionId, "muted");
  const last = event.steps.at(-1);
  if (last !== undefined) {
    view.field(last.status === "passed" ? "通过" : "失败", last.nodeId, last.status === "passed" ? "success" : "danger");
  }
  return view.text();
}

export function workflowFeedbackText(ctx: CliContext, feedback: Pick<WorkflowStreamEvent, "workflowVersionId" | "sessionId">
  & { readonly collected: boolean }): string {
  const view = workflowTerminal(ctx);
  view.line(`${feedback.collected ? "已保存反馈" : "未采集反馈"} · 会话 ${feedback.sessionId}`, "muted");
  if (feedback.collected) view.field("查看", `trylo workflow feedback ${feedback.workflowVersionId}`);
  return view.text();
}
