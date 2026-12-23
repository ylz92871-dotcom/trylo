import assert from "node:assert/strict";
import { test } from "node:test";
import { createOpenAiCompatibleProvider } from "./openai-compatible.js";
import { createResponsesProvider } from "./responses.js";
import { classifyHttpFailure } from "./http-failure-message.js";
import { terminalDiagnostic } from "../../surface/cli/terminal-diagnostic.js";
import type { ProviderErrorClass, ProviderEvent, ProviderPort } from "../../ports/provider.js";

const request = { attemptId: "refusal-test", model: "fixture-model", messages: [{ role: "user" as const, content: "hello" }], tools: [] };
const PRIVATE = "PRIVATE-PROMPT";
const JSON_HEADERS = { "content-type": "application/json" };

async function eventsOf(provider: ProviderPort): Promise<ProviderEvent[]> {
  const events: ProviderEvent[] = [];
  for await (const event of provider.stream(request, new AbortController().signal)) events.push(event);
  return events;
}

function warningText(errorClass: string, message: string): string {
  const warning = terminalDiagnostic({ reason: "failed", errorClass, message });
  assert.ok(warning?.type === "warning");
  return warning.message;
}

function providerFor(wire: "chat" | "responses", body: string, status: number): { provider: ProviderPort; calls: () => number; sleeps: () => number } {
  let calls = 0, sleeps = 0;
  const config = {
    endpoint: "https://fixture.invalid", model: "fixture-model", apiKey: "fixture-key",
    sleep: async () => { sleeps++; },
    fetchImpl: async () => { calls++; return new Response(body, { status, headers: JSON_HEADERS }); },
  };
  return {
    provider: wire === "chat" ? createOpenAiCompatibleProvider(config) : createResponsesProvider(config),
    calls: () => calls,
    sleeps: () => sleeps,
  };
}

for (const wire of ["chat", "responses"] as const) {
  test(`${wire} names the per-minute rate-limit window and stops after one request`, async () => {
    for (const [body, expected] of [
      [JSON.stringify({ error: { type: "rate_limit_error", message: `UID rate limit reached for TPM for UID ${PRIVATE}` } }),
        "rate_limit_exceeded; window=minute; metric=tokens"],
      [JSON.stringify({ error: { message: `Tokens per minute limit reached ${PRIVATE}` } }),
        "rate_limit_exceeded; window=minute; metric=tokens"],
      [JSON.stringify({ error: { message: `Rate limit exceeded: RPM (requests per minute) ${PRIVATE}` } }),
        "rate_limit_exceeded; window=minute; metric=requests"],
    ] as const) {
      const { provider, calls, sleeps } = providerFor(wire, body, 429);
      const events = await eventsOf(provider);
      const error = events.find(event => event.type === "error");

      assert.ok(error);
      assert.equal(calls(), 1, "instant retries stay inside the same limited minute window");
      assert.equal(sleeps(), 0);
      assert.equal(error.class, "rate_limit");
      assert.equal(error.retryable, true);
      assert.equal(error.message, expected);
      assert.equal(JSON.stringify(events).includes(PRIVATE), false);
    }
  });

  test(`${wire} treats a named daily allowance refusal as quota without retrying`, async () => {
    for (const [body, expected] of [
      [JSON.stringify({ error: { message: `UID rate limit reached for TPD (oversea) for UID ${PRIVATE}` } }),
        "quota_exceeded; window=daily; metric=tokens"],
      [JSON.stringify({ error: { message: `Daily usage limit exceeded: maximum $1 per 24 hours ${PRIVATE}` } }),
        "quota_exceeded; window=daily"],
    ] as const) {
      const { provider, calls, sleeps } = providerFor(wire, body, 429);
      const events = await eventsOf(provider);
      const error = events.find(event => event.type === "error");

      assert.ok(error);
      assert.equal(calls(), 1);
      assert.equal(sleeps(), 0);
      assert.equal(error.class, "quota");
      assert.equal(error.retryable, false);
      assert.equal(error.message, expected);
      assert.equal(JSON.stringify(events).includes(PRIVATE), false);
    }
  });
}

const REFUSALS: ReadonlyArray<readonly [string, number, string, ProviderErrorClass, string]> = [
  ["api key monthly quota", 403, JSON.stringify({ error: { message: "apikey monthly quota exceeded" } }),
    "quota", "api_key_quota_exceeded; window=monthly"],
  ["api key daily limit", 403, JSON.stringify({ error: { message: "API key daily limit exceeded" } }),
    "quota", "api_key_quota_exceeded; window=daily"],
  ["forbidden type", 403, JSON.stringify({ error: { type: "forbidden", message: "Request not allowed" } }),
    "auth", "provider_access_denied"],
  ["restricted account", 403, JSON.stringify({ error: { message: "access denied for invalid user" } }),
    "auth", "provider_account_restricted"],
  ["enrollment required", 403, JSON.stringify({ error: { code: "adp_enrollment_required", message: PRIVATE } }),
    "invalid_request", "provider_enrollment_required"],
  ["model outside key scope", 403,
    JSON.stringify({ error: { message: `model deepseek/deepseek-v4-pro is not available in your assigned model groups ${PRIVATE}` } }),
    "invalid_request", "provider_model_not_enabled"],
  ["subscription-scoped model", 403, JSON.stringify({ error: { message: "No active subscription includes this model" } }),
    "invalid_request", "provider_subscription_required"],
  ["insufficient balance", 429, JSON.stringify({ error: { message: `insufficient balance ${PRIVATE}` } }),
    "quota", "provider_balance_insufficient"],
  ["payment required", 402, JSON.stringify({ error: { message: PRIVATE } }),
    "quota", "provider_balance_insufficient"],
];

for (const [name, status, body, errorClass, message] of REFUSALS) {
  test(`HTTP ${status} refusal "${name}" maps to fixed vocabulary and an actionable diagnostic`, async () => {
    const failure = await classifyHttpFailure(new Response(body, { status, headers: JSON_HEADERS }), new AbortController().signal);

    assert.equal(failure.class, errorClass);
    assert.equal(failure.message, message);

    const warning = warningText(failure.class, failure.message);
    assert.ok(warning.startsWith(`${errorClass} - ${message} - `), warning);
    assert.doesNotMatch(warning, /trylo login/);
    assert.equal(warning.includes(PRIVATE), false);
    assert.equal(warning.includes("PRIVATE-SECRET"), false);
  });
}

test("terminalDiagnostic explains a per-minute rate limit with its wait guidance", () => {
  const message = warningText("rate_limit", "rate_limit_exceeded; window=minute; metric=tokens");

  assert.match(message, /^rate_limit - rate_limit_exceeded; window=minute; metric=tokens - /);
  assert.match(message, /per-minute/i);
  assert.doesNotMatch(message, /trylo login/);
});

test("terminalDiagnostic explains a daily allowance exhaustion without pointing at a missing reset", () => {
  const message = warningText("quota", "quota_exceeded; window=daily; metric=tokens");

  assert.match(message, /^quota - quota_exceeded; window=daily; metric=tokens - /);
  assert.match(message, /daily/i);
  assert.doesNotMatch(message, /reported reset/);
});