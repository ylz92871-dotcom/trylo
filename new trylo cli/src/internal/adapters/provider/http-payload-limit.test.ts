import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyHttpStatus } from "./http-status.js";
import { classifyHttpFailure } from "./http-failure-message.js";
import { createOpenAiCompatibleProvider } from "./openai-compatible.js";
import { createResponsesProvider } from "./responses.js";
import { terminalDiagnostic } from "../../surface/cli/terminal-diagnostic.js";
import { classifyBudgetRejection } from "../../domain/provider-budget-rejection.js";
import type { ProviderEvent, ProviderPort } from "../../ports/provider.js";

const AZURE_GATEWAY_403 = [
  "<html>",
  "<head><title>403 Forbidden</title></head>",
  "<body>",
  "<center><h1>403 Forbidden</h1></center>",
  "<hr><center>Microsoft-Azure-Application-Gateway/v2</center>",
  "</body>",
  "</html>",
].join("\r\n");

async function eventsOf(provider: ProviderPort, content: string): Promise<ProviderEvent[]> {
  const events: ProviderEvent[] = [];
  for await (const event of provider.stream({
    attemptId: "payload-limit-test",
    model: "GLM-5.3-Flash",
    messages: [{ role: "user", content }],
    tools: [],
  }, new AbortController().signal)) {
    events.push(event);
  }
  return events;
}

test("HTTP 413 is classified as invalid_request with request too large", async () => {
  assert.equal(classifyHttpStatus(413), "invalid_request");

  const html413 = new Response("<html><title>413 Request Entity Too Large</title></html>", {
    status: 413,
    headers: { "content-type": "text/html" },
  });
  const failure = await classifyHttpFailure(html413, new AbortController().signal);
  assert.equal(failure.class, "invalid_request");
  assert.equal(failure.message, "request too large");

  const json413 = new Response(JSON.stringify({ error: { message: "模型请求超过 8MiB，请缩小附件或压缩上下文。" } }), {
    status: 413,
    headers: { "content-type": "application/json" },
  });
  const gatewayFailure = await classifyHttpFailure(json413, new AbortController().signal);
  assert.equal(gatewayFailure.class, "invalid_request");
  assert.equal(gatewayFailure.message, "request too large");
});

for (const wire of ["chat", "responses"] as const) {
  test(`${wire} classifies a gateway HTML 403 on a large body as request too large rather than auth`, async () => {
    let calls = 0;
    const config = {
      endpoint: "https://developer.amd.com.cn/radeon/api/v1/chat/completions",
      model: "GLM-5.3-Flash",
      apiKey: "fixture-key",
      fetchImpl: async () => {
        calls += 1;
        return new Response(AZURE_GATEWAY_403, {
          status: 403,
          headers: {
            "content-type": "text/html",
            server: "Microsoft-Azure-Application-Gateway/v2",
          },
        });
      },
    };
    const provider = wire === "chat" ? createOpenAiCompatibleProvider(config) : createResponsesProvider(config);
    const events = await eventsOf(provider, "x".repeat(1_200_000));
    const error = events.find(event => event.type === "error");

    assert.equal(calls, 1, "oversized payload must not be blindly retried with the same bytes");
    assert.ok(error);
    assert.equal(error.class, "invalid_request");
    assert.equal(error.message, "request too large (gateway_http_403)");
  });

  test(`${wire} keeps a small-body JSON 403 as auth http_403 and tags small-body HTML 403 as gateway_http_403`, async () => {
    const jsonConfig = {
      endpoint: "https://fixture.invalid/v1/chat/completions",
      model: "GLM-5.3-Flash",
      apiKey: "fixture-key",
      fetchImpl: async () => new Response(JSON.stringify({ error: { message: "forbidden key" } }), {
        status: 403,
        headers: { "content-type": "application/json" },
      }),
    };
    const jsonProvider = wire === "chat" ? createOpenAiCompatibleProvider(jsonConfig) : createResponsesProvider(jsonConfig);
    const jsonError = (await eventsOf(jsonProvider, "hi")).find(event => event.type === "error");

    assert.ok(jsonError);
    assert.equal(jsonError.class, "auth");
    assert.equal(jsonError.message, "http_403");

    const htmlConfig = {
      ...jsonConfig,
      fetchImpl: async () => new Response(AZURE_GATEWAY_403, {
        status: 403,
        headers: { "content-type": "text/html", server: "Microsoft-Azure-Application-Gateway/v2" },
      }),
    };
    const htmlProvider = wire === "chat" ? createOpenAiCompatibleProvider(htmlConfig) : createResponsesProvider(htmlConfig);
    const htmlError = (await eventsOf(htmlProvider, "hi")).find(event => event.type === "error");

    assert.ok(htmlError);
    assert.equal(htmlError.class, "auth");
    assert.equal(htmlError.message, "gateway_http_403");
  });
}

test("403 structured quota and subscription diagnostics are recognized without leaking prose", async () => {
  const signal = new AbortController().signal;

  const quota = await classifyHttpFailure(new Response(JSON.stringify({
    error: { code: "insufficient_quota", message: "PRIVATE-SECRET" },
  }), { status: 403, headers: { "content-type": "application/json" } }), signal);
  assert.equal(quota.class, "quota");
  assert.equal(quota.message, "quota_exceeded");

  const subscription = await classifyHttpFailure(new Response(JSON.stringify({
    error: { code: "InvalidSubscription", message: "PRIVATE-SECRET" },
  }), { status: 403, headers: { "content-type": "application/json" } }), signal);
  assert.equal(subscription.class, "invalid_request");
  assert.equal(subscription.message, "provider_subscription_required");

  const relayQuota = await classifyHttpFailure(new Response(JSON.stringify({
    error: { code: "quota_exhausted", message: "PRIVATE-SECRET" },
  }), { status: 429, headers: { "content-type": "application/json" } }), signal);
  assert.equal(relayQuota.class, "quota");
  assert.equal(relayQuota.message, "quota_exceeded");

  const bigHtml = new Response("<html><body>" + "x".repeat(16_384) + "</body></html>", {
    status: 403,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
  const bigHtmlFailure = await classifyHttpFailure(bigHtml, signal, { requestBodyBytes: 5_300_000 });
  assert.equal(bigHtmlFailure.class, "invalid_request");
  assert.equal(bigHtmlFailure.message, "request too large (gateway_http_403)");
  assert.equal(bigHtml.body?.locked, false);
});

test("a JSON 413 phrased request too large keeps the payload vocabulary for image retries", async () => {
  for (const message of ["request too large", "Request is too large for this endpoint"]) {
    const failure = await classifyHttpFailure(
      new Response(JSON.stringify({ error: { message } }), {
        status: 413,
        headers: { "content-type": "application/json" },
      }),
      new AbortController().signal,
    );

    assert.equal(failure.class, "invalid_request");
    assert.equal(failure.message, "request too large");
  }
});

test("a gateway payload 403 is classed as media_too_large, not prompt_too_long", () => {
  assert.equal(
    classifyBudgetRejection("invalid_request", "request too large (gateway_http_403)")?.kind,
    "media_too_large",
  );
  assert.equal(classifyBudgetRejection("invalid_request", "request too large")?.kind, "prompt_too_long");
  assert.equal(classifyBudgetRejection("auth", "request too large (gateway_http_403)"), undefined);
});

test("terminalDiagnostic gives actionable payload and gateway guidance instead of trylo login", () => {
  const payload = terminalDiagnostic({
    reason: "failed",
    errorClass: "invalid_request",
    message: "request too large (gateway_http_403)",
  });
  assert.ok(payload?.type === "warning");
  assert.match(payload.message, /payload|size limit/i);
  assert.doesNotMatch(payload.message, /trylo login|check --model/i);

  const gateway = terminalDiagnostic({
    reason: "failed",
    errorClass: "auth",
    message: "gateway_http_403",
  });
  assert.ok(gateway?.type === "warning");
  assert.match(gateway.message, /gateway|WAF/i);
  assert.doesNotMatch(gateway.message, /trylo login/i);
});
