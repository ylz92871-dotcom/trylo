import { displayWidth } from "./columns.js";
import type { TuiState } from "./state.js";
import { durationText, fitText, projectName, singleLine } from "./text.js";
import { workflowRunLabel } from "../workflow-terminal-run.js";

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export function spinnerOf(tick: number): string {
  return SPINNER[tick % SPINNER.length] ?? SPINNER[0] ?? "";
}

/** The composer receives display facts only. Neither transcripts nor actions belong here. */
export type StatusSource = Pick<TuiState,
  "facts" | "waiting" | "running" | "pendingInputCount" | "lastStatus" | "durationMs" | "usage"
  | "workflow" | "fileWorkflow" | "goal" | "taskActivity"
> & Partial<Pick<TuiState, "reasoning" | "pending" | "compacting">>;

function phaseText(state: StatusSource): string {
  const wait = state.waiting;
  if (wait?.kind === "tool") return "等待工具 " + wait.names.map(singleLine).join(", ");
  if (wait?.kind === "question") return "等待回答" + (wait.requestId ? " · " + singleLine(wait.requestId) : "");
  if (wait?.kind === "plan") return "等待计划审批";
  if (state.running && state.compacting) return "压缩上下文";
  if (state.running && state.reasoning) return "思考中";
  if (state.running && state.pending) return "生成回复";
  if (state.running) return "运行中";

  if (state.lastStatus === "completed" && state.workflow && !state.fileWorkflow) {
    return workflowRunLabel(state.workflow.state, state.workflow.outcome);
  }

  switch (state.lastStatus) {
    case undefined: return "就绪";
    case "completed": return "已完成";
    case "cancelled": return "已取消";
    case "failed": return "执行失败";
    case "unknown": return "结果未知";
    default: return singleLine(state.lastStatus);
  }
}

export function modeLabel(mode: string | undefined): string {
  switch (mode) {
    case "confirm": return "逐项确认";
    case "auto-edit": return "自动编辑";
    case "read-only": return "只读";
    default: return singleLine(mode ?? "");
  }
}

function compact(count: number): string {
  if (count < 1000) return String(count);
  return (count / 1000).toFixed(count < 100000 ? 1 : 0) + "k";
}

function metrics(state: StatusSource): string[] {
  const { durationMs, usage, facts } = state;
  const parts: string[] = [];

  if (!state.running && durationMs !== undefined) {
    parts.push(durationText(durationMs));
  }
  if (usage !== undefined && usage.totalTokens > 0) {
    const limit = facts.contextTokenLimit;
    if (limit !== undefined && limit > 0) {
      const percent = Math.min(100, Math.round(usage.inputTokens / limit * 100));
      parts.push("上下文 " + percent + "%");
    }
    parts.push("↑" + compact(usage.inputTokens) + " ↓" + compact(usage.outputTokens));
  }
  return parts;
}

/** Drop whole optional fields, without sacrificing the wait reason or the model. */
export function fittingFields(fields: readonly string[], columns: number, separator = "  "): string {
  let result = "";
  for (const field of fields) {
    if (field === "") continue;
    const next = result === "" ? field : result + separator + field;
    if (displayWidth(next) <= columns) result = next;
  }
  return result;
}

export function statusFields(state: StatusSource, tick = 0) {
  const { facts, pendingInputCount } = state;
  const spinner = state.running ? spinnerOf(tick) + " " : "";
  const queue = pendingInputCount ? "排队 " + pendingInputCount + " · " : "";

  return {
    phase: spinner + queue + phaseText(state),
    mode: modeLabel(facts.permissionMode),
    project: facts.workspaceRoot === undefined ? "" : projectName(facts.workspaceRoot),
    provider: singleLine(facts.providerId),
    model: singleLine(facts.model),
    metrics: metrics(state),
  };
}

/** Single-row fallback for terminals without a keyboard composer. */
export function statusBar(state: StatusSource, columns: number, tick = 0): string {
  const { phase, model, provider, mode, project, metrics } = statusFields(state, tick);
  const remaining = columns - displayWidth(phase) - 3;
  if (remaining <= 0) return fitText(phase, columns);

  const identity = provider + "/" + model;
  const label = displayWidth(identity) <= remaining ? identity : fitText(model, remaining);
  return fittingFields([phase, label, project, mode, ...metrics], columns, " · ");
}
