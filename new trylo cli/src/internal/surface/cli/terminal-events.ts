import type { CliRunResult, CliStreamEvent } from "../../protocol/cli-stream.js";
import type { CliSink } from "./render.js";
import { memberPhase, terminalCompact, terminalWarning } from "./terminal-event-text.js";
import { foldToolOutput } from "./tool-output.js";
import { durationText } from "./tui/text.js";
import { actionLabel, outcomeOf } from "./tui/tool-view.js";
import { waitingAfterResult } from "./tui/waiting.js";
import { terminalPaint, workflowTerminal, type DisplayContext } from "./workflow-terminal.js";

type Terminal = ReturnType<typeof workflowTerminal>;
type Member = Extract<CliStreamEvent, { type: "subagent" }>;
type ToolResult = Extract<CliStreamEvent, { type: "tool_result" }>;

export function terminalNotice(ctx: DisplayContext, message: string): string {
  const view = workflowTerminal(ctx);
  view.line(`警告 · ${message}`, "warning");
  return view.text();
}

function toolResult(view: Terminal, event: ToolResult): void {
  const outcome = outcomeOf(event);
  const duration = event.durationMs === undefined ? "" : ` · ${durationText(event.durationMs)}`;
  view.line(`${outcome.text} · ${event.toolCallId}${duration}${event.truncated ? " · 输出已截断" : ""}`, outcome.tone);
  const reason = event.message?.split("\n").find(row => row.trim().length > 0);
  if (reason !== undefined) view.line(reason, "warning");

  // A successful request records the wait. Its opening tool call alone cannot.
  const waiting = waitingAfterResult(undefined, { ...event, name: event.name ?? "" }, undefined);
  if (waiting?.kind === "question" && waiting.requestId !== undefined) {
    view.line(`? 等待你回答 · ${waiting.requestId}`, "accent");
    for (const row of event.output.trim().split("\n").slice(1)) view.line(`  ${row}`, "output");
    return;
  }
  if (waiting?.kind === "plan") view.line("? 等待计划审批", "accent");
  for (const row of foldToolOutput(event.output, n => `… 另有 ${n} 行`)) view.line(`  ${row}`, "output");
}

/** Member observations may contain private prompts. Retain only the last public lifecycle fact per member. */
function memberTimeline() {
  const members = new Map<string, { label: string; phase: string; round: number; ended: boolean }>();
  return (view: Terminal, event: Member): boolean => {
    const prior = members.get(event.id);
    if (prior?.ended || (event.round !== undefined && event.round < (prior?.round ?? 0))) return false;

    const label = event.displayName ?? prior?.label ?? event.id;
    const phase = event.parked ? "已暂存" : memberPhase[event.status];
    members.set(event.id, { label, phase, round: event.round ?? prior?.round ?? 0, ended: event.kind === "end" });
    if (prior?.phase === phase && prior.label === label) return false;

    const tone = event.parked ? "muted" : event.status === "failed" ? "danger"
      : event.status === "waiting" ? "warning" : event.status === "done" ? "success" : "tool";
    view.field("成员", `${label} · ${phase}`, tone);
    return true;
  };
}

function settlement(view: Terminal, result: CliRunResult, learned: boolean): void {
  // The learned workflow's own snapshot determines its outcome, independently of this model turn.
  const label = {
    completed: learned ? "回合结束" : "已完成", failed: "执行失败", cancelled: "已取消", unknown: "结果未知",
  }[result.status];
  const tone = result.status === "completed" ? (learned ? "muted" : "success")
    : result.status === "failed" ? "danger" : "warning";
  const reason = result.status !== "completed" && result.finishReason && result.finishReason !== result.status
    ? ` · ${result.finishReason}` : "";
  view.line(`${label}${reason} · ${result.iterations} 次迭代 · ${durationText(result.durationMs)}`, tone);

  const usage = result.usage;
  const cost = result.costUsd === undefined ? "" : ` · ${result.costUsd} USD`;
  const partial = result.auxiliaryUsageStatus === "partial" ? " · 用量不完整" : "";
  view.line(`输入 ${usage.inputTokens} · 输出 ${usage.outputTokens} · 共 ${usage.totalTokens} tokens${cost}${partial}`, partial ? "warning" : "muted");
}

/** One text-mode run. The normal projection still owns every byte of the answer. */
export function terminalTextSink(
  ctx: DisplayContext,
  sink: CliSink,
  workflow: { readonly name?: string | undefined; readonly learned?: boolean } = {},
): CliSink {
  const member = memberTimeline();
  const paint = terminalPaint(ctx);

  return {
    stdout: sink.stdout,
    stderr: sink.stderr,
    textDiagnostic(event) {
      const view = workflowTerminal(ctx, paint);
      switch (event.type) {
        case "run_start":
          if (workflow.name !== undefined) view.line(`▍ 工作流 · ${workflow.name} · 运行中`, "accent");
          else if (!workflow.learned) view.line(`▍ Trylo · ${event.providerId}/${event.model} · 运行中`, "accent");
          view.field("会话", `${event.sessionId} · ${event.turnId}`, "muted");
          break;
        case "reasoning_start":
          view.line(event.redacted ? "思考中 · 内容已隐藏" : "思考中", "muted");
          break;
        case "reasoning_delta":
          for (const text of event.text.split("\n")) view.line(text, "reasoning");
          break;
        case "tool_use": {
          const label = actionLabel(event.name);
          const title = label === event.name ? label : `${label} · ${event.name}`;
          view.field("工具", `${title} · ${event.toolCallId}`, "tool");
          break;
        }
        case "tool_result":
          toolResult(view, event);
          break;
        case "subagent":
          if (!member(view, event)) return "";
          break;
        case "compact":
          view.line(terminalCompact(event), event.status === "failed" ? "warning" : "muted");
          break;
        case "warning":
          view.line(terminalWarning(event), "warning");
          break;
        case "usage":
          // Intermediate counters can be cumulative. Only the final receipt has the whole turn.
          return "";
        case "run_result":
          settlement(view, event, workflow.learned === true);
          break;
        default: return undefined;
      }
      return view.text();
    },
  };
}
