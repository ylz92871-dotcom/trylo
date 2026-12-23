import { createHash } from "node:crypto";
import type {
  NativeContinuationDiagnostic,
  ProviderErrorClass,
  ProviderEvent,
  ProviderPort,
  ProviderRecoveryHint,
  ProviderRequest,
  ReasoningEffort,
} from "../../ports/provider.js";
import { translateBody } from "./openai-stream.js";
import { openAiBodyStart } from "./openai-body-start.js";
import { chatJsonObjectFields, chatResponseFormatFailure, chatStructuredFields } from "./structured-output.js";
import { knownChatResponseFormats } from "./model-catalog.js";
import { chatContentOf, unresolvedImageReference } from "../media/image-attachments.js";
import { chatSystemMessages } from "./chat-system-messages.js";
import { createChatToolContinuation, type ChatToolContinuation } from "./glm-tool-continuation.js";
import { chatContinuationRequestFields, isQianwenFlashChat } from "./chat-continuation-profile.js";
import { chatToolArgumentRequest } from "./tool-argument-presentation.js";
import { classifyHttpFailure } from "./http-failure-message.js";

export { classifyHttpStatus } from "./http-status.js";

import type { NativeCheckpointState } from "./glm-continuation-checkpoint.js";

/**
 * OpenAI-compatible streaming adapter over Node's built-in fetch.
 *
 * Two rules dominate this file:
 *  - retries happen only before the first body bytes arrive; after that,
 *    retrying would duplicate text and tool calls;
 *  - nothing here logs or persists request bodies, Authorization headers or raw
 *    unknown frames.
 */

export type TokenManagerLike = {
  readonly getValidAccessToken?: () => Promise<string>;
  readonly handleAuthError: (status: number) => Promise<{
    readonly refreshed: boolean;
    readonly token?: string;
    readonly reason?: string;
    readonly hint?: string;
  }>;
};

export type OpenAiCompatibleConfig = {
  readonly reasoningEffort?: ReasoningEffort;
  readonly endpoint: string;
  readonly model: string;
  /** Explicit connection capability. [] disables known defaults; omission uses
   * only the documented endpoint/model table, never structuredOutput. */
  readonly responseFormats?: readonly "json_object"[];
  /** The configured endpoint accepts its own reasoning_content in assistant history. */
  readonly preserveNativeReasoning?: true;
  /**
   * The resolved key, when one was resolved. The adapter never reads an
   * environment or a ledger itself: credential resolution is the composition
   * root's job (`CredentialPort`), so there is exactly one reader of any
   * credential source. The value is never logged.
   */
  readonly apiKey?: string;
  readonly tokenManager?: TokenManagerLike;
  readonly headers?: Readonly<Record<string, string>>;
  readonly fetchImpl?: typeof globalThis.fetch;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly maxAttemptsBeforeHeaders?: number;
  readonly baseRetryDelayMs?: number;
};

export const DEFAULT_MAX_ATTEMPTS_BEFORE_HEADERS = 3;
export const DEFAULT_BASE_RETRY_DELAY_MS = 200;

export type CredentialStatus =
  | { readonly ok: true; readonly apiKey: string }
  | { readonly ok: false; readonly reason: "missing_endpoint" | "missing_api_key" };

export function readCredential(config: OpenAiCompatibleConfig): CredentialStatus {
  if (config.endpoint.length === 0) {
    return { ok: false, reason: "missing_endpoint" };
  }

  const value = config.apiKey;
  if ((value === undefined || value.length === 0) && config.tokenManager === undefined) {
    return { ok: false, reason: "missing_api_key" };
  }

  return { ok: true, apiKey: value ?? "" };
}

export function isRetryableClass(consumer: ProviderErrorClass): boolean {
  return consumer === "rate_limit" || consumer === "server" || consumer === "network" || consumer === "timeout";
}

/** A validated provider recovery constraint belongs to the runtime scheduler.
 * Keep the failure retryable there; fixed local backoff cannot override it.
 * The same holds for a named rate-limit window (for example TPM/RPM): instant
 * retries stay inside that window and only spend more of the limited allowance. */
export function canRetryHttpFailureImmediately(failure: {
  readonly class: ProviderErrorClass; readonly recovery?: ProviderRecoveryHint; readonly windowLimited?: true;
}): boolean {
  return isRetryableClass(failure.class) && failure.recovery === undefined && failure.windowLimited !== true;
}

/**
 * The shipping retry policy for one request, resolved once per stream so the
 * attempt loop below reads as plain numbers.
 */
type AttemptPolicy = {
  readonly body: string;
  readonly doFetch: typeof globalThis.fetch;
  readonly sleep: (ms: number) => Promise<void>;
  readonly maxAttempts: number;
  readonly baseDelay: number;
};

function attemptPolicyOf(config: OpenAiCompatibleConfig, body: unknown): AttemptPolicy {
  return {
    body: JSON.stringify(body),
    doFetch: config.fetchImpl ?? globalThis.fetch,
    sleep: config.sleep ?? defaultSleep,
    maxAttempts: config.maxAttemptsBeforeHeaders ?? DEFAULT_MAX_ATTEMPTS_BEFORE_HEADERS,
    baseDelay: config.baseRetryDelayMs ?? DEFAULT_BASE_RETRY_DELAY_MS,
  };
}

/** Either a response to stream, or the event that ends the attempt loop. */
type FailedFetch = { readonly kind: "failed"; readonly event: Extract<ProviderEvent, { type: "error" }> };
type FetchOutcome =
  | { readonly kind: "response"; readonly response: Response }
  | FailedFetch;

/**
 * One attempt's send. Returns the response on success, or the single event the
 * caller must yield. Retries are decided by the caller: this only reports what
 * happened, so "retryable" stays one decision in one place.
 */
async function sendOnce(
  config: OpenAiCompatibleConfig,
  apiKey: string,
  policy: AttemptPolicy,
  signal: AbortSignal,
): Promise<FetchOutcome> {
  try {
    const response = await policy.doFetch(config.endpoint, {
      method: "POST",
      headers: buildHeaders(config, apiKey),
      body: policy.body,
      signal,
    });
    return { kind: "response", response };
  } catch {
    return {
      kind: "failed",
      event: {
        type: "error",
        class: signal.aborted ? "cancelled" : "network",
        retryable: true,
        phase: "before_headers",
        message: signal.aborted ? "cancelled" : "network",
      },
    };
  }
}

type OpenBody = { readonly kind: "body"; readonly body: ReadableStream<Uint8Array> } | FailedFetch;

async function acquireBody(response: Response, signal: AbortSignal): Promise<OpenBody> {
  let message = "no_response_body";
  try {
    const body = await openAiBodyStart(response.body, signal);
    if (body !== undefined) return { kind: "body", body };
  } catch {
    message = "stream_interrupted_before_body";
  }
  return {
    kind: "failed",
    event: {
      type: "error", class: signal.aborted ? "cancelled" : "network", retryable: !signal.aborted,
      phase: "before_headers", message: signal.aborted ? "cancelled" : message,
    },
  };
}

function retryDelay(policy: AttemptPolicy, attempt: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => { release(); resolve(); };
    const release = (): void => signal.removeEventListener("abort", onAbort);
    signal.addEventListener("abort", onAbort, { once: true });
    void policy.sleep(policy.baseDelay * attempt).then(
      () => { release(); resolve(); },
      error => { release(); reject(error); },
    );
  });
}

/**
 * The attempt loop, stopping at the first response that may be streamed.
 *
 * Only failures before the body starts are retried — once bytes are out,
 * re-sending would duplicate text and tool calls. A non-2xx status is a failure
 * with a classified, replayable event, unless the class is not retryable or the
 * attempts are spent, in which case the loop still stops.
 */
async function acquireResponse(
  config: OpenAiCompatibleConfig,
  apiKey: string,
  policy: AttemptPolicy,
  signal: AbortSignal,
): Promise<OpenBody> {
  let lastClass: ProviderErrorClass = "network";

  for (let attempt = 1; attempt <= policy.maxAttempts; attempt += 1) {
    if (signal.aborted) {
      return { kind: "failed", event: { type: "error", class: "cancelled", retryable: false, phase: "before_headers", message: "cancelled" } };
    }
    const outcome = await sendOnce(config, apiKey, policy, signal);
    if (outcome.kind === "failed" || outcome.response.ok) {
      const opened = outcome.kind === "failed" ? outcome : await acquireBody(outcome.response, signal);
      if (opened.kind === "body" || opened.event.class === "cancelled" || attempt === policy.maxAttempts) return opened;

      await retryDelay(policy, attempt, signal);
      continue;
    }

    if (outcome.response.status === 401 && config.tokenManager) {
      await outcome.response.body?.cancel();
      const refreshed = await config.tokenManager.handleAuthError(401);
      if (refreshed.refreshed && refreshed.token) {
        // Bounded retry with the renewed token (max 1 retry for 401)
        const retryOutcome = await sendOnce(config, refreshed.token, policy, signal);
        if (retryOutcome.kind === "response" && retryOutcome.response.ok) {
          return acquireBody(retryOutcome.response, signal);
        }

        if (retryOutcome.kind === "response") await retryOutcome.response.body?.cancel();

        const retryStatus = retryOutcome.kind === "response" ? retryOutcome.response.status : 0;

        return {
          kind: "failed",
          event: {
            type: "error",
            class: "auth",
            retryable: false,
            phase: "before_headers",
            message: `http_${retryStatus || 401}`,
          },
        };
      }

      return {
        kind: "failed",
        event: {
          type: "error",
          class: "auth",
          retryable: false,
          phase: "before_headers",
          message: `token_refresh_failed: ${refreshed.reason}`,
        },
      };
    }

    const failure = await classifyHttpFailure(outcome.response, signal, {
      requestBodyBytes: Buffer.byteLength(policy.body, "utf8"),
    });

    lastClass = failure.class;
    const retryable = isRetryableClass(lastClass);

    if (canRetryHttpFailureImmediately(failure) && attempt < policy.maxAttempts) {
      await retryDelay(policy, attempt, signal);
      continue;
    }

    const message = failure.message;

    // HTTP diagnostics are not model output; recovery remains before headers.
    return {
      kind: "failed",
      event: {
        type: "error",
        class: signal.aborted ? "cancelled" : lastClass,
        retryable: !signal.aborted && retryable,
        phase: "before_headers",
        message: signal.aborted ? "cancelled" : message,
        ...(!signal.aborted && failure.recovery !== undefined ? { recovery: failure.recovery } : {}),
      },
    };
  }

  return {
    kind: "failed",
    event: {
      type: "error",
      class: lastClass,
      retryable: isRetryableClass(lastClass),
      phase: "before_headers",
      message: "no_response_body",
    },
  };
}

/**
 * The one Chinese sentence a user sees when native continuation degraded.
 *
 * It states what the run does next, not what was lost in "messages": the count
 * is occurrences of missing native state, and calling those "chats" or
 * "context lost" would overstate a technical degradation. When the count is not
 * evidence-backed the sentence carries no number at all.
 */
export function nativeContinuationNotice(diagnostic: NativeContinuationDiagnostic): string {
  const headline = diagnostic.basis === "native_expected_occurrences" && diagnostic.affected > 0
    ? `部分历史的模型续接数据无法恢复（${diagnostic.affected} 条），本轮将使用可见对话继续。`
    : "部分历史缺少模型续接来源，本轮将使用可见对话继续。";
  return headline;
}

export function createOpenAiCompatibleProvider(config: OpenAiCompatibleConfig, inherited: ReadonlyArray<NativeCheckpointState> = []): ProviderPort {
  if (config.responseFormats !== undefined && (!Array.isArray(config.responseFormats)
    || Array.from(config.responseFormats).some(format => format !== "json_object") || new Set(config.responseFormats).size !== config.responseFormats.length)) {
    throw new Error("provider_response_formats_invalid");
  }

  const declaredFormats = config.responseFormats === undefined ? undefined : Object.freeze([...config.responseFormats]);
  const responseFormats = declaredFormats ?? knownChatResponseFormats(config.endpoint, config.model);
  const forkConfig = declaredFormats === undefined ? config : { ...config, responseFormats: declaredFormats };
  const continuations = createChatToolContinuation(config.endpoint, config.model, inherited, config.preserveNativeReasoning);

  return {
    inputBindingDigest: request => inputBindingDigest(config, request),
    async prepareRequest() {
      return { apply: request => chatToolArgumentRequest(config.endpoint, config.model, request, config.preserveNativeReasoning) };
    },
    fork: (messages, options) => {
      const model = options?.model || config.model;
      const inherited = model === config.model ? continuations.copyMatching(messages ?? [], model) : [];
      return createOpenAiCompatibleProvider({ ...forkConfig, model }, inherited);
    },
    ...(continuations.persistence === undefined ? {} : { continuation: continuations.persistence }),
    responseFormats,
    async *stream(request: ProviderRequest, signal: AbortSignal): AsyncIterable<ProviderEvent> {
      const model = request.model.length > 0 ? request.model : config.model;
      const formatFailure = chatResponseFormatFailure(request, declaredFormats ?? knownChatResponseFormats(config.endpoint, model));
      if (formatFailure !== undefined) {
        yield { type: "error", class: "invalid_request", retryable: false, phase: "before_headers", message: formatFailure };
        return;
      }

      const unresolved = unresolvedImageReference(request);
      if (unresolved !== undefined) {
        yield unresolved;
        return;
      }

      const credential = readCredential(config);
      if (!credential.ok) {
        yield {
          type: "error",
          class: credential.reason === "missing_api_key" ? "auth" : "invalid_request",
          retryable: false,
          phase: "before_headers",
          message: credential.reason,
        };
        return;
      }

      const continuation = continuations.begin(request);
      const policy = attemptPolicyOf(config, buildBody(config, request, continuation));
      let apiKey = credential.apiKey;

      if (config.tokenManager?.getValidAccessToken) {
        try {
          apiKey = await config.tokenManager.getValidAccessToken();
        } catch {
          // fallback to credential.apiKey
        }
      }

      const acquired = await acquireResponse(config, apiKey, policy, signal);
      if (acquired.kind === "failed") {
        yield acquired.event;
        return;
      }

      const { body } = acquired;
      try {
        yield { type: "stream_start", providerId: "openai-compatible", model, warnings: [] };

        if (continuation?.diagnostic !== undefined) {
          yield {
            type: "warning", code: "native_continuation_unavailable",
            message: nativeContinuationNotice(continuation.diagnostic),
            diagnostic: continuation.diagnostic,
          };
        }

        for await (const event of translateBody(body, signal, request.observeReturn)) {
          continuation?.observe(event);
          // The loop stops pulling at finish. Retain native state first.
          if (event.type === "finish" && !signal.aborted) continuation?.commit();
          yield event;
        }
      } finally {
        // A consumer can stop at stream_start before translateBody takes ownership.
        try {
          await body.cancel();
        } catch {
          // The translator already delivered an errored body's terminal event.
        }
      }
    },
  };
}

function buildHeaders(config: OpenAiCompatibleConfig, apiKey: string): Record<string, string> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...(config.headers ?? {}),
  };

  if (apiKey.length > 0) {
    headers.authorization = `Bearer ${apiKey}`;
  }

  return headers;
}

function buildBody(config: OpenAiCompatibleConfig, request: ProviderRequest, continuation?: ChatToolContinuation): Record<string, unknown> {
  const model = request.model.length > 0 ? request.model : config.model;
  // Qianwen Chat uses high for native resolution up to the service's pixel limit.
  const originalImageDetail = isQianwenFlashChat(config.endpoint, model) ? "high" : "original";
  return {
    model,
    ...chatContinuationRequestFields(config.endpoint, model),
    stream: true,
    stream_options: { include_usage: true },
    messages: chatSystemMessages(config.endpoint, model, request.messages).map((message) => ({
      role: message.role,
      // WP19.1: text-only messages return the same string as before; an
      // attached image becomes the wire's own image_url part beside the text.
      content: chatContentOf(message.content, message.attachments, originalImageDetail),
      ...continuation?.fieldsFor(message),
      ...(message.toolCallId !== undefined ? { tool_call_id: message.toolCallId } : {}),
      ...(message.toolCalls !== undefined
        ? {
            tool_calls: message.toolCalls.map((call) => ({
              id: call.toolCallId,
              type: "function",
              function: { name: call.name, arguments: JSON.stringify(
                continuation === undefined ? call.arguments : call.originalArguments ?? call.arguments,
              ) },
            })),
          }
        : {}),
    })),
    ...(request.tools.length > 0
      ? {
          tools: request.tools.map((tool) => ({
            type: "function",
            function: { name: tool.name, description: tool.description, parameters: tool.parameters },
          })),
        }
      : {}),
    // `--max-tokens`: sent as the provider's own `max_tokens` (opencode does
    // the same rename to `max_completion_tokens` where the family needs it).
    // Absent means no key at all — never a default that would cap a run nobody
    // asked to cap.
    ...(request.maxOutputTokens === undefined ? {} : { max_tokens: request.maxOutputTokens }),
    ...(config.reasoningEffort === undefined ? {} : { reasoning_effort: config.reasoningEffort }),
    // `--output-schema`: sent as the provider's own `response_format`. Absent
    // means no key at all — a run that never asked for structure sends byte
    // for byte what it always sent, and an endpoint that cannot honour it
    // refuses with 400 (`invalid_request`), never with silent plain text.
    ...(chatStructuredFields(request.responseSchema) ?? {}),
    ...(chatJsonObjectFields(request.responseFormat) ?? {}),
  };
}

/** Bind the real serializer's effective input options, without operation scope,
 * output reservations, credentials or native contents. Per-occurrence native
 * input is measured separately by its owner on the same prepared request. */
function inputBindingDigest(config: OpenAiCompatibleConfig, request: ProviderRequest): string {
  const { messages: _messages, tools: _tools, max_tokens: _output, stream: _stream, stream_options: _streamOptions,
    ...inputOptions } = buildBody(config, { ...request, messages: [], tools: [] });
  const credentialHeaders = new Set(["authorization", "proxy-authorization", "x-api-key", "api-key", "cookie"]);
  const routeHeaders = Object.entries(config.headers ?? {}).filter(([key]) => !credentialHeaders.has(key.toLowerCase()))
    .map(([key, value]) => [key.toLowerCase(), value]).sort(([a], [b]) => a!.localeCompare(b!));
  return createHash("sha256").update(JSON.stringify(["openai-chat-input-v1", config.endpoint, inputOptions, routeHeaders])).digest("hex");
}

async function defaultSleep(ms: number): Promise<void> {
  await new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
