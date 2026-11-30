import type { Envelope } from "../../protocol/envelope.js";
import type { CliStreamEvent, CliUsage } from "../../protocol/cli-stream.js";
import { isSummaryRequestUsage, readSummaryAuthorReport, type SummaryAuthorReport } from "../../ports/compaction.js";
import { isNativeContinuationDiagnostic } from "../../ports/provider.js";
import { projectFileMutations } from "./file-mutation-projection.js";
import { isSubagentBudgetSnapshot } from "../../protocol/subagent-budget.js";
import { isSubagentToolActivity } from "../../protocol/subagent-activity.js";
import { isSubagentObservation } from "../../protocol/subagent-observation.js";
import { isSelectedPromptBudgetObservation } from "../../protocol/prompt-budget-observation.js";
import { isSubagentDelivery } from "../../protocol/subagent-handoff.js";
import { projectRoutingReceipt } from "../../protocol/routing-receipt.js";
import { generatedMediaArtifacts } from "../../protocol/generated-media.js";
import { createPublicToolResultReader, PublicToolResultError } from "../../protocol/public-tool-result.js";
import { text, objectValue, failureReason, terminalDiagnostic } from "./terminal-diagnostic.js";

/**
 * The envelope -> CLI event translator, kept as one bounded state machine.
 *
 * A turn arrives as a stream of envelopes and leaves as a stream of CLI events.
 * Those two facts have been true in two different places: `projection.ts`
 * computed the whole sequence after the turn ended, and anything incremental
 * would have had to re-derive it. This module is the single derivation, so an
 * incremental consumer and the end-of-run projection cannot drift apart — the
 * incremental one simply receives each event earlier.
 *
 * State holds open blocks and in-flight tool facts, cleared on settlement.
 * Nothing here may look ahead, which is why the sequence is
 * identical whether it is drained at the end or pushed envelope by envelope.
 * Fields that genuinely need the whole turn (`run_result.lastMessage`,
 * cumulative usage) stay in `projection.ts` and are emitted once, at the end.
 */

export type StreamTranslator = {
  /** Zero or more events for one envelope, in the order they must be emitted. */
  push(envelope: Envelope): ReadonlyArray<CliStreamEvent>;
  /** Closes whatever is still open. Safe to call more than once. */
  finish(): ReadonlyArray<CliStreamEvent>;
};

function usageFrom(payload: Record<string, unknown>): CliUsage {
  const input = typeof payload.inputTokens === "number" ? payload.inputTokens : 0;
  const output = typeof payload.outputTokens === "number" ? payload.outputTokens : 0;
  const total = typeof payload.totalTokens === "number" ? payload.totalTokens : input + output;
  return { inputTokens: input, outputTokens: output, totalTokens: total };
}

/** Open blocks and author metadata awaiting an actual window outcome. */
type BlockState = {
  messageOpen: boolean;
  /** Undefined when closed; otherwise the privacy state of the open block. */
  reasoningRedacted: boolean | undefined;
  summaryAuthor: SummaryAuthorReport | undefined;
  readonly tools: Map<string, { readonly name: string; readonly timestamp: number }>;
  readonly unknownToolResults: Map<string, { readonly code: string; readonly message: string }>;
};

function projectToolResult(state: BlockState, envelope: Envelope): CliStreamEvent {
  const toolCallId = text(envelope.payload, "toolCallId");
  const started = state.tools.get(toolCallId);

  state.tools.delete(toolCallId);
  const name = text(envelope.payload, "name") || started?.name || "";
  const code = text(envelope.payload, "code");
  const reason = failureReason(envelope.payload);
  const elapsed = started === undefined ? undefined : Date.parse(envelope.timestamp) - started.timestamp;
  const fileChanges = envelope.payload.status === "succeeded" ? projectFileMutations(name, envelope.payload.value) : undefined;
  const routing = projectRoutingReceipt(name, envelope.payload.value);
  const generatedMedia = envelope.payload.status === "succeeded" && ["image_generate", "video_get_result"].includes(name)
    ? generatedMediaArtifacts(envelope.payload.value) : undefined;

  return {
    type: "tool_result", toolCallId,
    status: text(envelope.payload, "status"),
    output: text(envelope.payload, "output"),
    truncated: envelope.payload.truncated === true,
    ...(generatedMedia === undefined ? {} : { generatedMedia }),
    ...(reason === "" ? {} : { message: reason }),
    ...(name === "" ? {} : { name }),
    ...(code === "" ? {} : { code }),
    ...(fileChanges === undefined ? {} : { fileChanges }),
    ...(routing === undefined ? {} : { routing }),
    ...(elapsed === undefined || !Number.isFinite(elapsed) ? {} : { durationMs: Math.max(0, elapsed) }),
  };
}

/** Execution and its reducer publish the same unknown outcome in two facts.
 * Settle the observed call once; other components and conflicting diagnostics
 * remain warnings. This changes presentation, never the durable effect fence. */
function projectUnknownToolObservation(state: BlockState, envelope: Envelope, events: CliStreamEvent[]): boolean {
  const payload = envelope.payload;
  const toolCallId = text(payload, "toolCallId");
  if (payload.status !== "unknown" || toolCallId === ""
    || (payload.component !== undefined && payload.component !== "tool_execute")) return false;

  const code = text(payload, "code"), message = text(payload, "message");
  const previous = state.unknownToolResults.get(toolCallId);
  if (previous !== undefined) return previous.code === code && previous.message === message;
  if (!state.tools.has(toolCallId)) return false;

  state.unknownToolResults.set(toolCallId, { code, message });
  events.push(projectToolResult(state, envelope));
  return true;
}

function takeSummaryAuthor(state: BlockState): { readonly summaryAuthor?: SummaryAuthorReport } {
  const report = state.summaryAuthor;
  state.summaryAuthor = undefined;
  return report === undefined ? {} : { summaryAuthor: report };
}

function closeBlocks(state: BlockState, events: CliStreamEvent[], which: "message" | "reasoning" | "all"): void {
  if ((which === "reasoning" || which === "all") && state.reasoningRedacted !== undefined) {
    events.push({ type: "reasoning_end" });
    state.reasoningRedacted = undefined;
  }
  if ((which === "message" || which === "all") && state.messageOpen) {
    events.push({ type: "message_end" });
    state.messageOpen = false;
  }
}

/**
 * Payloads are not uniform: only a few carry `code`, while most carry
 * `component` plus a `reason`. Reading only `code` made nearly every
 * degradation fall back to the envelope kind, so the user saw the word
 * "observation" and nothing else — a warning that names no speaker and no
 * cause. The ladder names the component when nothing more specific exists, and
 * only ever degrades to the kind.
 */
function warningFor(payload: Record<string, unknown>, kind: string): CliStreamEvent {
  const code = text(payload, "code") || text(payload, "component") || kind;
  const permissionMessages: Readonly<Record<string, string>> = {
    invalid_arguments: "工具参数无效，原调用未执行。请更正参数后重试。",
    permission_user_denied: "You declined this call; it did not run.",
    permission_policy_denied: "The current permission policy refuses this call; it did not run.",
    permission_remembered_denial: "This tool is disabled for the session; revoke that decision to ask again.",
    permission_input_closed: "Approval input closed before a decision; the command did not run.",
    permission_user_cancelled: "You cancelled approval and the current turn; the command did not run.",
  };
  const diagnostic = payload["diagnostic"];

  return {
    type: "warning",
    code,
    message: text(payload, "message") || permissionMessages[code] || text(payload, "reason") || text(payload, "decision"),
    // Only a diagnosis this build can validate travels further. An unknown
    // shape is dropped rather than half-rendered, and `code`/`message` still
    // carry the warning.
    ...(isNativeContinuationDiagnostic(diagnostic) ? { diagnostic } : {}),
  };
}

function translateInto(state: BlockState, envelope: Envelope, events: CliStreamEvent[]): void {
  switch (envelope.kind) {
    case "text":
      closeBlocks(state, events, "reasoning");
      if (!state.messageOpen) {
        events.push({ type: "message_start" });
        state.messageOpen = true;
      }
      events.push({ type: "message_delta", text: text(envelope.payload, "text") });
      break;
    case "thinking": {
      closeBlocks(state, events, "message");
      const redacted = envelope.payload.redacted === true;

      // A consumer learns privacy at reasoning_start, so a change needs a new
      // block rather than inheriting the preceding summary's visibility.
      if (state.reasoningRedacted !== redacted) {
        closeBlocks(state, events, "reasoning");
        events.push({ type: "reasoning_start", redacted });
        state.reasoningRedacted = redacted;
      }

      // Privacy applies to wire bytes as well as to the Desktop presentation.
      if (!redacted) events.push({ type: "reasoning_delta", text: text(envelope.payload, "text") });

      break;
    }
    case "tool_use":
      closeBlocks(state, events, "all");
      state.tools.set(text(envelope.payload, "toolCallId"), {
        name: text(envelope.payload, "name"), timestamp: Date.parse(envelope.timestamp),
      });
      events.push({
        type: "tool_use",
        toolCallId: text(envelope.payload, "toolCallId"),
        name: text(envelope.payload, "name"),
        ...(objectValue(envelope.payload.arguments)
          ? { input: envelope.payload.arguments } : {}),
      });
      break;
    case "tool_result": {
      // A failure's reason lives in `message` (and its `code`), never in
      // `output` — `output` is the tool's own text and only a success has one.
      // Projecting `output` alone is why a failed call used to render as
      // `<- <id> failed` with nothing after it, and why the person watching had
      // no way to tell which tool broke or what to do about it.
      events.push(projectToolResult(state, envelope));
      break;
    }
    case "usage":
      events.push({ type: "usage", usage: usageFrom(envelope.payload) });
      break;
    case "subagent_spawn":
    case "subagent_update":
    case "subagent_end": {
      const payload = envelope.payload;
      if (payload.checkpointPart !== undefined) break;

      const id = text(payload, "subagentId");
      if (id === "") break;

      const kind = envelope.kind === "subagent_spawn" ? "spawn" : envelope.kind === "subagent_end" ? "end" : "update";
      const rawStatus = text(payload, "status");
      const status = kind === "spawn" ? "running" : rawStatus === "completed" ? "done"
        : rawStatus === "cancelled" ? "cancelled" : rawStatus === "waiting" ? "waiting"
        : rawStatus === "running" ? "running" : "failed";

      events.push({ type: "subagent", kind, id, status,
        ...(typeof payload.teamRunId === "string" ? { teamRunId: payload.teamRunId } : {}),
        ...(typeof payload.memberId === "string" ? { memberId: payload.memberId } : {}),
        ...(isSubagentToolActivity(payload.activity) ? { activity: payload.activity } : {}),
        ...(isSubagentObservation(payload.observation) ? { observation: payload.observation } : {}),
        ...(kind === "update" && isSubagentDelivery(payload.delivery) && payload.delivery.round === payload.round ? { delivery: payload.delivery } : {}),
        ...(kind === "spawn" ? { agentType: text(payload, "agentType") || text(payload, "name") || "subagent" }
          : typeof payload.agentType === "string" ? { agentType: payload.agentType } : {}),
        ...(typeof payload.prompt === "string" ? { prompt: payload.prompt } : {}),
        ...(typeof payload.result === "string" ? { result: payload.result } : {}),
        ...(typeof payload.error === "string" ? { error: payload.error } : {}),
        ...(typeof payload.round === "number" ? { round: payload.round } : {}),
        ...(typeof payload.canReceiveInput === "boolean" ? { canReceiveInput: payload.canReceiveInput } : {}),
        ...(typeof payload.displayName === "string" ? { displayName: payload.displayName } : {}),
        ...(typeof payload.taskId === "string" ? { taskId: payload.taskId } : {}),
        ...(typeof payload.resumedFrom === "string" ? { resumedFrom: payload.resumedFrom } : {}),
        ...(typeof payload.parked === "boolean" ? { parked: payload.parked } : {}),
        ...(isSubagentBudgetSnapshot(payload.budget) ? { budget: payload.budget } : {}),
      });
      break;
    }
    case "compact":
      events.push({ type: "compact", status: "completed", reason: "auto",
        ...(typeof envelope.payload.tokensBefore === "number" ? { tokensBefore: envelope.payload.tokensBefore } : {}),
        ...(typeof envelope.payload.tokensAfter === "number" ? { tokensAfter: envelope.payload.tokensAfter } : {}),
        ...takeSummaryAuthor(state) });
      break;
    case "observation":
      if (projectUnknownToolObservation(state, envelope, events)) break;
      // Valid auxiliary bills are shown in terminal accounting, not warnings.
      if (text(envelope.payload, "component") === "auxiliary_usage" && isSummaryRequestUsage(envelope.payload)) break;
      // A selected prompt basis is ordinary journal evidence, not a warning or bill.
      if (isSelectedPromptBudgetObservation(envelope)) break;
      if (text(envelope.payload, "component") === "compaction") {
        const status = text(envelope.payload, "status");
        if (status === "started") state.summaryAuthor = undefined;
        else {
          const report = readSummaryAuthorReport(envelope.payload.author, envelope.payload.reason);
          if (report !== undefined) {
            state.summaryAuthor = report;
            break;
          }
          if (envelope.payload.author !== undefined && envelope.payload.degraded !== true) break;
        }

        events.push({ type: "compact", status: status === "started" ? "started" : "failed",
          reason: text(envelope.payload, "reason") || "auto",
          ...(typeof envelope.payload.tokensBefore === "number" ? { tokensBefore: envelope.payload.tokensBefore } : {}),
          ...takeSummaryAuthor(state) });
        break;
      }
      // Remembering a successful approval is a fact, not a warning.
      if (text(envelope.payload, "component") === "permission_grant") break;
      // A successful pre-write snapshot is journal evidence, not a warning.
      // Failed snapshots keep their real error code and remain visible.
      if (text(envelope.payload, "component") === "checkpoint"
        && text(envelope.payload, "status") === "ok") break;
      if (Object.keys(envelope.payload).length === 0) break;
      events.push(warningFor(envelope.payload, envelope.kind));
      break;
    case "error":
      events.push(warningFor(envelope.payload, envelope.kind));
      break;
    case "terminal": {
      closeBlocks(state, events, "all");
      const diagnostic = terminalDiagnostic(envelope.payload);
      if (diagnostic !== undefined) {
        events.push(diagnostic);
      }
      break;
    }
    default:
      break;
  }
}

export function createStreamTranslator(): StreamTranslator {
  let state: BlockState | undefined = { messageOpen: false, reasoningRedacted: undefined, summaryAuthor: undefined,
    tools: new Map(), unknownToolResults: new Map() };
  const publicResults = createPublicToolResultReader();
  let terminalSeen = false;

  return {
    push(envelope: Envelope): ReadonlyArray<CliStreamEvent> {
      if (state === undefined) return [];

      if (terminalSeen && !envelope.kind.startsWith("subagent_")) return [];

      let resolved;

      try { resolved = publicResults.push(envelope); }
      catch (error) {
        if (!(error instanceof PublicToolResultError)) throw error;
        publicResults.close();
        return [{ type: "warning", code: error.code, message: "The original public tool result could not be reassembled; no complete result was delivered." }];
      }

      if (resolved.kind === "part") return [];

      const events: CliStreamEvent[] = [];

      translateInto(state, resolved.value, events);

      if (envelope.kind === "terminal") terminalSeen = true;

      return events;
    },

    finish(): ReadonlyArray<CliStreamEvent> {
      if (state === undefined) return [];
      const events: CliStreamEvent[] = [];
      closeBlocks(state, events, "all");
      publicResults.close();
      state = undefined;
      return events;
    },
  };
}

/**
 * The whole sequence for a finished turn. This is the batch shape of the same
 * derivation, and it is the one `projection.ts` uses.
 */
export function projectEnvelopeSequence(
  envelopes: ReadonlyArray<Envelope>,
): ReadonlyArray<CliStreamEvent> {
  const translator = createStreamTranslator();
  const events: CliStreamEvent[] = [];

  for (const envelope of envelopes) {
    events.push(...translator.push(envelope));
  }

  events.push(...translator.finish());

  return events;
}
