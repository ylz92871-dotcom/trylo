import type { CliStreamEvent } from "../../../protocol/cli-stream.js";
import type { WorkflowStreamEvent } from "../../../protocol/workflow-stream.js";
import type { GoalRecord } from "../../../domain/goal.js";
import { taskActivityAfter, type TaskActivity } from "./task-activity.js";
import { milestoneLines } from "./event-milestones.js";
import { terminalCompact, terminalWarning } from "../terminal-event-text.js";

export { MAX_TOOL_OUTPUT_LINES } from "../tool-output.js";

import { DEFAULT_WIDTH } from "./frame.js";
import { replyLines } from "./markdown.js";
import { toolRequestLine, toolResultLines } from "./tool-view.js";
import { panelLinesFor, waitingAfterResult, type WaitingReason } from "./waiting.js";

/**
 * The TUI's frame state, and the one reducer that fills it.
 *
 * This module is pure: an event goes in, a new state comes out, nothing here
 * writes to a terminal. The frame renderer (`frame.ts`) is a second pure
 * function over this state, so the whole rendering half of the TUI is
 * testable without any IO — which is the shape the work package asks for
 * (contract #1: same input, same output).
 *
 * The state is fed by the existing surface event stream (`CliStreamEvent`)
 * and by nothing else. The status bar may show session facts and the tool
 * calls the events themselves opened and closed; it never predicts what the
 * loop is doing (contract #5: read the events, do not guess).
 */

export type TuiTone =
  | "user"
  | "assistant"
  | "reasoning"
  | "tool"
  | "success"
  | "danger"
  /** What a tool printed, quoted under its call. Not the model's words. */
  | "output"
  /**
   * A line a tool printed that says what it added. Recognised from the line's
   * own `+`, so a tool that writes a unified diff gets coloured without a
   * protocol change — the data was always in the text.
   */
  | "added"
  /** The other half of a diff: what the tool took away. */
  | "removed"
  | "warning"
  | "system"
  /** A heading or other emphasis the answer itself asked for (WP23.1). */
  | "strong"
  /** A blockquote row: the model quoting, marked in the text and dimmed. */
  | "quote";

/**
 * How much thinking stays on screen once it is finished.
 *
 * Thinking streams in so a person can see it happening, but a turn that
 * reasons for two hundred lines pushes their own question off the top — and
 * the reasoning was scaffolding, not answer. It is folded at `reasoning_end`
 * rather than as it arrives: the point of showing it at all is that it is
 * visibly happening, and a block that never appears has not done that.
 *
 * The whole thing stays in the journal and in `stream-json`.
 */
export const MAX_REASONING_LINES = 4;
const KEPT_REASONING_LINES = 2;

export type TuiLine = {
  readonly tone: TuiTone;
  readonly text: string;
  readonly startsReply?: true;
  readonly milestone?: "workflow" | "goal" | "agent" | "notice";
  readonly preview?: "visible" | "folded";
  /** Pair only the request and result headers still in the live region. */
  readonly tool?: { readonly kind: "request"; readonly id: string }
    | { readonly kind: "result"; readonly id: string; readonly label: string;
      readonly target: string; readonly summary: string; readonly elapsed: string };
};

/** Facts fixed when the session opens. Rendered as-is, never invented. */
export type TuiFacts = {
  readonly workspaceRoot?: string;
  readonly permissionMode?: string;
  readonly sessionId: string;
  readonly providerId: string;
  readonly model: string;
  readonly maxIterations: number | undefined;
  /**
   * The context ceiling this run resolves to, when one is known.
   *
   * Optional because not every provider declares a window; without it a
   * context percentage would be a number invented from a number somebody
   * guessed, and the bar has a rule about that.
   */
  readonly contextTokenLimit: number | undefined;
};

export type TuiUsage = {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
};

/** A tool result kept for the `/details` panel. */
export type ToolResultEntry = {
  readonly target?: string;
  readonly outcome?: string;
  readonly elapsed?: string;
  readonly toolCallId: string;
  readonly name: string;
  readonly status: string;
  readonly message: string | undefined;
  readonly output: string;
  readonly truncated: boolean;
};

/** A tool call in flight: its name and the arguments it was opened with. */
export type ToolCallFact = {
  readonly name: string;
  readonly input: import("../../../protocol/envelope.js").JsonObject | undefined;
};

/** An assistant message being streamed in, not yet closed by `message_end`. */
type PendingMessage = {
  readonly text: string;
};

export type TuiState = {
  readonly taskActivity?: TaskActivity | undefined;
  readonly workflow?: WorkflowStreamEvent | undefined;
  readonly goal?: GoalRecord | undefined;
  readonly fileWorkflow?: { readonly name: string; readonly status: "running" | "failed" | "completed" | "cancelled" | "unknown" } | undefined;
  readonly pendingInputCount?: number;
  readonly facts: TuiFacts;
  /** True between `run_start` and `run_result` of the latest turn. */
  readonly running: boolean;
  readonly compacting?: boolean;
  readonly lines: ReadonlyArray<TuiLine>;
  /**
   * Tool calls opened by `tool_use` and not yet closed by `tool_result`, with
   * the arguments they were opened with — the question panel is drawn from the
   * *call*, not from re-parsing a result's prose.
   */
  readonly toolsInFlight: ReadonlyMap<string, ToolCallFact>;
  /** Iteration count of the last finished turn, from its `run_result`. */
  readonly iterations: number | undefined;
  /** Wall-clock length of the last finished turn, from its `run_result`. */
  readonly durationMs: number | undefined;
  readonly usage: TuiUsage | undefined;
  readonly lastStatus: string | undefined;
  readonly pending: PendingMessage | undefined;
  /**
   * The open reasoning block: where it started and how many rows it has drawn.
   * Present only while it is open, so a folded block is folded exactly once.
   */
  readonly reasoning?: { readonly from: number; readonly rows: number; readonly redacted: boolean } | undefined;
  /** Tool results received this session, newest last, for `/details`. */
  readonly toolResults: ReadonlyArray<ToolResultEntry>;
  /** Why the shell is waiting, when an event has said so (WP23.3). */
  readonly waiting: WaitingReason | undefined;
};

export function emptyTuiState(facts: TuiFacts): TuiState {
  return {
    facts,
    running: false,
    lines: [],
    toolsInFlight: new Map<string, ToolCallFact>(),
    iterations: undefined,
    durationMs: undefined,
    usage: undefined,
    lastStatus: undefined,
    pending: undefined,
    reasoning: undefined,
    toolResults: [],
    waiting: undefined,
  };
}

export function pushUserLine(state: TuiState, text: string): TuiState {
  return appendLines(state, [{ tone: "user", text }]);
}

export function pushSystemLine(state: TuiState, text: string): TuiState {
  return appendLines(state, [{ tone: "system", text }]);
}

function appendLines(state: TuiState, added: ReadonlyArray<TuiLine>): TuiState {
  return { ...state, lines: [...state.lines, ...added] };
}

function lineOf(tone: TuiTone, text: string): TuiLine {
  return { tone, text };
}

/** Multi-line text becomes one rendered line per source line. */
function textLines(tone: TuiTone, text: string): ReadonlyArray<TuiLine> {
  return text.split("\n").map((part) => lineOf(tone, part));
}

export function reduceTuiEvent(
  state: TuiState,
  event: CliStreamEvent,
  columns: number = DEFAULT_WIDTH,
): TuiState {
  const milestones = milestoneLines(state, event);
  if (milestones.length) state = appendLines(state, milestones);
  const call = event.type === "tool_result" ? state.toolsInFlight.get(event.toolCallId) : undefined;
  const taskActivity = taskActivityAfter(state.taskActivity, event, call);
  const changedTodos = taskActivity?.todos !== state.taskActivity?.todos;
  if (taskActivity !== state.taskActivity) state = { ...state, taskActivity };
  switch (event.type) {
    case "goal_state":
      return { ...state, goal: event.goal };
    case "workflow_state":
      return event.sessionId === state.facts.sessionId ? { ...state, workflow: event } : state;
    case "compact":
      return appendLines({ ...state, compacting: event.status === "started" }, [{
        milestone: "notice", tone: event.status === "failed" ? "danger" : "system", text: terminalCompact(event),
      }]);
    case "run_start":
      return {
        ...state,
        running: true,
        compacting: false,
        reasoning: undefined,
        toolsInFlight: new Map<string, ToolCallFact>(),
        pending: undefined,
        lastStatus: undefined,
        // A question or a plan outlives the turn that asked for it (an async
        // question is *designed* to); only a tool wait is tied to one turn.
        waiting: state.waiting?.kind === "tool" ? undefined : state.waiting,
      };
    case "message_start":
      return { ...state, pending: { text: "" } };
    case "message_delta":
      return {
        ...state,
        pending: { text: (state.pending?.text ?? "") + event.text },
      };
    case "message_end":
      return closeMessage(state, columns);
    case "reasoning_start":
      return { ...state, reasoning: { from: state.lines.length, rows: 0, redacted: event.redacted } };
    case "reasoning_delta":
      return reasoningDelta(state, event.text);
    case "reasoning_end":
      return foldReasoning(state);
    case "tool_use":
      return withInFlight(
        appendLines(state, [toolRequestLine(event)]),
        event.toolCallId,
        { name: event.name, input: event.input },
      );
    case "tool_result": {
      const entry: ToolResultEntry = {
        toolCallId: event.toolCallId,
        name: call?.name ?? event.name ?? "?",
        status: event.status,
        message: event.message,
        output: event.output,
        truncated: event.truncated,
      };
      const panel = panelLinesFor(entry, call);
      const managed = (state.goal && entry.name === "update_goal") || (state.workflow && entry.name === "workflow_record_step");
      const rows = toolResultLines(event, entry.name, call?.input, panel, Boolean(managed), changedTodos ? taskActivity?.todos : undefined);
      const header = rows[0]?.tool;
      const details = header?.kind === "result"
        ? { ...entry, target: header.target, outcome: header.label, elapsed: header.elapsed } : entry;
      const closed = withoutInFlight(appendLines(state, rows), event.toolCallId);

      return {
        ...closed,
        toolResults: [...state.toolResults, details],
        waiting: waitingAfterResult(closed.waiting, entry, call),
      };
    }
    case "warning":
      return appendLines(state, [{ milestone: "notice", tone: "warning", text: terminalWarning(event) }]);
    case "usage":
      return { ...state, usage: event.usage };
    case "run_result":
      state = foldReasoning(state);
      return {
        ...state,
        ...(state.fileWorkflow?.status === "running" ? { fileWorkflow: { ...state.fileWorkflow, status: event.status } } : {}),
        running: false,
        compacting: false,
        iterations: event.iterations,
        durationMs: event.durationMs,
        lastStatus: event.status,
        usage: event.usage,
        toolsInFlight: new Map<string, ToolCallFact>(),
        pending: undefined,
        waiting: state.waiting?.kind === "tool" ? undefined : state.waiting,
      };
    default:
      return state;
  }
}

/**
 * Close an open reasoning block, folding it if it grew past the limit.
 *
 * Called unconditionally at `reasoning_end`; when no block is open (`undefined`
 * reasoning) this is a no-op, which is the case for a turn that never reasoned
 * and for a block that was already folded.
 */
function foldReasoning(state: TuiState): TuiState {
  const open = state.reasoning;
  if (open === undefined || open.rows <= MAX_REASONING_LINES) {
    return { ...state, reasoning: undefined };
  }

  const hidden = open.rows - KEPT_REASONING_LINES;
  let seen = 0;
  const kept = state.lines.slice(open.from).flatMap(line => {
    if (line.tone !== "reasoning" || ++seen <= KEPT_REASONING_LINES) return [line];
    return seen === KEPT_REASONING_LINES + 1 ? [lineOf("reasoning", `… 已折叠 ${hidden} 行`)] : [];
  });

  return {
    ...state,
    lines: [
      ...state.lines.slice(0, open.from),
      ...kept,
    ],
    reasoning: undefined,
  };
}

/** Deltas can be one token long. Only real source newlines start another row. */
function reasoningDelta(state: TuiState, text: string): TuiState {
  const open = state.reasoning ?? { from: state.lines.length, rows: 0, redacted: false };
  if (open.redacted || !text) return state;
  const last = state.lines.at(-1);
  const merge = open.rows > 0 && last?.tone === "reasoning";
  const lines = merge ? state.lines.slice(0, -1) : state.lines;
  const added = textLines("reasoning", (merge ? last.text : "") + text);
  return { ...state, lines: [...lines, ...added], reasoning: { ...open, rows: open.rows + added.length - Number(merge) } };
}

function closeMessage(state: TuiState, columns: number): TuiState {
  const text = state.pending?.text ?? "";
  return { ...appendLines(state, replyLines(text, columns)), pending: undefined };
}

function withInFlight(state: TuiState, id: string, fact: ToolCallFact): TuiState {
  const tools = new Map(state.toolsInFlight);
  tools.set(id, fact);
  const names = [...tools.values()].map((tool) => tool.name);
  return { ...state, toolsInFlight: tools, waiting: { kind: "tool", names } };
}

function withoutInFlight(state: TuiState, id: string): TuiState {
  const tools = new Map(state.toolsInFlight);

  tools.delete(id);
  const names = [...tools.values()].map((tool) => tool.name);

  return {
    ...state,
    toolsInFlight: tools,
    waiting: names.length > 0 ? { kind: "tool", names } : undefined,
  };
}
