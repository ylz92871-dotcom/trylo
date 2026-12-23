import { classifyBudgetRejection } from "../../domain/provider-budget-rejection.js";
import type { ProviderErrorClass, ProviderRecoveryHint } from "../../ports/provider.js";
import { classifyHttpStatus } from "./http-status.js";
import { quotaFailureDiagnostic, type QuotaFailureDiagnostic } from "./quota-failure.js";
import { providerRefusalDiagnostic } from "./provider-refusal.js";
import { httpRecoveryHint } from "./http-recovery.js";

const MAX_ERROR_BYTES = 8192;
/** Gateways/WAFs (such as Azure Application Gateway v2 at 5 MiB) often return
 * an HTML 403 when an API request body exceeds their inspection/body limit. */
export const GATEWAY_PAYLOAD_403_MIN_BYTES = 1_048_576;

export type HttpDiagnosticOptions = {
  readonly timeoutSignal?: AbortSignal;
  readonly requestBodyBytes?: number;
};

type ClassifiedDiagnostic = QuotaFailureDiagnostic & {
  readonly errorClass?: ProviderErrorClass;
  readonly windowLimited?: true;
};

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isHtmlContentType(header: string | null): boolean {
  return header !== null && /^\s*text\/html\b/i.test(header);
}

function looksLikeHtmlBody(text: string): boolean {
  return /^\s*(?:<!doctype\s+html\b|<html\b)/i.test(text);
}

function htmlGateway403Diagnostic(requestBodyBytes: number | undefined): ClassifiedDiagnostic {
  return (requestBodyBytes ?? 0) >= GATEWAY_PAYLOAD_403_MIN_BYTES
    ? { errorClass: "invalid_request", message: "request too large (gateway_http_403)" }
    : { errorClass: "auth", message: "gateway_http_403" };
}

function diagnosticMessage(
  text: string,
  status: number,
  errorClass: ProviderErrorClass,
  requestBodyBytes?: number,
): ClassifiedDiagnostic | undefined {
  if (status === 403 && looksLikeHtmlBody(text)) {
    return htmlGateway403Diagnostic(requestBodyBytes);
  }

  try {
    const parsed: unknown = JSON.parse(text);
    if (!object(parsed)) return undefined;

    if (errorClass === "rate_limit" || status === 403) {
      const quota = quotaFailureDiagnostic(parsed);
      if (quota !== undefined) return { ...quota, errorClass: "quota" };
    }

    const refusal = providerRefusalDiagnostic(parsed, status);
    if (refusal !== undefined) return refusal;

    if (errorClass === "rate_limit") return undefined;

    const error = object(parsed.error) ? parsed.error : parsed;
    if (error.code === "InvalidSubscription") {
      return { errorClass: "invalid_request", message: "provider_subscription_required" };
    }

    const fields = [error.code, error.type, error.message].filter((value): value is string => typeof value === "string");
    const joined = fields.join(" ");
    // A JSON 413/400 saying "request too large" is a transport payload ceiling:
    // keep that vocabulary so the image adapter can drop historical images
    // before the loop ever compacts text for it.
    if (/request\s+(?:is\s+)?too\s+large/i.test(joined)) return { errorClass: "invalid_request", message: "request too large" };
    const rejection = classifyBudgetRejection("invalid_request", joined);
    if (rejection?.kind === "prompt_too_long") return { errorClass: "invalid_request", message: "prompt is too long" };

    if (rejection?.kind === "media_too_large") return { errorClass: "invalid_request", message: "media is too large" };

    return undefined;
  } catch {
    // Unknown diagnostics never escape the adapter or change its HTTP failure.
    return undefined;
  }
}

/** Inspect only bounded invalid-request/403/429 diagnostics. Return fixed vocabulary,
 * never provider prose (which may echo prompts or credentials). A slow or
 * unreadable error body keeps the original status after a bounded wait.
 */
export async function httpFailureMessage(
  response: Response,
  errorClass: ProviderErrorClass,
  signal: AbortSignal,
  options: HttpDiagnosticOptions = {},
): Promise<string> {
  return (await readHttpFailureDiagnostic(response, errorClass, signal, options)).message;
}

async function readHttpFailureDiagnostic(
  response: Response,
  errorClass: ProviderErrorClass,
  signal: AbortSignal,
  options: HttpDiagnosticOptions = {},
): Promise<ClassifiedDiagnostic> {
  const status = response.status;
  const fallback: ClassifiedDiagnostic = status === 413
    ? { errorClass: "invalid_request", message: "request too large" }
    : status === 402
      ? { errorClass: "quota", message: "provider_balance_insufficient" }
      : { message: `http_${status}` };
  const html403 = status === 403 && isHtmlContentType(response.headers.get("content-type"));

  if (response.body === null) {
    return html403 ? htmlGateway403Diagnostic(options.requestBodyBytes) : fallback;
  }

  const reader = response.body.getReader();
  const diagnosticSignal = AbortSignal.any([signal, options.timeoutSignal ?? AbortSignal.timeout(1000)]);
  const cancel = (): void => { void reader.cancel().catch(() => { /* Cleanup cannot replace the classified HTTP failure. */ }); };

  diagnosticSignal.addEventListener("abort", cancel, { once: true });

  try {
    // An HTML 403 page from a gateway/WAF is already proven by content-type,
    // even if the HTML body is larger than MAX_ERROR_BYTES.
    if (html403) return htmlGateway403Diagnostic(options.requestBodyBytes);

    const inspectBody = errorClass === "invalid_request" || errorClass === "rate_limit" || status === 403;
    if (!inspectBody || diagnosticSignal.aborted) return fallback;

    const decoder = new TextDecoder();
    let bytes = 0, text = "";

    for (;;) {
      const step = await reader.read();
      if (diagnosticSignal.aborted) return fallback;
      if (step.done) return diagnosticMessage(text + decoder.decode(), status, errorClass, options.requestBodyBytes) ?? fallback;
      bytes += step.value.byteLength;
      if (bytes > MAX_ERROR_BYTES) return fallback;
      text += decoder.decode(step.value, { stream: true });
    }
  } catch {
    // Transport/JSON diagnostics are optional; the HTTP status remains known.
    return html403 ? htmlGateway403Diagnostic(options.requestBodyBytes) : fallback;
  } finally {
    diagnosticSignal.removeEventListener("abort", cancel);
    // Starting cancellation closes the reader synchronously. Its underlying
    // transport cleanup may never settle and cannot delay a known HTTP failure.
    void reader.cancel().catch(() => { /* Optional diagnostic cleanup cannot replace the classified failure. */ });
    reader.releaseLock();
  }
}

/** Status plus bounded structured diagnostics decide one canonical failure. */
export async function classifyHttpFailure(
  response: Response,
  signal: AbortSignal,
  options: HttpDiagnosticOptions = {},
): Promise<{
  readonly class: ProviderErrorClass;
  readonly message: string;
  readonly recovery?: ProviderRecoveryHint;
  readonly windowLimited?: true;
}> {
  const initial = classifyHttpStatus(response.status);
  const diagnostic = await readHttpFailureDiagnostic(response, initial, signal, options);
  const message = diagnostic.message;
  const classification = diagnostic.errorClass
    ?? (message === "quota_exceeded" || message.startsWith("quota_exceeded; ") ? "quota" : initial);
  const recovery = !signal.aborted && (classification === "rate_limit" || classification === "quota")
    ? httpRecoveryHint(response.headers.get("retry-after"), diagnostic.recovery)
    : undefined;
  return { class: classification, message, ...(recovery === undefined ? {} : { recovery }),
    ...(diagnostic.windowLimited === true ? { windowLimited: true as const } : {}) };
}
