import type { WorkflowVersion } from "../../integration/workflow-learning/archive.js";
import type { WorkflowLearningArtifact, WorkflowTrace } from "../../learning/domains/workflow/trace-contracts.js";
import type { CliContext } from "./context.js";
import { workflowTerminal } from "./workflow-terminal.js";
import { workflowRunLabel } from "./workflow-terminal-run.js";

export function workflowVersionsText(ctx: CliContext, versions: readonly WorkflowVersion[]): string {
  const view = workflowTerminal(ctx);
  view.title(`已学习的工作流 · ${versions.length}`);
  const first = versions[0];
  if (first === undefined) {
    view.line("暂无已学习的工作流。", "muted");
    view.field("文件", "trylo workflow list");
    return view.text();
  }

  const width = view.nameColumn(versions.map(item => item.versionId));
  for (const { artifact, versionId, visibility } of versions) {
    const badge = visibility === "blocked" ? "受限" : artifact.mode === "path" ? "路径" : "经验";
    view.row(versionId, width, badge, artifact.taskFamily.id, visibility === "blocked" ? "warning" : "tool");
  }
  view.line("");
  view.field("查看", `trylo workflow inspect ${first.versionId}`);
  return view.text();
}

export function workflowInspectText(ctx: CliContext, version: string, artifact: WorkflowLearningArtifact): string {
  const view = workflowTerminal(ctx);
  view.title(`已学习 · ${artifact.taskFamily.id}`);
  view.field("版本", version);
  view.field("范围", artifact.scope);
  view.field("任务", artifact.taskFamily.intentClass);
  view.field("检查", artifact.taskFamily.checkKind);

  for (const path of artifact.branches?.length ? artifact.branches : [artifact]) {
    view.line("");
    if ("when" in path && Object.keys(path.when).length > 0) {
      view.field("条件", Object.entries(path.when).map(([key, value]) => `${key}=${value}`).join(" · "));
    }
    if (path.mode === "lessons_only") view.line("仅供参考的经验", "warning");
    for (const [index, node] of path.nodes.entries()) {
      view.line(`${index + 1}. ${node.id}`, "strong");
      view.field("检查", node.check, "tool");
    }
    for (const item of path.recovery) view.field(item.afterNode, item.lesson, "muted");
  }
  view.line("");
  view.field("详情", `trylo workflow inspect ${version} --json`);
  return view.text();
}

export function workflowHistoryText(ctx: CliContext, version: string, traces: readonly WorkflowTrace[]): string {
  const view = workflowTerminal(ctx);
  view.title(`运行反馈 · ${traces.length}`);
  view.field("版本", version);
  if (traces.length === 0) view.line("暂无已保存的反馈。", "muted");
  for (const trace of traces) {
    view.line("");
    const status = trace.runState === undefined
      ? { success: "通过", failure: "失败", unknown: "结果未验证" }[trace.outcome]
      : workflowRunLabel(trace.runState, trace.outcome);
    view.line(`${status} · ${trace.steps.length} 个检查点`,
      trace.outcome === "success" ? "success" : trace.outcome === "failure" ? "danger" : "warning");
    view.field(trace.sessionId === undefined ? "记录" : "会话", trace.sessionId ?? trace.traceId);
  }
  view.line("");
  view.field("详情", `trylo workflow feedback ${version} --json`);
  return view.text();
}
