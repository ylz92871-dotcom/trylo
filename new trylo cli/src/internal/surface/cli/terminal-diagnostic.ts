import type { JsonObject, JsonValue } from "../../protocol/envelope.js";
import type { CliStreamEvent } from "../../protocol/cli-stream.js";

export function text(payload: Record<string, unknown>, key: string): string {
  return typeof payload[key] === "string" ? (payload[key] as string) : "";
}

export function objectValue(value: JsonValue | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * One line for a failed call: the code when it adds something the message does
 * not already say, then the message as the adapter wrote it. Saying the code
 * twice reads like a stutter, and saying neither leaves the person with a
 * result they cannot act on.
 */
export function failureReason(payload: Record<string, unknown>): string {
  const code = text(payload, "code");
  const message = text(payload, "message");

  if (code === "") {
    return message;
  }

  if (message === "" || message.startsWith(`${code}:`)) {
    return message === "" ? code : message;
  }

  return `${code}:${message}`;
}

/**
 * Next action for a failure code. Exit codes are derived from facts, so the
 * guidance is too: the class decides what the user should actually do. Only
 * codes with a genuinely different next step appear here.
 */
export const CONTINUE_RECORDED_WORK = "If this run was saved, continue in the same saved session from recorded tool results. Unsaved runs cannot be resumed. Check unfinished commands and partial effects before issuing new commands; do not repeat completed actions.";

export const FAILURE_ACTIONS: Readonly<Record<string, string>> = {
  auth: "no credential, or the provider rejected it: `trylo login --provider <family> --account <id>` to store one; a key from another host fails here too (`trylo auth list` shows the accounts)",
  rate_limit: "wait and retry; the provider is rate limiting",
  rate_limit_window: "the provider's per-minute limit (requests or tokens) was reached; wait about a minute before retrying, or reduce the request size or switch models",
  quota: "usage allowance exhausted; wait until the reported reset or check the provider allowance",
  quota_daily: "the provider's daily usage allowance was exhausted; wait for the daily reset or switch models or accounts",
  api_key_quota_exceeded: "this API key reached its configured usage limit; raise or reset the key's limit in the provider console, or use another key",
  provider_balance_insufficient: "the provider account has no remaining balance or resource pack; top up in the provider console",
  provider_account_restricted: "the provider restricted this account (risk control or ban); appeal or contact provider support, or use another account",
  provider_access_denied: "the provider refused access for this key or account (HTTP 403, not a malformed credential): check the key's permissions, allowed models, quota/balance and account status in the provider console",
  provider_enrollment_required: "the provider requires this account to complete its developer-program enrollment before requests are accepted",
  provider_model_not_enabled: "the selected model is not enabled for this API key or plan; enable the model for this key or choose another model",
  server: "retry later; the provider returned a server error",
  network: "check connectivity and the endpoint, then retry",
  timeout: "retry later, or point at a faster endpoint",
  protocol: "the provider sent a malformed stream; check the endpoint",
  invalid_request: "check --model, the endpoint and the request options; `trylo doctor` verifies the active connection",
  request_too_large: "the request payload exceeded the endpoint or gateway size limit (often caused by large inline images or long history); reduce attached images or compact the conversation",
  gateway_http_403: "an intermediate gateway or WAF returned an HTML 403 page instead of a provider JSON response; check endpoint access rules, proxy/WAF policies, or payload size",
  provider_subscription_required: "check the subscription attached to the selected provider account",
  transport_fail: `the provider request failed; ${CONTINUE_RECORDED_WORK}`,
  sent_unacked: `the stream ended without a terminal event; ${CONTINUE_RECORDED_WORK}`,
  provider_error: `the stream ended without a finish; ${CONTINUE_RECORDED_WORK}`,
  disconnect: `the provider connection ended; ${CONTINUE_RECORDED_WORK}`,
  provider_throw: "the provider adapter threw; run `trylo doctor`",
  iterations_exhausted: "raise --max-iterations, or narrow the request",
  output_tokens_exhausted: "raise --max-tokens, or narrow the request",
  auxiliary_usage_unavailable: "the provider did not report complete summary usage; no further request was sent under the explicit spending allowance",
  event_overflow: "this turn emitted more than 4096 events; split the task into smaller runs",
  context_limit: "shorten the conversation or start a new session",
  unsettled_tool_input: `the stream was cut mid tool call; ${CONTINUE_RECORDED_WORK}`,
  // A refused tool is the one failure the user *chose*. Without an action the
  // whole run reads as "denied" and nothing else, which does not say that
  // approving it, or allowing it up front, is what moves the turn forward.
  denied: "the command did not run; check the permission decision details and current policy",
  permission_denied: "the command did not run; check the permission decision details and current policy",
  expired: "the approval was never answered; re-run and answer the prompt",
  permission_unavailable: "the approval prompt could not be reached; pass --ask writes or --allow-tools <name>",
  output_continuation_no_progress: "the continuation repeated the same output; inspect the recorded partial response and unfinished work before continuing",
  effect_reconciliation_required: "inspect the recorded operation and workspace before deciding its result; do not repeat an operation whose outcome is unconfirmed",
};

/** These are system explanations of terminal facts, never model-authored replies. */
export const FAILURE_SUMMARIES: Readonly<Record<string, string>> = {
  auth: "The provider could not provide a final response because authentication failed.",
  rate_limit: "The provider could not provide a final response because requests are rate limited.",
  rate_limit_window: "The provider rejected the request because its per-minute rate limit was reached before any response was produced.",
  quota: "The provider could not provide a final response because its usage allowance is exhausted.",
  quota_daily: "The provider could not provide a final response because its daily usage allowance is exhausted.",
  api_key_quota_exceeded: "The provider rejected the request because this API key reached its configured usage limit.",
  provider_balance_insufficient: "The provider rejected the request because the account has no remaining balance or resource pack.",
  provider_account_restricted: "The provider refused the request because this account is restricted.",
  provider_access_denied: "The provider refused access for this API key or account with HTTP 403.",
  provider_enrollment_required: "The provider refused the request because this account is not enrolled in the required program.",
  provider_model_not_enabled: "The provider refused the request because the selected model is not enabled for this API key or plan.",
  server: "The provider could not provide a final response because its service failed.",
  network: "The provider could not provide a final response because its connection failed.",
  timeout: "The provider could not provide a final response before its request timed out.",
  protocol: "The provider could not provide a final response because its response or request preparation was invalid.",
  invalid_request: "The provider could not provide a final response because it rejected the request.",
  request_too_large: "The provider or gateway rejected the request because its payload size exceeded the allowed limit.",
  gateway_http_403: "An intermediate gateway rejected the request with HTTP 403 before the provider answered.",
  provider_subscription_required: "The provider reports that this account has no active subscription for the selected plan.",
  provider_throw: "The provider could not provide a final response because its adapter failed.",
  provider_error: "The provider stopped without completing a final response.",
  sent_unacked: "The provider connection ended before the response was confirmed complete.",
  transport_fail: "The provider connection failed before a final response was completed.",
  context_limit: "The turn stopped because its request does not fit the available model context.",
  iterations_exhausted: "The turn stopped at the caller's explicit request allowance; unfinished work remains unfinished.",
  output_tokens_exhausted: "The turn stopped at the caller's explicit output allowance; unfinished work remains unfinished.",
  output_continuation_no_progress: "The continuation repeated its output without progress. The task remains unfinished.",
  effect_reconciliation_required: "An operation's final result remains unconfirmed. Further actions stopped to avoid repeating it.",
};

/** Refusal diagnostics whose fixed message head names the cause better than
 * the error class alone. Their detail carries `; window=...` metadata after it. */
const REFUSAL_DIAGNOSTIC_KEYS = new Set([
  "api_key_quota_exceeded", "provider_balance_insufficient", "provider_account_restricted",
  "provider_access_denied", "provider_enrollment_required", "provider_model_not_enabled",
]);

function specificDiagnosticKey(message: string): string | undefined {
  if (message === "provider_subscription_required" || message === "gateway_http_403") return message;
  if (/^request too large\b/i.test(message)) return "request_too_large";
  const head = message.split(";", 1)[0]?.trim() ?? "";
  if (head === "rate_limit_exceeded") return "rate_limit_window";
  if (head === "quota_exceeded" && /(?:^|;\s*)window=daily(?=;|$)/.test(message)) return "quota_daily";
  return REFUSAL_DIAGNOSTIC_KEYS.has(head) ? head : undefined;
}

/**
 * A turn that did not complete must say why. The terminal envelope carries the
 * provider's message and class, so it is projected as a diagnostic instead of
 * being dropped — a silent failed run is indistinguishable from a crash.
 */
export function terminalDiagnostic(payload: Record<string, unknown>): CliStreamEvent | undefined {
  const reason = text(payload, "reason");
  if (reason === "" || reason === "completed" || reason === "cancelled") {
    return undefined;
  }

  const errorClass = text(payload, "errorClass");
  const cause = text(payload, "cause");
  const message = text(payload, "message");
  const code = errorClass || cause || reason;
  const specific = specificDiagnosticKey(message);
  const action = specific !== undefined ? FAILURE_ACTIONS[specific] ?? ""
    : FAILURE_ACTIONS[errorClass] ?? FAILURE_ACTIONS[cause] ?? FAILURE_ACTIONS[code] ?? FAILURE_ACTIONS[message] ?? "";
  // The adapter normalises known classes so `message` often equals the code;
  // repeating it would read as noise rather than as a diagnosis.
  const detail = message === code || message === "" ? cause : message;
  // A diagnostic without a head is unactionable: the observed failure read
  // as an action with no cause ("check --model…" and nothing else never says
  // WHAT failed, with which status). The code always leads, the provider
  // detail (`http_400`) follows when it adds something, the next step closes.
  const summary = specific !== undefined ? FAILURE_SUMMARIES[specific]
    : FAILURE_SUMMARIES[errorClass] ?? FAILURE_SUMMARIES[cause] ?? FAILURE_SUMMARIES[code];
  const segments = [code];

  if (detail !== "" && detail !== code && !detail.startsWith(`${code}:`)) segments.push(detail);

  if (action !== "" && action !== code && !segments.some((part) => action.startsWith(part))) segments.push(action);

  if (summary !== undefined) segments.push(summary);

  if (reason === "unknown" && !action.includes(CONTINUE_RECORDED_WORK)) segments.push(CONTINUE_RECORDED_WORK);

  const parts = [segments.join(" - ")];

  if (cause === "output_tokens_exhausted" || cause === "iterations_exhausted") {
    if (typeof payload.budgetUsed === "number" && typeof payload.budgetLimit === "number") {
      parts.push(`used ${payload.budgetUsed} of ${payload.budgetLimit}`);
    }

    const sessionId = text(payload, "sessionId");
    if (sessionId !== "") {
      const flag = cause === "output_tokens_exhausted" ? "--max-tokens" : "--max-iterations";
      // Execution identity exists even without a journal. This projection has
      // no persistence receipt, so it cannot promise that this id is resumable.
      parts.push(`Only runs saved with --session support continuation: trylo run --resume <saved-session> ${flag} <larger-budget> "continue". Unsaved runs cannot be resumed; inspect existing files and partial effects before restarting.`);
    }
  }

  return { type: "warning", code, message: parts.join(" - ") };
}
