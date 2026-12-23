import type { WorkflowVersion } from "../../../integration/workflow-learning/archive.js";
import type { WorkflowPendingJob } from "../../../integration/workflow-learning/automatic-jobs.js";
import type { WorkflowLearningArtifact, WorkflowTask } from "../../../learning/domains/workflow/trace-contracts.js";
import { loadWorkflowsFor } from "../commands-workflow.js";
import type { CliContext } from "../context.js";
import type { RunScaffold } from "../run-scaffold.js";
import { workflowBoardRoot } from "../workflow-paths.js";
import { findWorkflow, type Workflow } from "../workflow-store.js";
import { readWorkflowTaskFile } from "../workflow-task-file.js";
import { workflowJobLabels } from "../workflow-terminal-jobs.js";
import { choose } from "./choose.js";
import type { TuiIo } from "./io.js";
import { writePanel as show } from "./panel-text.js";
import { singleLine } from "./text.js";

export type WorkflowSelection = {
  readonly name: string;
  readonly prompt: string;
  readonly learned?: { readonly version: string; readonly task: WorkflowTask };
};

function origin(item: Workflow): string {
  return item.source === "project" ? "项目" : "用户";
}

async function chooseSource(io: TuiIo, workflows: readonly Workflow[]): Promise<string | undefined> {
  if (workflows.length === 0) {
    show(io, "还没有可用的工作流文件。可将 .md 文件放入项目的 .trylo/workflows 目录。", "muted");
  }
  return choose(io, {
    title: "工作流",
    items: [
      ...workflows.map(item => ({
        id: item.name, label: item.name, detail: `${origin(item)} · ${singleLine(item.description)}`,
      })),
      { id: "@learned", label: "已学习的工作流", detail: "选择版本和任务文件" },
      { id: "@jobs", label: "学习队列", detail: "查看当前工作区的待处理任务" },
    ],
  });
}

/** The host owns the turn. Opening a preview never starts a run or a worker. */
export async function workflowMenu(
  ctx: CliContext, io: TuiIo, scaffold: RunScaffold, arg: string,
): Promise<WorkflowSelection | undefined> {
  ctx = { ...ctx, cwd: scaffold.execution?.workspaceRoot ?? scaffold.workspaceRoot };
  const name = arg.trim();
  const explicitVersion = name.startsWith("wfl_");
  const workflows = explicitVersion ? [] : loadWorkflowsFor(ctx);
  const id = name || await chooseSource(io, workflows);
  if (id === undefined) return undefined;

  if (id === "@jobs") {
    await inspectQueue(ctx, io, scaffold.workspaceId);
    return undefined;
  }

  let selection: WorkflowSelection | undefined;
  if (id === "@learned" || explicitVersion) {
    selection = await previewLearned(ctx, io, explicitVersion ? name : undefined);
  } else {
    const workflow = findWorkflow(workflows, id);
    if (workflow === undefined) {
      show(io, `找不到工作流 ${singleLine(id)}。输入 /workflow 查看可用工作流。`, "warning");
      return undefined;
    }
    show(io, `工作流 · ${workflow.name}`, "accent");
    const path = workflow.source === "project" && workflow.filePath.startsWith(ctx.cwd + "/")
      ? workflow.filePath.slice(ctx.cwd.length + 1) : workflow.filePath;
    show(io, `${origin(workflow)} · ${singleLine(path)}`, "muted");
    show(io, workflow.prompt);
    selection = { name: workflow.name, prompt: workflow.prompt };
  }
  if (selection === undefined) return undefined;

  const answer = await choose(io, {
    title: `运行工作流 · ${selection.name}`,
    items: [
      { id: "run", label: "在当前会话运行", detail: "沿用当前权限" },
      { id: "cancel", label: "取消" },
    ],
  });
  if (answer !== "run") return undefined;
  io.write("\n");
  return selection;
}

async function chooseVersion(ctx: CliContext, io: TuiIo, versionId?: string): Promise<WorkflowVersion | undefined> {
  const { listWorkflowVersions } = await import("../../../integration/workflow-learning/archive.js");
  const result = await listWorkflowVersions(workflowBoardRoot(ctx));
  if (!result.ok) {
    show(io, `无法读取已学习的工作流 · ${result.code}。请检查本地学习记录后重试。`, "warning");
    return undefined;
  }

  // The history can retain suspended versions for inspection. Only available
  // ones may supply instructions for the current task.
  const versions = result.value.filter(item => item.visibility === "available");
  if (versions.length === 0 && versionId === undefined) {
    show(io, "暂无可用的已学习工作流。可用 /workflow 选择项目或用户工作流。", "muted");
    return undefined;
  }
  const id = versionId ?? await choose(io, {
    title: "已学习的工作流",
    items: versions.map(({ versionId, artifact }) => ({
      id: versionId, label: singleLine(artifact.taskFamily.id),
      detail: singleLine(`${artifact.requestId} · ${artifact.scope} · ${versionId}`),
    })),
  });
  if (id === undefined) return undefined;
  const version = versions.find(item => item.versionId === id);
  if (version === undefined) show(io, `找不到可用版本 ${singleLine(id)}。输入 /workflow 重新选择。`, "warning");
  return version;
}

async function previewLearned(ctx: CliContext, io: TuiIo, versionId?: string): Promise<WorkflowSelection | undefined> {
  const version = await chooseVersion(ctx, io, versionId);
  if (version === undefined) return undefined;

  const { artifact } = version;
  const { taskFamily, scope } = artifact;
  show(io, singleLine(`已学习 · ${taskFamily.id}  ${artifact.requestId}`), "accent");
  show(io, singleLine(`范围  ${scope}  ·  版本  ${version.versionId}`), "muted");
  show(io, singleLine(`任务  ${taskFamily.intentClass}  ·  检查  ${taskFamily.checkKind}`));
  for (const branch of artifact.branches ?? []) {
    if (Object.keys(branch.when).length > 0) show(io, `分支条件  ${conditionsText(branch.when)}`, "muted");
  }

  const { selectWorkflowPath } = await import("../../../learning/domains/workflow/trace-learn.js");
  for (;;) {
    const file = (await io.readLine("  任务 JSON 路径（? 示例，/cancel 返回） › "))?.trim().replace(/^(["'])(.*)\1$/, "$2");
    if (!file || file === "/cancel") return undefined;
    if (file === "?") {
      show(io, "任务文件示例 · 请保存为 JSON 并填写实际条件", "muted");
      const conditional = artifact.branches?.some(branch => Object.keys(branch.when).length > 0);
      show(io, JSON.stringify({ scope, taskFamily, ...(conditional ? { conditions: {} } : {}) }, null, 2));
      continue;
    }
    const task = readWorkflowTaskFile(ctx, file);
    if ("exitCode" in task) {
      const code = task.message.split(":")[0];
      const hint = code === "invalid_task_json" ? "JSON 格式有误 · invalid_task_json"
        : code === "invalid_task" ? "任务字段有误 · invalid_task" : "无法读取任务文件";
      show(io, `${hint}。请检查路径和内容，输入 ? 查看示例。`, "warning");
      continue;
    }
    const path = selectWorkflowPath(artifact, task);
    if (!path.ok) {
      show(io, `任务与可运行的分支不匹配 · ${path.code}。请换用匹配的任务文件。`, "warning");
      continue;
    }

    show(io, `任务 · ${singleLine(file)}`, "accent");
    if (task.conditions !== undefined) show(io, `条件  ${conditionsText(task.conditions)}`, "muted");
    showSteps(io, path.value.artifact);
    const prompt = "根据所选工作流和指定的任务上下文执行本次任务。";
    return { name: version.versionId, prompt, learned: { version: version.versionId, task } };
  }
}

function conditionsText(conditions: Readonly<Record<string, string>>): string {
  return Object.entries(conditions).map(([name, value]) => singleLine(`${name} = ${value}`)).join(" · ");
}

function showSteps(io: TuiIo, { nodes, recovery }: WorkflowLearningArtifact): void {
  for (const [index, node] of nodes.entries()) {
    show(io, singleLine(`${index + 1}. ${node.id}  ${node.input} → ${node.output}`), "strong");
    if (node.dependsOn.length > 0) show(io, singleLine(`   依赖  ${node.dependsOn.join("、")}`), "muted");
    show(io, `   检查  ${node.check}`);
  }
  for (const rule of recovery) {
    const target = rule.goto === undefined ? "" : ` → ${rule.goto}`;
    show(io, `失败处理  ${rule.afterNode}${target} · ${rule.lesson}`, "muted");
  }
}

function jobLabel(job: WorkflowPendingJob): string {
  const { kind, state } = workflowJobLabels(job);
  return `${kind} · ${state}`;
}

async function inspectQueue(ctx: CliContext, io: TuiIo, scope: string): Promise<void> {
  const { readPendingWorkflowLearningJobs } = await import("../../../integration/workflow-learning/automatic-jobs.js");
  const limit = 128;
  const jobs = await readPendingWorkflowLearningJobs({ boardRoot: workflowBoardRoot(ctx), scope, limit });
  if (!jobs.ok) {
    show(io, `无法读取学习队列 · ${jobs.code}。请检查本地学习记录后重试。`, "warning");
    return;
  }
  if (jobs.value.length === 0) {
    show(io, "当前工作区暂无待处理的学习任务。", "muted");
    return;
  }
  const id = await choose(io, {
    title: `学习队列 · 只读${jobs.value.length === limit ? ` · 前 ${limit} 项` : ""}`,
    items: jobs.value.map(job => ({ id: job.jobId, label: jobLabel(job), detail: singleLine(job.jobId) })),
  });
  const job = jobs.value.find(item => item.jobId === id);
  if (job === undefined) return;
  show(io, jobLabel(job), "accent");
  show(io, `任务  ${singleLine(job.jobId)}`);
  show(io, `会话  ${singleLine(job.input.sessionId)}`);
  show(io, `已尝试 ${job.attempt} 次 · 额度 ${job.input.allowance.maxCalls} 次调用 / ${job.input.allowance.maxTokens} tokens`, "muted");
}
