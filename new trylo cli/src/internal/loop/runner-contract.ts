import type { ProfilePort } from "../contract/profile.js";
import type { Message } from "../contract/execution.js";
import type { VerificationStatus } from "../contract/execution.js";
import type { ReduceInput } from "../domain/input.js";
import type { IterationBudget, UsagePricing } from "../domain/iteration.js";
import type { ExecutionState } from "../domain/state.js";
import type { CompactRecordDraft, CompactWindow } from "../ports/compaction.js";
import type { PermissionPort } from "../ports/permission.js";
import type { ProviderMessage, ProviderPort, ProviderUsage, SystemPromptDirective } from "../ports/provider.js";
import type { SessionRecord } from "../ports/session.js";
import type { ToolPort, ToolSandbox } from "../ports/tools.js";
import type { Envelope, JsonObject } from "../protocol/envelope.js";
import type { Transcript } from "../protocol/transcript.js";
import type { CompactionWiring } from "./compact-boundary.js";
import type { DoomLoopTracker } from "./doom-loop.js";
import type { MethodLearningPort } from "./method-port.js";
import type { ToolGapPort } from "./tool-gap-port.js";
import type { EnvelopeSink } from "./journal-emit.js";
import type { PermissionGrantCache } from "./permission-grants.js";
import type { CheckpointWiring } from "./checkpoint-gate.js";
import type { AddressedUserInput } from "../domain/input-queue.js";
import type { TurnDiffSnapshot } from "./runner-engine.js";
import type { ExecutionProgressPort } from "../ports/execution-progress.js";
import type { ExecPolicyGuard } from "./tool-admission.js";
import type { ParentUsageAccounting } from "./auxiliary-usage.js";
import type { PromptInputCheckpoint } from "../ports/prompt-input.js";
import type { PromptInputCheckpointRecovery } from "./prompt-input-records.js";

export type LoopPorts = {
  readonly goal?: import("../ports/goal.js").GoalExecutionPort;
  /** A host-configured command policy participates in the same admission owner. */
  readonly execPolicy?: ExecPolicyGuard;
  /** Awaited durable facts before effects; absent preserves the library path. */
  readonly progress?: ExecutionProgressPort;
  readonly provider: ProviderPort;
  readonly tools: ToolPort;
  readonly permission: PermissionPort;
  readonly profile: ProfilePort;
  /**
   * Absent means nothing may mutate the workspace: approval-needing calls stop
   * at the sandbox step before any question is asked.
   */
  readonly sandbox?: ToolSandbox;
  /** Injected so a host can carry remembered decisions across turns. */
  readonly grants?: PermissionGrantCache;
  readonly doom?: DoomLoopTracker;
  /**
   * Absent means the transcript goes whole. Present means the iteration gap —
   * tools settled, next request not built — may replace it with one window.
   */
  readonly compaction?: CompactionWiring;
  /**
   * Absent means the method subsystem never ticks: no beat reported, no slot
   * compiled, no text held back, every request byte for byte the un-wired one.
   */
  readonly method?: MethodLearningPort;
  /**
   * Absent means the tool-gap awareness layer never ticks: no self-report
   * prompt, no second stripper, no beat observation. Independent of `method`
   * because it is a different subsystem (P05 tool learning §2 source ③).
   */
  readonly toolGap?: ToolGapPort;
  /**
   * Mid-run messages from the person driving the turn; absent means never.
   *
   * Called with the id of the turn that is asking, because the loop is the only
   * party that knows which turn is asking: a host holding words typed for a
   * turn that has already ended must be able to answer "nothing for you" rather
   * than hand them to whoever came next (WP08.1). The loop still filters what
   * comes back — the same two halves as the reducer's `turning` boundary, so the
   * guarantee survives a host that answers loosely.
   */
  readonly pendingInput?: (turnId: string) => ReadonlyArray<AddressedUserInput>;
  /** Absent means a write runs with no undo. Present is one snapshot a turn. */
  readonly checkpoint?: CheckpointWiring;
};

export type RunTurnRequest = {
  readonly sessionId: string;
  readonly turnId: string;
  readonly correlationId: string;
  readonly text: string;
  readonly model?: string;
  readonly budget?: IterationBudget;
  /**
   * The pricing pair the caller resolved for this run (WP09.3/L07). Present,
   * every stream's usage is priced into the engine's accumulated cost, which
   * a `maxCostUsd` budget ceiling reads. Absent — every caller that predates
   * the dollar budget — means usage is not priced and the ceiling cannot fire.
   */
  readonly pricing?: UsagePricing;
  readonly cancelAfter?: "streaming";
  /**
   * A cancellation the caller can raise while the turn is in flight
   * (WP `2026-09-16-WP-传统CLI-交付面收尾波` D3). Aborting it is a *state
   * transition*, not an exception: the loop applies the same `cancel` input a
   * reducer decision would, so the turn ends `cancelled` and the journal holds
   * `user_cancel`. Absent — every caller that has nobody to interrupt it —
   * means the turn cannot be stopped from outside, exactly as it was before
   * this field existed.
   */
  readonly cancelSignal?: AbortSignal;
  /**
   * Milliseconds since the epoch, for envelope timestamps. The host owns the
   * clock and lends it here; absent — every caller that has none, including
   * every hermetic test — stamps the fixed epoch, so a run without a clock is
   * deterministic rather than wall-clocked.
   */
  readonly now?: () => number;
  /**
   * Abortable wait between a provider rate-limit recovery hint and the retry
   * of the same request. Absent waits on a real timer; hermetic tests inject a
   * recorder so lifecycle tests never race wall time.
   */
  readonly providerWait?: (ms: number, signal: AbortSignal) => Promise<void>;
  /**
   * An observer of this turn's journal (WP D1). Present, it is called once
   * per envelope in emit order; absent — every caller before this field
   * existed — means the turn runs exactly as it did without it. It is an
   * observer only: its return value is ignored, a throw is swallowed and
   * reported as a degradation, and it has no way to end or steer the turn.
   */
  readonly onEnvelope?: EnvelopeSink;
  readonly retryOnce?: boolean;
  readonly verifyAfter?: Exclude<VerificationStatus, "unset">;
  /**
   * Transcript reloaded from a durable session: the messages sent to the
   * provider are rebuilt from this, not from UI text.
   */
  readonly resumedTranscript?: Transcript;
  /**
   * The window a durable session projects under. Without it a resume replays
   * the text a stored window already replaced.
   */
  readonly resumedWindow?: CompactWindow;
  /** The journal a resume was loaded from: its windows are already live. */
  readonly resumedRecords?: ReadonlyArray<SessionRecord>;
  /**
   * Canonical messages the caller has already decided this turn must carry —
   * the project's own engineering rules and the real platform, in WP-CLI-B1
   * terms. They are assembled by the CLI host and enter the request through the
   * one existing seam (`contextFromProfile.assemble`), so the loop still knows
   * nothing about where they came from.
   *
   * Absent — every caller that predates this field, which is every hermetic test
   * — means the turn carries exactly the messages it always did. They are not
   * transcript items: a resume rebuilds its own history from the journal, and
   * re-reading whatever the host said last turn would be a second, drifting
   * source for the same rules.
   */
  readonly callerMessages?: ReadonlyArray<Message>;
  /** Immutable delegated background, included in the same estimate and hard
   * context gate as seeds/history. It cannot be silently dropped by compaction. */
  readonly backgroundMessages?: ReadonlyArray<ProviderMessage>;
  /**
   * A caller-supplied system prompt (`--system-prompt` replace or
   * `--append-system-prompt` append). Absent — every caller that predates
   * this field — means the seeds are exactly the ones the un-wired path
   * assembles.
   */
  readonly systemPrompt?: SystemPromptDirective;
  /**
   * Text appended as a system message after the seeds. Applied after
   * `systemPrompt`, so the two flags compose in legacy order.
   */
  readonly systemPromptAppend?: string;
  /**
   * JSON Schema the final answer must satisfy (`--output-schema`). Absent
   * means the provider decides its own shape, exactly as before this field
   * existed.
   */
  readonly responseSchema?: JsonObject;
  /**
   * Consecutive cap on automatic continuations injected by `prematureStopGuard`
   * when a response stops with `finishReason="stop"` and zero tool calls while
   * unfinished signals exist. Defaults to `DEFAULT_MAX_PREMATURE_STOP_CONTINUATIONS` (3).
   */
  readonly maxPrematureStopContinuations?: number;
};

export type RunTurnResult = ParentUsageAccounting & {
  readonly state: ExecutionState;
  readonly envelopes: readonly Envelope[];
  readonly checksums: readonly string[];
  readonly issuedKeys: readonly string[];
  readonly committedKeys: readonly string[];
  readonly inputs: readonly ReduceInput[];
  readonly transcript: Transcript;
  readonly usage: ProviderUsage;
  readonly iterations: number;
  /** Last proven main request, persisted only beside its matching stream_end. */
  readonly promptInputCheckpoint?: PromptInputCheckpoint;
  readonly promptInputRecovery?: Extract<PromptInputCheckpointRecovery, { readonly kind: "unavailable" }>;
  /** Windows stored this turn, oldest first; the loop writes no journal itself. */
  readonly compactions: readonly CompactRecordDraft[];
  /** Derived decision numbering for mapping compact bounds onto durable records. */
  readonly compactionSourceRecords?: ReadonlyArray<SessionRecord>;
  readonly promptView: CompactWindow | undefined;
  /** The turn's net file diff (WP11/C20), aggregated live from committed outcomes. */
  readonly turnDiff: TurnDiffSnapshot;
  /**
   * Messages the turn took from its inbox and never delivered: accepted, and
   * then orphaned by a turn that ended before it could promote them (WP08.3).
   *
   * Empty on every turn that consumed what it took — which is every turn that
   * predates this field. Non-empty is a fact the surface must act on: restore
   * the text into the composer, or offer it to the next turn. Returning them is
   * the only thing that makes "accepted, then never answered" visible instead
   * of something the engine quietly garbage-collects.
   */
  readonly unconsumedInput: ReadonlyArray<AddressedUserInput>;
};
