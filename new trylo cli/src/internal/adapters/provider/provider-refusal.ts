import type { ProviderErrorClass } from "../../ports/provider.js";

/** Fixed vocabulary for upstream refusals whose structured fields name a known
 * cause. Provider prose may echo prompts or credentials: only whitelisted
 * phrases are matched and the matched text never leaves this module. */
export type ProviderRefusalDiagnostic = {
  readonly errorClass: ProviderErrorClass;
  readonly message: string;
  /** The provider named a rate-limit window (for example TPM/RPM); instant
   * local retries stay inside the same limited window and only burn attempts. */
  readonly windowLimited?: true;
};

const object = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

type RefusalFields = { readonly text: string; readonly code: string; readonly type: string };

function refusalFields(parsed: unknown): RefusalFields | undefined {
  if (!object(parsed)) return undefined;

  const error = object(parsed.error) ? parsed.error : typeof parsed.error === "string" ? { message: parsed.error } : parsed;
  const read = (key: string): string => typeof error[key] === "string" ? (error[key] as string) : "";
  const code = read("code"), type = read("type"), message = read("message");
  const text = [code, type, message].filter(value => value !== "").join("\n");
  return text === "" ? undefined : { text, code: code.toLowerCase(), type: type.toLowerCase() };
}

const RATE_LIMIT_BUCKETS = [
  { pattern: /\btpm\b|\btokens?\s+per\s+min(?:ute)?\b/i, window: "minute", metric: "tokens" },
  { pattern: /\brpm\b|\brequests?\s+per\s+min(?:ute)?\b/i, window: "minute", metric: "requests" },
  { pattern: /\btpd\b|\btokens?\s+per\s+day\b/i, window: "day", metric: "tokens" },
  { pattern: /\brpd\b|\brequests?\s+per\s+day\b/i, window: "day", metric: "requests" },
] as const;

function rateLimitWindowDiagnostic(text: string): ProviderRefusalDiagnostic | undefined {
  const matched = RATE_LIMIT_BUCKETS.filter(bucket => bucket.pattern.test(text));
  if (matched.length === 0) return undefined;

  // A message listing several buckets only names the window when they agree on it.
  if (new Set(matched.map(bucket => bucket.window)).size !== 1) return undefined;
  const metrics = new Set(matched.map(bucket => bucket.metric));
  const metric = metrics.size === 1 ? `; metric=${[...metrics][0]}` : "";

  return matched[0]?.window === "day"
    ? { errorClass: "quota", message: `quota_exceeded; window=daily${metric}` }
    : { errorClass: "rate_limit", message: `rate_limit_exceeded; window=minute${metric}`, windowLimited: true };
}

const DAILY_LIMIT = /\bdaily (?:usage |token |request )?limit (?:exceeded|reached)\b|\b(?:exceeded|reached) (?:the |your )?daily (?:usage |token |request )?limit\b/i;
const API_KEY_QUOTA = /\b(?:apikey|api[-_ ]?key)\b[^.\n]{0,48}?\b(?:quota|spending limit|usage limit|(?:monthly|daily|weekly|total) limit)\b[^.\n]{0,24}?\b(?:exceeded|exhausted|reached)\b/i;
const KEY_QUOTA_SCOPE = /\b(monthly|weekly|daily|total)\b/i;
const INSUFFICIENT_BALANCE = /\binsufficient (?:balance|funds|credits?|account balance)\b|\b(?:account |credit )?balance (?:is )?(?:insufficient|too low|not enough|negative|zero)\b|\bnegative balance\b|\baccount (?:is )?(?:in arrears|overdue)\b|余额不足|欠费/i;
const RESTRICTED_ACCOUNT = /\binvalid user(?: v\d+)?\b|\baccess denied for invalid user\b|\baccount (?:has been |is )?(?:suspended|banned|blocked|restricted|frozen)\b/i;
const ENROLLMENT_REQUIRED = /\badp_enrollment_required\b|\benrollment required\b|\bnot enrolled\b/i;
const MODEL_NOT_ENABLED = /\bnot available in (?:your )?assigned model groups?\b/i;
const SUBSCRIPTION_SCOPED_MODEL = /\bno active subscription includes this model\b/i;
const FORBIDDEN_CODES = new Set(["forbidden", "permission_denied", "access_denied", "forbidden_error"]);

/** Status and bounded error fields decide one fixed diagnostic. */
export function providerRefusalDiagnostic(parsed: unknown, status: number): ProviderRefusalDiagnostic | undefined {
  if (status === 402) return { errorClass: "quota", message: "provider_balance_insufficient" };

  const fields = refusalFields(parsed);
  if (fields === undefined) return undefined;
  const { text, code, type } = fields;

  if (status === 429) {
    const window = rateLimitWindowDiagnostic(text);
    if (window !== undefined) return window;
  }

  // Key-scoped limits are more specific than an account-wide daily limit.
  if (API_KEY_QUOTA.test(text)) {
    const scope = KEY_QUOTA_SCOPE.exec(text)?.[1]?.toLowerCase();
    return { errorClass: "quota", message: `api_key_quota_exceeded${scope === undefined ? "" : `; window=${scope}`}` };
  }

  if (DAILY_LIMIT.test(text)) return { errorClass: "quota", message: "quota_exceeded; window=daily" };

  if (INSUFFICIENT_BALANCE.test(text)) return { errorClass: "quota", message: "provider_balance_insufficient" };
  if (RESTRICTED_ACCOUNT.test(text)) return { errorClass: "auth", message: "provider_account_restricted" };
  if (ENROLLMENT_REQUIRED.test(text)) return { errorClass: "invalid_request", message: "provider_enrollment_required" };
  if (MODEL_NOT_ENABLED.test(text)) return { errorClass: "invalid_request", message: "provider_model_not_enabled" };
  if (SUBSCRIPTION_SCOPED_MODEL.test(text)) return { errorClass: "invalid_request", message: "provider_subscription_required" };

  if (status === 403 && (type === "forbidden" || FORBIDDEN_CODES.has(code))) {
    return { errorClass: "auth", message: "provider_access_denied" };
  }

  return undefined;
}