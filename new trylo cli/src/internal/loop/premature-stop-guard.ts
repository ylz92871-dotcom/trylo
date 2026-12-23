import type { IterationDecision } from "../domain/iteration.js";
import type { Transcript, TranscriptItem } from "../protocol/transcript.js";
import { emitRaw } from "./journal-emit.js";
import type { IterationPurpose } from "./report-instructions.js";
import type { Engine } from "./runner-engine.js";
import { nextTranscriptSequence } from "./transcript-messages.js";

/**
 * Default consecutive-stop circuit breaker for bounded continuation when a
 * model announces its next step and emits `finishReason="stop"` with zero tool
 * calls. Callers may override via `RunTurnRequest.maxPrematureStopContinuations`.
 */
export const DEFAULT_MAX_PREMATURE_STOP_CONTINUATIONS = 3;

export type PrematureStopOutcome = {
  readonly finished: boolean;
  readonly finishReason?: string;
  readonly toolCallCount: number;
  readonly availableToolCount: number;
  readonly assistantText: string;
};

type UnfinishedSignal =
  | "next_step_announcement"
  | "unfinished_plan_or_todo"
  | "unresolved_tool_error";

const CLARIFICATION_OR_BLOCK_RE =
  /(?:[?？]\s*$|请问|请确认|请提供|需要您(?:确认|提供|选择|授权|协助)|是否需要|无法继续|受阻于|blocked\s+by|please\s+(?:confirm|clarify|provide|let\s+me\s+know)|could\s+you\s+(?:confirm|clarify))/i;

const EXPLICIT_EXECUTION_BLOCK_RE =
  /(?:^|\n)\s*(?:blocked|blocker)\s*[:：]|(?:^|[.!?]\s+)(?:i|we)\s+(?:(?:am|are)\s+unable\s+to|cannot|can't)\s+(?:continue|proceed)\b|(?:我|我们)(?:目前|现在)?(?:无法|不能)执行(?:后续步骤|下一步)/iu;

const FINAL_DELIVERY_RE =
  /(?:^(?:已完成|全部完成|交付总结|总结如下|任务完成|已生成|验证通过|完成汇总)|(?:交付物|输出文件|测试结果|验证结论)\s*[:：]|^(?:all\s+done|completed\s+successfully|final\s+summary|deliverables)\b)/im;

const IMMEDIATE_ACTION_RE =
  /^(?:(?:(?:接下来|下一步|随后|现在)[，,：:\s]*(?:我|我们)(?:会|将|要)?|我(?:先|将|去|继续)(?:去|继续)?|让我先|继续)\s*(?:去|先|继续)?\s*(?:检查|查看|读取|修改|编辑|运行|测试|执行|验证|修复|清理|生成|分析|排查|确认|实现|创建|写入|重跑|构建|编译|打包|导出|整理)|(?:(?:next|now)\s*[,]?\s*)?(?:i(?:'ll|\s+will)|let\s+me|i\s+am\s+going\s+to)\s+(?:now\s+)?(?:check|inspect|read|run|verify|fix|update|create|edit|build|compile|export|look\s+at)\b)[^\n。！？?!]*[。.!…：:]?$/iu;

function lastStatement(text: string): string {
  const lines = text.trimEnd().split(/\r?\n/);
  const line = lines.at(-1)?.trim() ?? "";
  if (/^[>“"'`~]/u.test(line)) return "";

  // A code sample can end with a sentence that resembles a tool announcement.
  if (lines.filter(value => /^\s*(?:```|~~~)/.test(value)).length % 2 !== 0) return "";
  // Presentation marks do not change the intent of the whole sentence.
  const statement = line.replace(/^(?:[-*+]|\d+[.)])\s+/u, "")
    .replace(/^(\*\*|__|\*|_)(.+)\1$/u, "$2").trim();
  return statement.split(/[。！？](?=\s*\S)|[.!?]\s+(?=\S)/u).at(-1)?.trim() ?? "";
}

function normalizeFingerprint(text: string): string {
  return text.trim().replace(/\s+/g, " ").toLowerCase();
}

export function hasClarificationOrBlockRequest(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0) return false;
  // Trailing line or short clarifying message takes precedence so legitimate user prompts never loop.
  const lines = trimmed.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const tail = lines.slice(-2).join("\n");
  return CLARIFICATION_OR_BLOCK_RE.test(tail) || EXPLICIT_EXECUTION_BLOCK_RE.test(tail);
}

export function hasNextStepAnnouncement(text: string): boolean {
  return IMMEDIATE_ACTION_RE.test(lastStatement(text));
}

export function hasFinalDeliverySummary(text: string): boolean {
  return FINAL_DELIVERY_RE.test(text.trim()) && !hasNextStepAnnouncement(text);
}

function hasOpenItemsInList(value: unknown, statusField: string): boolean {
  if (!Array.isArray(value) || value.length === 0) return false;
  return value.some((entry) => {
    if (typeof entry !== "object" || entry === null) return false;
    const status = (entry as Record<string, unknown>)[statusField];
    return status === "pending" || status === "in_progress";
  });
}

/** Only tasks explicitly created or updated in this user turn are owned work.
 * Listing unrelated persisted tasks must not turn a question into execution. */
function hasOpenPersistentTask(transcript: Transcript): boolean {
  const results = new Map<string, Extract<TranscriptItem, { kind: "tool_result" }>>();
  const statuses = new Map<string, string>();
  for (const item of transcript) {
    if (item.kind === "user") { results.clear(); statuses.clear(); }
    if (item.kind === "tool_result" && item.outcome === "succeeded") results.set(item.toolCallId, item);
  }
  for (const item of transcript) {
    if (item.kind === "user") statuses.clear();
    if (item.kind !== "tool_call") continue;
    const result = results.get(item.toolCallId);
    if (result === undefined || result.name !== item.name) continue;

    if (item.name === "task_create") {
      const id = /^Task #(\d+) created:/.exec(result.output)?.[1];
      if (id !== undefined) statuses.set(id, "pending");
    }
    if (item.name === "task_update") {
      const { taskId, status } = item.arguments;
      if (typeof taskId === "string" && typeof status === "string") statuses.set(taskId, status);
    }
  }
  return [...statuses.values()].some(status => status === "pending" || status === "in_progress");
}

export function detectUnclosedPlanOrTodo(transcript: Transcript): boolean {
  const confirmed = new Set<string>();
  const settledLists = new Set<string>();
  for (let i = transcript.length - 1; i >= 0; i -= 1) {
    const item: TranscriptItem = transcript[i]!;
    if (item.kind === "user") break;
    if (item.kind === "tool_result" && item.outcome === "succeeded") confirmed.add(item.toolCallId);
    if (item.kind !== "tool_call" || !confirmed.has(item.toolCallId)) continue;

    const field = item.name === "todo_write" ? "todos" : item.name === "update_plan" ? "plan" : undefined;
    if (field === undefined || settledLists.has(field)) continue;

    settledLists.add(field);
    if (hasOpenItemsInList(item.arguments[field], "status")) return true;
  }
  return hasOpenPersistentTask(transcript);
}

export function detectUnresolvedToolError(transcript: Transcript): boolean {
  for (let i = transcript.length - 1; i >= 0; i -= 1) {
    const item: TranscriptItem = transcript[i]!;
    if (item.kind === "user") return false;
    if (item.kind === "tool_result") {
      return item.outcome === "failed";
    }
  }
  return false;
}

const ERROR_RECOVERY_INTENT_RE =
  /(?:换个|重试|重新尝试|绕过|改用|排查一下|再试|切换(?:到|成)|try\s+(?:another|again)|switch(?:ing)?\s+(?:to|approach)|retry|workaround|investigate|check\s+why)/i;

const LIMITATION_REPORT_RE =
  /(?:\bdid\s+not\s+run\b|\bnot\s+executed\b|\bwas\s+not\s+executed\b|\bis\s+recorded\b|未执行|并未执行|无法执行|已记录)/i;

function detectUnfinishedSignal(transcript: Transcript, assistantText: string): UnfinishedSignal | undefined {
  const trimmed = assistantText.trim();
  if (hasClarificationOrBlockRequest(trimmed)) return undefined;

  if (hasNextStepAnnouncement(trimmed)) {
    return "next_step_announcement";
  }
  if (detectUnclosedPlanOrTodo(transcript)) {
    return "unfinished_plan_or_todo";
  }
  if (LIMITATION_REPORT_RE.test(lastStatement(trimmed))) {
    return undefined;
  }
  if (hasFinalDeliverySummary(trimmed)) return undefined;
  if (detectUnresolvedToolError(transcript) && ERROR_RECOVERY_INTENT_RE.test(trimmed)) {
    return "unresolved_tool_error";
  }
  return undefined;
}

function continuationPromptFor(signal: UnfinishedSignal): string {
  const hint = signal === "unresolved_tool_error"
    ? "The previous tool call failed and remains unresolved."
    : signal === "unfinished_plan_or_todo"
      ? "Open plan/todo steps remain pending or in progress."
      : "Your previous message announced a next action without emitting a tool call.";
  return `${hint} Do not stop on a prose announcement: immediately invoke the next tool call required to finish the task, or if the task is genuinely complete or blocked on user input, state the final deliverable or ask a clear question.`;
}

/**
 * Turn-controller guard preventing premature `completed` termination when a
 * stream ends with `finishReason="stop"` and zero tool calls despite clear
 * signals of unfinished work. Leaves `decideIterationEnd` pure.
 */
export function prematureStopGuard(
  engine: Engine,
  outcome: PrematureStopOutcome,
  decision: IterationDecision,
  purpose: IterationPurpose,
): IterationDecision {
  if (
    decision.kind !== "complete" ||
    purpose !== "work" ||
    !outcome.finished ||
    outcome.finishReason !== "stop" ||
    outcome.availableToolCount === 0 ||
    outcome.toolCallCount > 0
  ) {
    return decision;
  }

  const signal = detectUnfinishedSignal(engine.transcript, outcome.assistantText);
  if (signal === undefined) {
    return decision;
  }

  const fingerprint = normalizeFingerprint(outcome.assistantText);
  const configuredLimit = engine.maxPrematureStopContinuations;
  const limit = configuredLimit !== undefined && Number.isSafeInteger(configuredLimit)
    ? Math.max(0, configuredLimit)
    : DEFAULT_MAX_PREMATURE_STOP_CONTINUATIONS;

  if (fingerprint.length > 0 && fingerprint === engine.lastPrematureStopFingerprint) {
    emitRaw(engine, "observation", {
      component: "loop",
      code: "premature_stop_breaker_tripped",
      breaker: "duplicate_stop",
      signal,
      recoveries: engine.prematureStopRecoveries,
    });
    return { kind: "fail", reason: "provider_error" };
  }

  if (engine.prematureStopRecoveries >= limit) {
    emitRaw(engine, "observation", {
      component: "loop",
      code: "premature_stop_breaker_tripped",
      breaker: "max_auto_continuations",
      signal,
      recoveries: engine.prematureStopRecoveries,
      limit,
    });
    return { kind: "fail", reason: "provider_error" };
  }

  engine.prematureStopRecoveries += 1;
  engine.lastPrematureStopFingerprint = fingerprint;
  engine.transcript = [
    ...engine.transcript,
    {
      kind: "system",
      sequence: nextTranscriptSequence(engine.transcript),
      text: continuationPromptFor(signal),
    },
  ];

  emitRaw(engine, "observation", {
    component: "loop",
    code: "premature_stop_recovered",
    signal,
    attempt: engine.prematureStopRecoveries,
    maxAutoContinuations: limit,
  });

  return { kind: "continue", reason: "premature_stop_recovered" };
}
