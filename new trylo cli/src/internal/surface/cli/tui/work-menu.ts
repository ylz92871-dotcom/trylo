import type { CliContext } from "../context.js";
import type { RunScaffold } from "../run-scaffold.js";
import type { GoalCommand } from "../goal-session.js";
import { changeInteractiveGoal, readInteractiveWork, type WorkIntent } from "../interactive-work.js";
import { choose } from "./choose.js";
import { writePanel as write } from "./panel-text.js";
import { projectName } from "./text.js";
import type { TuiIo } from "./io.js";
import type { TuiState } from "./state.js";
import { workflowMenu } from "./workflow-menu.js";
import { goalTitle, workflowTitle } from "./work-progress.js";
import { restoredTaskActivity, showTaskActivity, taskActivityDetails } from "./task-activity.js";
import type { WorkCommand } from "./work-commands.js";
import { goalMenu, type GoalSelection } from "./work-goal.js";

type WorkStep =
  | { kind: "stay" }
  | { kind: "turn"; text: string; intent: WorkIntent }
  | { kind: "updated"; state: TuiState; scaffold: RunScaffold }
  | { kind: "stop"; exitCode: import("../../../protocol/cli-stream.js").ExitCode };

const stay = { kind: "stay" } as const;

export async function restoreWork(ctx: CliContext, io: TuiIo, scaffold: RunScaffold, state: TuiState): Promise<TuiState> {
  if (!scaffold.resumeRecords?.length) return state;
  const { goal, workflow, issues } = await readInteractiveWork(ctx, scaffold);
  for (const issue of issues) write(io, issue, "warning");
  return { ...state, goal, workflow, taskActivity: restoredTaskActivity(scaffold.resumeRecords) };
}

function checkpoints(io: TuiIo, state: TuiState): void {
  const { workflow, fileWorkflow } = state;
  if (fileWorkflow) {
    write(io, "文件工作流  ·  " + workflowTitle(state), "accent");
    write(io, "文件工作流按普通对话执行。可继续补充要求，或输入 /workflow " + fileWorkflow.name + " 重新预览。", "muted");
  }
  if (!workflow) return;

  write(io, "工作流  ·  " + workflow.workflowVersionId, "accent");
  write(io, workflowTitle({ ...state, fileWorkflow: undefined }), "strong");
  if (workflow.branchId) write(io, "分支  " + workflow.branchId);
  write(io, "执行记录  " + (workflow.executionId ?? workflow.traceId), "muted");
  for (const [index, step] of workflow.steps.entries()) {
    const ok = step.status === "passed";
    write(io, (ok ? "✓ " : "× ") + (index + 1) + "  " + step.nodeId, ok ? "success" : "danger");
    write(io, "  " + step.input + "  →  " + step.output);
    if (step.dependsOn?.length) write(io, "  依赖  " + step.dependsOn.join("、"), "muted");
    if (step.recoveryTo) write(io, "  恢复至  " + step.recoveryTo, "warning");
    if (step.evidenceRefs.length) write(io, "  证据  " + step.evidenceRefs.join("、"), "muted");
  }
  if (!workflow.steps.length) write(io, "尚无已记录的检查点。", "muted");
  const receipt = workflow.budgetReceipt;
  if (receipt) {
    write(io, "已用 " + receipt.observedOutputTokens + "  ·  剩余 " + receipt.remainingTokens + " 输出 tokens");
    if (receipt.usageUncertain) write(io, "用量待核对，已预留 " + receipt.reservedUnknownTokens + " tokens", "warning");
  }
  if (workflow.outcome !== "success") write(io, "输入 /continue 查看恢复选项。", "muted");
}

async function overview(io: TuiIo, state: TuiState): Promise<WorkCommand | undefined> {
  const current = workflowTitle(state);
  const action = await choose(io, {
    title: "任务总览  ·  " + (state.facts.workspaceRoot ? projectName(state.facts.workspaceRoot) : state.facts.sessionId),
    items: [
      ...(current ? [{ id: "checkpoints", label: "执行记录", detail: current }] : []),
      ...(state.workflow && state.workflow.outcome !== "success"
        ? [{ id: "/continue", label: "继续工作流", detail: "检查原版本、条件与剩余预算" }] : []),
      { id: "/workflow", label: "工作流", detail: "选择、预览与运行" },
      { id: "/goal", label: "持续目标", detail: goalTitle(state) || "设置目标与预算" },
      { id: "/todos", label: "待办事项", detail: taskActivityDetails(state.taskActivity, "todos") || "查看本会话的任务清单" },
      { id: "/agents", label: "团队成员", detail: taskActivityDetails(state.taskActivity, "agents") || "查看子任务进度与结果" },
      { id: "/changes", label: "改动与产物", detail: taskActivityDetails(state.taskActivity, "changes") || "查看文件和媒体记录" },
    ],
  });
  if (action === "checkpoints") checkpoints(io, state);
  switch (action) {
    case "/workflow": case "/continue": case "/goal": case "/todos": case "/agents": case "/changes": return action;
    default: return undefined;
  }
}

async function continueWorkflow(io: TuiIo, state: TuiState): Promise<WorkStep> {
  const workflow = state.workflow;
  if (!workflow || workflow.outcome === "success") {
    checkpoints(io, state);
    if (!state.fileWorkflow) write(io, "没有待继续的工作流。输入 /workflow 选择任务。", "muted");
    return stay;
  }
  const receipt = workflow.budgetReceipt;
  const needsBudget = receipt && (receipt.remainingTokens <= 0 || receipt.usageUncertain);
  const next = workflow.steps.at(-1);
  const summary = [workflowTitle({ ...state, fileWorkflow: undefined }), next?.nodeId,
    receipt && ("剩余 " + receipt.remainingTokens + " tokens")].filter(Boolean).join("  ·  ");
  const answer = await choose(io, { title: "恢复工作流  ·  " + summary, items: [
    ...(!needsBudget ? [{ id: "resume", label: "从检查点继续", detail: "沿用原任务与剩余预算" }] : []),
    ...(receipt ? [{ id: "refill", label: "追加输出预算并继续", detail: "输入追加的 tokens 数量" }] : []),
    { id: "cancel", label: "返回" },
  ] });
  if (answer !== "resume" && answer !== "refill") return stay;
  let refill: number | undefined;
  if (answer === "refill") {
    const raw = (await io.readLine("  追加 tokens（留空返回）  › "))?.trim();
    if (!raw) return stay;
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) < 1) {
      write(io, "追加量应为正整数。预算未变更。", "warning");
      return stay;
    }
    refill = Number(raw);
    if (await choose(io, { title: "追加 " + raw + " 输出 tokens 并继续？", items: [
      { id: "yes", label: "确认追加" }, { id: "cancel", label: "取消" },
    ] }) !== "yes") return stay;
  }
  return { kind: "turn", text: "从已确认的检查点继续原工作流，保留原任务约束。", intent: {
    kind: "workflow", ...(refill === undefined ? {} : { refill }),
  } };
}

async function applyGoal(
  ctx: CliContext, io: TuiIo, scaffold: RunScaffold, state: TuiState, selection: GoalSelection | undefined,
): Promise<WorkStep> {
  if (!selection) return stay;
  const command: GoalCommand = selection.command;
  if (command.action === "create" || command.action === "resume") {
    return { kind: "turn", text: selection.text, intent: { kind: "goal", command } };
  }
  const result = await changeInteractiveGoal(ctx, scaffold, command);
  if ("exitCode" in result) {
    write(io, result.hint, "warning");
    return result.continuation ? { kind: "stop", exitCode: result.exitCode } : stay;
  }
  write(io, command.action === "edit" ? "已更新目标。选择继续后执行。" : "已取消目标。", "accent");
  return { kind: "updated", scaffold: result.scaffold, state: { ...state, goal: result.goal } };
}

export async function workMenu(
  ctx: CliContext, io: TuiIo, scaffold: RunScaffold, state: TuiState,
  command: { name: WorkCommand; arg: string },
): Promise<WorkStep> {
  const action = command.name === "/tasks" ? await overview(io, state) : command.name;
  const arg = command.name === action ? command.arg : "";
  switch (action) {
    case "/theme":
      await io.theme?.open(io, arg);
      return stay;
    case "/workflow": {
      const item = await workflowMenu(ctx, io, scaffold, arg);
      if (!item) return stay;
      const intent: WorkIntent = item.learned
        ? { kind: "workflow", nomination: { versionId: item.learned.version, task: item.learned.task } }
        : { kind: "file", name: item.name };
      return { kind: "turn", text: item.prompt, intent };
    }
    case "/continue":
      if (state.workflow && state.workflow.outcome !== "success" || !state.goal) return continueWorkflow(io, state);
      return applyGoal(ctx, io, scaffold, state, await goalMenu(io, state.goal, ""));
    case "/goal": return applyGoal(ctx, io, scaffold, state, await goalMenu(io, state.goal, arg));
    case "/agents": case "/todos": case "/changes":
      await showTaskActivity(io, state.taskActivity, action === "/agents" ? "agents" : action === "/todos" ? "todos" : "changes");
      return stay;
    default: return stay;
  }
}
