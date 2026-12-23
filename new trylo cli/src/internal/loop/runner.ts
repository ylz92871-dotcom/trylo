import type { ReduceInput } from "../domain/input.js";
import { decideIterationEnd } from "../domain/iteration.js";
import { budgetCeiling, callerBudgetSpent } from "./budget-gate.js";
import type { MethodChannelTake } from "./method-channel.js";
import { recordFielding, recordFeedback } from "./method-attribution.js";
import type { ToolGapTake } from "./tool-gap-channel.js";
import { reportBeat, reportToolGapBeat, reportTurnEnd, teachingFor } from "./method-signal.js";
import { emitRaw, nextId } from "./journal-emit.js";
import { prepareIterationRequest, recoverIterationRequest, type PreparedIterationRequest } from "./iteration-request.js";
import { consumeProviderStream } from "./stream.js";
import { isSuccessfulStreamFinish } from "./stream-verdict.js";
import { nextTranscriptSequence } from "./transcript-messages.js";
import { drainPendingInput, promoteGapInput, waitingReasonFor } from "./iteration-gap.js";
import { assembleEngine, buildTurnResult, settleTranscript, type Engine } from "./runner-engine.js";
import { cancellationStanding, followCancellation, type CancelWatch } from "./cancel.js";
import { applyStreamInputs, currentPhase, dispatch, unsettledToolCallCount, views } from "./runner-effects.js";
import { emitCompactionFor, gapHostFor } from "./host-views.js";
import { createToolArgumentNormalizer } from "./tool-boundary.js";
import { flushProgress, flushStreamItems, preserveOpenBlocks } from "./progress.js";
import { applyTurnRepairs } from "./turn-repairs.js";
import { budgetIteration } from "./budget-final-report.js";
import { repeatedTruncation, reportInterruption, reportUnknownSettlement, type IterationPurpose } from "./interruption-report.js";
import { goalBoundary, stopInactiveGoal } from "./goal-boundary.js";
import { prematureStopGuard } from "./premature-stop-guard.js";
import { capturePromptMeasurement, measureNativeRequestIdentity } from "./prompt-measurement.js";
import { recordMainUsage } from "./auxiliary-usage.js";
import { recordPromptInputObservation, observePromptInputSelection } from "./prompt-input-lifecycle.js";
import { capturePersistableInputIdentity } from "./prompt-input-identity.js";
import { type LoopPorts, type RunTurnRequest, type RunTurnResult } from "./runner-contract.js";
import { MAX_RATE_LIMIT_WAITS, MAX_RATE_LIMIT_WAIT_MS, rateLimitWaitMs } from "./rate-limit-recovery.js";
export type { LoopPorts, RunTurnRequest, RunTurnResult } from "./runner-contract.js";

export async function runTurn(ports: LoopPorts, request: RunTurnRequest): Promise<RunTurnResult> {
  const abort = new AbortController();
  // The host — seed messages, transcript, every port defaulted — is assembled
  // out of line; what follows is the turn's phases, in the order they happen.
  const engine = await assembleEngine(ports, request, abort);

  await ports.goal?.checkpoint(0, request.turnId);
  await flushProgress(engine, ports);
  const cancelled = followCancellation(request.cancelSignal, engine);

  await dispatch(engine, ports, {
    type: "start_turn",
    eventId: nextId(engine),
    sessionId: request.sessionId,
    turnId: request.turnId,
    correlationId: request.correlationId,
    text: request.text,
  });
  await runIterations(engine, ports, cancelled);
  await applyTurnRepairs(engine, ports, request, cancelled, runIterations);
  await reportTurnEnd(ports.method, engine.state.turnId, engine.state.terminalReason === "cancelled" ? AbortSignal.abort() : request.cancelSignal);
  // Before the flush, not on the way out: the recorder persists
  // `engine.transcript`, so a cancelled turn's open calls have to be answered in
  // the journal itself and not only in the value this function returns.
  settleTranscript(engine);
  await flushProgress(engine, ports);
  await ports.goal?.checkpoint(engine.usage.totalTokens, engine.state.turnId);

  return buildTurnResult(engine);
}

/**
 * The turn loop. One iteration is one provider stream plus every tool call it
 * produced; the loop — not the provider, not a reducer command — decides
 * whether the turn continues, so nested streams cannot interleave.
 *
 * Both guards below return a boolean rather than acting, so the loop body stays
 * readable as the four questions it asks in order: is the turn over, is it
 * cancelled, is the budget still standing, and what did this iteration settle.
 */
async function runIterations(
  engine: Engine,
  ports: LoopPorts,
  cancelled: CancelWatch,
): Promise<void> {
  for (;;) {
    if (currentPhase(engine) === "terminal") {
      return;
    }

    // `cancellationStanding` reads the phase itself, so this is the same
    // question the guard above asked — plus the two ways a cancel is raised.
    if (cancellationStanding(cancelled, engine)) {
      await dispatch(engine, ports, { type: "cancel", eventId: nextId(engine) });
      return;
    }

    if (await budgetCeiling(engine, ports)) {
      return;
    }

    if (await stopInactiveGoal(engine, ports)) return;

    const iteration = budgetIteration(engine, ports);
    const outcome = await runOneIteration(engine, iteration.ports, cancelled, iteration.purpose);

    if (currentPhase(engine) === "terminal") {
      // The stream ended the turn: nothing settled, so there is no beat.
      return;
    }

    // Checked before the iteration is settled, not after: a turn whose last beat
    // is one tool call away from `completed` must still obey a cancel that
    // arrived while that call was running.
    if (cancellationStanding(cancelled, engine)) {
      await dispatch(engine, ports, { type: "cancel", eventId: nextId(engine) });
      return;
    }

    // Explicit cumulative allowances remain authoritative. A provider's single
    // response limit is handled as continuation, not task completion/failure.
    if (await callerBudgetSpent(engine, ports)) {
      return;
    }

    const rawDecision = await goalBoundary(engine, ports, decideIterationEnd({
      providerFinished: outcome.finished,
      unsettledToolInputCount: engine.state.openToolInputIds.length,
      unsettledToolCallCount: unsettledToolCallCount(engine.state),
      requiresFollowUp: engine.state.requiresFollowUp || outcome.toolResultsProduced === true,
      budgetVerdict: { kind: "within_budget" },
      pendingUserInputCount: drainPendingInput(gapHostFor(engine, ports, views), engine.state.turnId),
    }), iteration.purpose);
    const decision = prematureStopGuard(engine, outcome, rawDecision, iteration.purpose);

    if (cancellationStanding(cancelled, engine)) {
      await dispatch(engine, ports, { type: "cancel", eventId: nextId(engine) });
      return;
    }

    // Reported before the loop decides what comes next, so a card learned on a
    // turn's *last* beat is archived too: archiving never waited for one.
    await reportBeat({
      port: ports.method,
      turnId: engine.state.turnId,
      beat: engine.iterations,
      transcript: engine.transcript,
      tools: iteration.ports.tools,
      take: outcome.method,
      emit: (kind, payload) => emitRaw(engine, kind, payload),
    });
    await reportToolGapBeat({
      port: ports.toolGap,
      turnId: engine.state.turnId,
      beat: engine.iterations,
      transcript: engine.transcript,
      tools: iteration.ports.tools,
      take: outcome.toolGap,
      emit: (kind, payload) => emitRaw(engine, kind, payload),
    });

    if (!(await settleIteration(engine, ports, decision))) {
      return;
    }
  }
}

/** Apply one iteration's decision; true means another iteration follows. */
async function settleIteration(
  engine: Engine,
  ports: LoopPorts,
  decision: ReturnType<typeof decideIterationEnd>,
): Promise<boolean> {
  if (decision.kind === "continue") {
    // The gap: every tool call has settled and the next request is not built
    // yet, so replacing history here cannot race a stream.
    await promoteGapInput(gapHostFor(engine, ports, views));

    // Prepared adapters own the final message/table shape. Their next request
    // applies the same soft threshold after its one frozen preparation read.
    if (ports.provider.prepareRequest === undefined && ports.provider.continuation?.measureRequestIdentity === undefined) await emitCompactionFor(engine, ports);

    return true;
  }

  if (decision.kind === "complete") {
    await dispatch(engine, ports, { type: "turn_complete", eventId: nextId(engine) });
    return false;
  }

  await dispatch(engine, ports, {
    type: "turn_failed",
    eventId: nextId(engine),
    reason: decision.kind === "wait" ? waitingReasonFor(decision.reason) : decision.reason,
  });

  return false;
}

/**
 * Whether the turn continues, and the proposal this beat's channel extracted. */
type IterationOutcome = {
  readonly finished: boolean;
  readonly finishReason?: string;
  readonly toolCallCount: number;
  readonly availableToolCount: number;
  readonly assistantText: string;
  readonly toolResultsProduced?: boolean;
  readonly method: MethodChannelTake | undefined;
  readonly toolGap: ToolGapTake | undefined;
};

function emptyIterationOutcome(): IterationOutcome {
  return { finished: false, toolCallCount: 0, availableToolCount: 0, assistantText: "", method: undefined, toolGap: undefined };
}

/** True when the provider stream reached a terminal `finish`. */
async function runOneIteration(
  engine: Engine,
  ports: LoopPorts,
  cancelled: CancelWatch,
  purpose: IterationPurpose,
  recovery?: PreparedIterationRequest,
  rateLimitWaits = 0,
): Promise<IterationOutcome> {
  await dispatch(engine, ports, { type: "begin_stream", eventId: nextId(engine) });

  if (engine.contextDegradedReason !== undefined && !engine.contextDegradationReported) {
    emitRaw(engine, "observation", {
      degraded: true,
      reason: engine.contextDegradedReason,
    });
    engine.contextDegradationReported = true;
  }

  if (currentPhase(engine) === "terminal") {
    return emptyIterationOutcome();
  }

  engine.iterations += 1;
  // The transcript length the request about to be built will cover; the
  // server's report for it is only comparable to a later basis if the world it
  // measured is recorded beside the number (WP09.1/C35).
  const requestTranscriptLength = engine.transcript.length;
  const teaching = recovery?.teaching ?? await teachingFor(
    ports.method,
    ports.toolGap,
    engine.state.turnId,
    engine.iterations,
    ports.tools, engine.transcript, purpose === "final_report",
  );
  const prepared = recovery ?? await prepareIterationRequest({ engine, ports, purpose, teaching });
  if (prepared === undefined) return emptyIterationOutcome();

  if (cancellationStanding(cancelled, engine)) { await dispatch(engine, ports, { type: "cancel", eventId: nextId(engine) });
    return emptyIterationOutcome(); }

  if (await callerBudgetSpent(engine, ports)) return emptyIterationOutcome();

  const request = prepared.request;
  const requestMeasurement = prepared.requestMeasurement
    ?? capturePromptMeasurement(request, measureNativeRequestIdentity(ports.provider, request),
      capturePersistableInputIdentity(ports.provider, request, engine.compaction.window));

  observePromptInputSelection(engine, prepared.budgetDecision, request);
  const streamedInputs = new Set<string>();
  const observation = await consumeProviderStream({
    port: ports.provider, request,
    signal: engine.abort.signal,
    onWarning: warning => emitRaw(engine, "observation", { component: "provider", degraded: true, code: warning.code, message: warning.message,
      ...(warning.diagnostic === undefined ? {} : { diagnostic: warning.diagnostic }) }),
    startSequence: nextTranscriptSequence(engine.transcript),
    nextEventId: () => nextId(engine),
    // One normalizer per turn, built from the catalog this turn will actually
    // call: the same object decides what the tool is handed and what the
    // transcript records.
    normalizeArguments: createToolArgumentNormalizer(ports.tools),
    onTranscriptItems: async items => { await flushStreamItems(engine, ports.progress, items); },
    onPartial: async partials => { await preserveOpenBlocks(engine, ports.progress, partials); },
    onInput: async input => {
      if (input.type !== "text_delta" && input.type !== "reasoning_delta") return;
      // Stream visible deltas through the canonical reducer immediately. Tool
      // requests remain one scheduling batch until the provider has finished.
      await applyStreamInputs(engine, ports, [input]);
      streamedInputs.add(input.eventId);
      if (currentPhase(engine) === "terminal") engine.abort.abort();
    },
    ...(teaching.channel === undefined ? {} : { channel: teaching.channel }),
    ...(teaching.feedbackChannel === undefined ? {} : { feedbackChannel: teaching.feedbackChannel }),
    ...(teaching.toolGapChannel === undefined ? {} : { toolGapChannel: teaching.toolGapChannel }),
    // A real send is committed at the first `stream_start`, while the stream is
    // still open (audit P1-1): the model has accepted the request the moment start
    // arrives, so a crash mid-stream must not lose an exposure that really happened.
    // This runs ahead of both the cancellation check and the feedback below — a
    // cancel landing *after* start still fielded the slot (F09), and any write
    // failure is a structured degradation on the board side, never a turn failure.
    onStreamStart: () =>
      recordFielding({
        port: ports.method,
        turnId: engine.state.turnId,
        attemptId: engine.state.currentAttemptId,
        beat: engine.iterations,
        slot: teaching.slot,
        sawStreamStart: true,
      }),
  });

  recordPromptInputObservation(engine, observation, requestMeasurement, requestTranscriptLength);
  recordMainUsage(engine, observation.usage);

  for (const item of observation.transcriptItems) {
    engine.transcript = [...engine.transcript, item];
  }

  // Feedback is recorded here, right after the fielding it attributes against and
  // ahead of the cancellation check: it is gated on `sawFinish`, so only a response
  // that actually completed carries a self-report. A cut/cancelled/errored response
  // has `sawFinish === false` and records nothing — feedback stays unknown, never
  // false (F03/F05). A cancel landing *after* finish cannot un-finish this answer.
  await recordFeedback({
    port: ports.method,
    turnId: engine.state.turnId,
    attemptId: engine.state.currentAttemptId,
    beat: engine.iterations,
    finished: observation.sawFinish,
    take: teaching.feedbackChannel?.take(),
    emit: (kind, payload) => emitRaw(engine, kind, payload),
  });

  // A cancellation raised while this stream was open lands here, ahead of the
  // stream's own inputs: an adapter that reports the cut as a transport error
  // rather than a `cancel_ack` must not turn a cancel into a failure. Whatever
  // text the stream produced before the cut is kept — it really was produced.
  if (cancellationStanding(cancelled, engine)) {
    await dispatch(engine, ports, { type: "cancel", eventId: nextId(engine) });
    return emptyIterationOutcome();
  }

  // A rate limit refused before any response bytes is a temporary provider
  // window, not a task failure: wait for the provider's own Retry-After window
  // and resend the same request instead of ending the turn or subagent.
  const rateLimitWait = observation.rateLimitRecovery === undefined || observation.sawStreamStart
    ? undefined : rateLimitWaitMs(observation.rateLimitRecovery, engine.now());
  if (rateLimitWait !== undefined && rateLimitWait <= MAX_RATE_LIMIT_WAIT_MS && rateLimitWaits < MAX_RATE_LIMIT_WAITS) {
    emitRaw(engine, "observation", { component: "provider", reason: "rate_limit_wait", wait_ms: rateLimitWait,
      retry: rateLimitWaits + 1 });
    await engine.providerWait(rateLimitWait, engine.abort.signal);
    if (cancellationStanding(cancelled, engine)) {
      await dispatch(engine, ports, { type: "cancel", eventId: nextId(engine) });
      return emptyIterationOutcome();
    }

    await dispatch(engine, ports, { type: "finish", eventId: nextId(engine), requiresFollowUp: true });
    if (currentPhase(engine) === "terminal") return emptyIterationOutcome();
    const retry = typeof purpose === "object" ? { purpose, ports } : budgetIteration(engine, ports);

    return runOneIteration(engine, retry.ports, cancelled, retry.purpose,
      retry.purpose === purpose ? recovery : undefined, rateLimitWaits + 1);
  }

  // The provider refused the request itself (WP09.3/L06). Before the failure
  // becomes the turn's, compaction may produce a smaller request. Media refusals
  // are classified and reported, never "recovered" by dropping the user's
  // attachment. Another retry requires a measured reduction in the prompt.
  if (
    !observation.sawStreamStart &&
    observation.budgetRejection?.kind === "prompt_too_long" &&
    ports.compaction !== undefined
  ) {
    const recovery = await recoverIterationRequest(engine, ports, prepared);
    if (recovery.kind === "stopped") return emptyIterationOutcome();

    if (recovery.kind === "retry") {
      if (cancellationStanding(cancelled, engine)) {
        await dispatch(engine, ports, { type: "cancel", eventId: nextId(engine) });
        return emptyIterationOutcome();
      }

      // This call stopped without a provider finish. Close that logical stream
      // before another begin_stream; it is neither a successful answer nor a new attempt.
      await dispatch(engine, ports, { type: "finish", eventId: nextId(engine), requiresFollowUp: true });

      if (currentPhase(engine) === "terminal") return emptyIterationOutcome();

      emitRaw(engine, "observation", { component: "provider", reason: "prompt_too_long", recovery: "compaction" });
      const retry = typeof purpose === "object" ? { purpose, ports } : budgetIteration(engine, ports);

      return runOneIteration(engine, retry.ports, cancelled, retry.purpose,
        retry.purpose === purpose ? recovery.prepared : undefined);
    }
  }

  if (!observation.sawStreamStart && observation.budgetRejection?.kind === "media_too_large") {
    emitRaw(engine, "observation", {
      degraded: true,
      component: "provider",
      reason: "media_too_large",
    });
  }

  let finish: ReduceInput | undefined;
  try {
    finish = await applyStreamInputs(engine, ports, observation.inputs.filter(input => !streamedInputs.has(input.eventId)));
  } catch (error) {
    if (purpose !== "work" || !await reportUnknownSettlement(engine, ports, cancelled, error, observation.inputs, runOneIteration)) throw error;
    return emptyIterationOutcome();
  }
  if (finish !== undefined && currentPhase(engine) !== "terminal") {
    await dispatch(engine, ports, finish);
  }

  if (purpose === "work" && repeatedTruncation(engine, finish, observation.transcriptItems)) {
    await reportInterruption(engine, ports, cancelled, "output_continuation_no_progress", runOneIteration);
  }

  const turnItems = engine.transcript.slice(requestTranscriptLength);
  const toolCallCount = turnItems.filter(item => item.kind === "tool_call").length;
  const assistantText = turnItems
    .filter((item): item is Extract<typeof item, { readonly kind: "assistant_text" }> => item.kind === "assistant_text")
    .map(item => item.text)
    .join("");
  if (toolCallCount > 0) {
    engine.prematureStopRecoveries = 0;
    delete engine.lastPrematureStopFingerprint;
  }

  return {
    finished: finish?.type === "finish" && isSuccessfulStreamFinish(finish.reason),
    ...(finish?.type === "finish" ? { finishReason: finish.reason } : {}),
    toolCallCount,
    availableToolCount: request.tools.length,
    assistantText,
    toolResultsProduced: turnItems.some(item => item.kind === "tool_result"),
    method: teaching.channel?.take(),
    toolGap: teaching.toolGapChannel?.take(),
  };
}
