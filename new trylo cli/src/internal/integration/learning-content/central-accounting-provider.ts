import type { ProviderEvent, ProviderPort, ProviderRequest, ProviderUsage } from "../../ports/provider.js";
import { emptyUsage, mergeUsage } from "../../ports/provider.js";
import type { CentralLearningAllowance } from "../../learning/control/coordination-contract.js";
import { centralAccountingSpent } from "../../learning/control/central-accounting-state.js";
import { sameCentralAccountingOwner } from "../../learning/control/central-accounting-parse.js";
import { learningUsageSettlement, type LearningUsageBoundary } from "../../learning/control/usage-settlement.js";
import type { CentralAccountingFundingPort } from "./central-accounting-funding.js";

type Options = {
  readonly funding: CentralAccountingFundingPort;
  readonly allowance: CentralLearningAllowance;
  readonly maxOutputTokens: number;
  readonly newId: () => string;
  readonly onAdmission: () => void;
  readonly onRefusal: (reason: string, boundary: "local_admission" | "provider_result") => void;
};

type HeldCall = { readonly reservationId: string; readonly maxTokens: number; readonly maxOutputTokens: number };
type Admission = { readonly ok: true; readonly call: HeldCall } | { readonly ok: false; readonly reason: string };

/** Meter the coordinator and any of its forks against the original root before transport. */
export function centralAccountingProvider(options: Options): (provider: ProviderPort) => ProviderPort {
  let previousAdmission: Promise<void> = Promise.resolve();
  const admit = (provider: ProviderPort, request: ProviderRequest, signal: AbortSignal) => {
    // Distinct provider forks share the action allowance. The Board independently
    // admits the shared root against other processes at its current prefix.
    const admission = previousAdmission.then(() => reserve(options, provider, request, signal));
    previousAdmission = admission.then(() => undefined, () => undefined);
    return admission;
  };
  const wrap = (provider: ProviderPort): ProviderPort => ({ ...provider,
    ...(provider.inputBindingDigest === undefined ? {} : { inputBindingDigest: provider.inputBindingDigest.bind(provider) }),
    ...(provider.prepareRequest === undefined ? {} : { prepareRequest: provider.prepareRequest.bind(provider) }),
    ...(provider.fork === undefined ? {} : { fork: (messages, forkOptions) => wrap(provider.fork!(messages, forkOptions)) }),

    async *stream(request, signal) {
      if (signal.aborted) {
        yield { type: "cancel_ack" };
        return;
      }

      const admission = await admit(provider, request, signal);
      if (!admission.ok) {
        if (signal.aborted) yield { type: "cancel_ack" };
        else yield refusal(options, admission.reason, "before_headers");
        return;
      }

      options.onAdmission();
      yield* account(provider, request, signal, options, admission.call);
    },
  });
  return wrap;
}

async function reserve(options: Options, provider: ProviderPort, request: ProviderRequest, signal: AbortSignal): Promise<Admission> {
  if (signal.aborted) return unavailable("learning_aborted");
  const current = await options.funding.inspect();
  if (!current.ok) return current;

  const { allowance } = options;
  const { budget, available } = current.projection;
  const spent = centralAccountingSpent((budget.accounting ?? []).filter(row => sameCentralAccountingOwner(row.owner, current.owner)));
  if (Math.min(available.calls, allowance.maxCalls - spent.calls, available.steps, allowance.maxSteps - spent.steps) < 1) {
    return unavailable("learning_budget_exhausted");
  }

  // This request has already passed the task/continuation wrappers. Count the
  // tool definitions and results as well as the ordinary messages.
  const { messages, tools, systemPrompt, systemPromptAppend, responseSchema, responseFormat } = request;
  const prompt = JSON.stringify({ messages, tools, systemPrompt, systemPromptAppend, responseSchema, responseFormat });
  if (prompt.length > allowance.maxPromptChars) return unavailable("central_coordination_prompt_capacity");
  const overhead = provider.continuation?.estimateOverheadTokens?.(messages) ?? 0;
  if (!Number.isSafeInteger(overhead) || overhead < 0) return unavailable("central_coordination_quote_invalid");

  const inputReserve = new TextEncoder().encode(prompt).length + overhead + 512;
  const remaining = Math.min(available.tokens, allowance.maxTokens - spent.tokens);
  const maxOutputTokens = Math.min(request.maxOutputTokens ?? options.maxOutputTokens, options.maxOutputTokens, remaining - inputReserve);
  if (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 1) return unavailable("learning_budget_exhausted");
  if (signal.aborted) return unavailable("learning_aborted");

  const reservationId = options.newId(), maxTokens = inputReserve + maxOutputTokens;
  const reserved = await options.funding.reserve({ reservationId, maxTokens });
  if (!reserved.ok) return reserved;
  return reserved.status === "reserved" ? { ok: true, call: { reservationId, maxTokens, maxOutputTokens } }
    : unavailable("central_coordination_reservation_already_used");
}

const unavailable = (reason: string) => ({ ok: false as const, reason });

function refusal(options: Options, reason: string, phase: "before_headers" | "after_stream_started"): ProviderEvent {
  options.onRefusal(reason, phase === "before_headers" ? "local_admission" : "provider_result");
  return { type: "error", class: reason === "learning_budget_exhausted" ? "quota" : "protocol", retryable: false, phase, message: reason };
}

async function* account(provider: ProviderPort, request: ProviderRequest, signal: AbortSignal,
  options: Options, call: HeldCall): AsyncIterable<ProviderEvent> {
  let usage = emptyUsage(), reported = false;
  let boundary: LearningUsageBoundary = { kind: "pending" };
  let finish: Extract<ProviderEvent, { type: "finish" }> | undefined;
  let settlement: ReturnType<CentralAccountingFundingPort["settle"]> | undefined;
  const observed = () => reported ? { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens,
    totalTokens: usage.totalTokens, ...(request.model.length <= 200 ? { model: request.model } : {}) } : undefined;
  const settle = () => settlement ??= options.funding.settle({ reservationId: call.reservationId,
    usage: learningUsageSettlement(boundary, observed()) });

  try {
    if (signal.aborted) {
      // Cancellation won before the provider was invoked. This zero is observed locally.
      reported = true;
      boundary = { kind: "complete" };
      await settle();
      yield { type: "cancel_ack" };
      return;
    }

    for await (const event of provider.stream({ ...request, maxOutputTokens: call.maxOutputTokens }, signal)) {
      if (event.type === "usage") {
        if (!validUsage(event.usage)) throw new Error("central_coordination_usage_invalid");
        usage = mergeUsage(usage, event.usage);
        if (!validUsage(usage)) throw new Error("central_coordination_usage_invalid");
        reported = true;
        if (usage.totalTokens > call.maxTokens) {
          boundary = { kind: "overrun" };
          const saved = await settle();
          yield refusal(options, saved.ok ? "central_coordination_token_overrun" : saved.reason, "after_stream_started");
          return;
        }
      }

      if (signal.aborted || event.type === "cancel_ack" || event.type === "error") {
        const cancelled = signal.aborted || event.type === "cancel_ack";
        boundary = { kind: "unknown", reason: cancelled ? "cancelled" : "provider_stream_failed" };
        const saved = await settle();
        if (!saved.ok) yield refusal(options, saved.reason, "after_stream_started");
        else yield cancelled ? { type: "cancel_ack" } : event;
        return;
      }

      if (event.type === "warning" && event.code === "stream_finish_tail_timeout") {
        boundary = { kind: "unknown", reason: "provider_usage_tail_incomplete" };
      }
      if (event.type === "finish") {
        if (finish !== undefined) throw new Error("central_coordination_duplicate_finish");
        finish = event;
        if (event.reason === "error") boundary = { kind: "unknown", reason: "provider_stream_failed" };
        continue;
      }

      if (finish !== undefined && event.type !== "usage" && event.type !== "warning") throw new Error("central_coordination_post_finish_event");
      yield event;
    }
    if (signal.aborted) boundary = { kind: "unknown", reason: "cancelled" };
    else if (finish !== undefined && boundary.kind === "pending") boundary = { kind: "complete" };

    // Consumers may return immediately at finish. Commit the actual usage tail
    // before forwarding the terminal, including tool-call and length finishes.
    const saved = await settle();
    if (!saved.ok) yield refusal(options, saved.reason, "after_stream_started");
    else if (signal.aborted) yield { type: "cancel_ack" };
    else if (finish !== undefined) yield finish;
  } finally {
    if (settlement === undefined && signal.aborted) boundary = { kind: "unknown", reason: "cancelled" };
    const saved = await settle();
    if (!saved.ok) options.onRefusal(saved.reason, "provider_result");
  }
}

function validUsage(usage: ProviderUsage): boolean {
  return (usage.mode === "snapshot" || usage.mode === "delta") && [usage.inputTokens, usage.outputTokens, usage.totalTokens,
    usage.cacheReadTokens, usage.cacheWriteTokens, usage.reasoningTokens].every(value => Number.isSafeInteger(value) && value >= 0)
    && usage.totalTokens >= usage.inputTokens + usage.outputTokens;
}
