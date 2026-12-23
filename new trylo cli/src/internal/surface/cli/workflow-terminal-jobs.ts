import type { WorkflowLearningJobView, WorkflowPendingJob } from "../../integration/workflow-learning/automatic-jobs.js";
import type { CliContext } from "./context.js";
import { workflowTerminal } from "./workflow-terminal.js";

export function workflowJobLabels(job: Pick<WorkflowPendingJob, "input" | "state">) {
  const kind = { classify: "任务分类", segment: "步骤拆分", revise: "工作流修订" }[job.input.purpose];
  const state = {
    queued: "排队中", running: "运行中", waiting_approval: "等待审批", waiting_evidence: "等待证据",
    succeeded: "已完成", failed: "已失败", cancelled: "已取消", expired: "已过期",
  }[job.state];
  return { kind, state };
}

export function workflowJobsText(ctx: CliContext, data: readonly WorkflowPendingJob[] | WorkflowLearningJobView): string {
  const view = workflowTerminal(ctx);
  if ("job" in data) {
    const { job, input, latestOutcome } = data;
    const labels = workflowJobLabels({ input, state: job.state });
    view.title(`${labels.kind} · ${labels.state}`);
    view.field("任务", job.jobId);
    view.field("会话", input.sessionId);
    view.field("尝试", `${job.attempt} 次`);
    view.field("额度", `${input.allowance.maxCalls} 次调用 · ${input.allowance.maxTokens} tokens`);
    if (latestOutcome !== undefined) {
      view.field("上次结果", "code" in latestOutcome ? `${latestOutcome.kind} · ${latestOutcome.code}`
        : latestOutcome.kind === "learned" ? latestOutcome.versionId : latestOutcome.task.taskFamily.id);
    }
    view.line("");
    view.field("队列", "trylo workflow jobs");
    return view.text();
  }

  view.title(`学习队列 · 显示 ${data.length} 项`);
  const first = data[0];
  if (first === undefined) {
    view.line("暂无待处理的学习任务。", "muted");
    return view.text();
  }

  const nameWidth = view.nameColumn(data.map(job => job.jobId));
  for (const job of data) {
    const { kind, state } = workflowJobLabels(job);
    view.row(job.jobId, nameWidth, state, kind, job.state === "waiting_evidence" ? "warning" : "tool");
  }
  view.line("");
  view.field("查看", `trylo workflow job ${first.jobId}`);
  return view.text();
}
