import type { ToolExecutionFact } from "./opportunity.js";
import type { ToolGapBeatObservation } from "./port.js";

/** The existing report channel may carry a one-beat suggestion. The directory
 * is visibility only: a visible tool can be refused by the permission service. */
export type RecoveryCue = {
  readonly nextBeat: number;
  readonly tool: string;
  readonly toolCallId: string;
  readonly kind: "arguments" | "failure" | "repeated";
};

export function recoveryCue(report: ToolGapBeatObservation, executions: readonly ToolExecutionFact[], prior?: RecoveryCue): RecoveryCue | undefined {
  const current = executions.at(-1);
  if (current?.execution !== "tool_error" || current.inputHash === undefined
    || report.executions?.at(-1)?.toolCallId !== current.toolCallId) return undefined;

  // Denials also project to tool_error. Only an unambiguous, known error on
  // the same beat and argument fingerprint supports an actionable suggestion.
  const fingerprint = current.inputHash.slice(0, 16);
  const failures = report.failures.filter(entry => entry.tool === current.tool && entry.fingerprint === fingerprint);
  if (failures.length !== 1) return undefined;

  const base = { nextBeat: report.beat + 1, tool: current.tool, toolCallId: current.toolCallId };
  const code = failures[0]?.code;
  if (code === "invalid_arguments") return { ...base, kind: "arguments" };
  if (code !== "candidate_tool_error") return undefined;

  // The same arguments can fail at a different step. Only the observable
  // diagnostic can be compared here, not an underlying cause.
  const previous = executions.at(-2);
  const repeated = prior?.nextBeat === report.beat && prior.kind !== "arguments" && previous?.toolCallId === prior.toolCallId
    && previous.toolCallId !== current.toolCallId && previous.tool === current.tool
    && current.versionId !== undefined && previous.versionId === current.versionId
    && previous.inputHash === current.inputHash && current.outputHash !== undefined && previous.outputHash === current.outputHash;
  return { ...base, kind: repeated ? "repeated" : "failure" };
}

export function recoveryAdvice(cue: RecoveryCue | undefined, beat: number, names: readonly string[]): string | undefined {
  if (cue === undefined || cue.nextBeat !== beat || !names.includes(cue.tool)) return undefined;
  if (cue.kind === "arguments") return "先对照当前工具的参数要求修正输入，避免照原样重试。";

  const reason = cue.kind === "repeated" ? "相同输入再次返回相同错误信息，请改变处理方式。" : "刚才的工具调用报错。";
  const alternative = names.some(name => name !== cue.tool) ? "若当前工具不适用，优先考虑已获准且合适的替代工具。" : "";
  return reason + "先核对错误原因和已有结果，避免原样重复或重复写入。" + alternative;
}
