// Optional foreground only. A gateway must enforce both ceilings before forwarding;
// the CLI does not assume a prompt length estimate is a tokenizer or a spending limit.
import { sha256Hex } from "../../../src/internal/learning/control/hash.js";
import { controls, type Model } from "./protocol.js";
import { absent, type Reply, type Transport } from "./transport.js";

export function quote(microUSD: number) {
  const calls = controls.horizon * (4 + controls.maxAttempts);
  if (!Number.isSafeInteger(microUSD) || microUSD <= 0 || !Number.isSafeInteger(microUSD * calls)) {
    throw new Error("supply an integer hard ceiling per request in microUSD");
  }
  return { calls, maxTokens: calls * controls.attempt, maxOutput: calls * controls.output,
    microUSD, totalMicroUSD: microUSD * calls, training: "controlled-only" };
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function decode(data: unknown, model: string): Reply {
  if (!record(data) || data.model !== model || !Array.isArray(data.choices) || data.choices.length !== 1) {
    throw new Error("gateway response identity mismatch");
  }
  const item: unknown = data.choices[0];
  if (!record(item) || !record(item.message)) return absent("unknown");
  const text = item.message.content;
  const usage = data.usage;
  const known = record(usage) && typeof usage.prompt_tokens === "number" && typeof usage.completion_tokens === "number"
    && usage.total_tokens === usage.prompt_tokens + usage.completion_tokens
    ? { input: usage.prompt_tokens, output: usage.completion_tokens } : null;
  const final = typeof text === "string" ? text : null;
  return { final, terminal: item.finish_reason !== "stop" ? "failed" : !final ? "no_result" : "completed",
    usage: known, retryRequested: true, adoption: "unknown", delivery: "accepted" };
}

export function provider(options: { url: string; name: string; microUSD: number; key: () => string },
    send: typeof fetch = fetch): Transport {
  const url = new URL(options.url);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || !options.name.trim()) {
    throw new Error("expected a pinned HTTPS endpoint and model");
  }
  const budget = quote(options.microUSD);
  const model: Model = { mode: "provider", name: options.name, priceCeilingMicroUSD: budget.microUSD,
    endpointHash: sha256Hex(url.href) };
  let issued = 0;
  return { model, async send({ input, previous, hint }) {
    if (issued >= budget.calls) return absent("not_started");
    const advice = hint ? "历史建议，当前要求优先。" + hint : null;
    const messages = [
      ...(advice ? [{ role: "system", content: advice }] : []),
      { role: "user", content: JSON.stringify(input) },
      ...(previous ? [{ role: "assistant", content: previous }, { role: "user", content: "复核原要求并重新交付。" }] : []),
    ];
    const key = options.key();
    if (!key) throw new Error("missing gateway credential");
    issued++;
    let payload: unknown;
    try {
      const response = await send(url, { method: "POST", redirect: "error", headers: {
        "content-type": "application/json", authorization: "Bearer " + key,
        "x-max-total-tokens": String(controls.attempt), "x-max-microusd": String(budget.microUSD),
      }, body: JSON.stringify({ model: model.name, messages, stream: false, max_tokens: controls.output }) });
      if (!response.ok) return absent(response.status === 408 || response.status === 504 ? "timeout" : "failed");
      payload = await response.json();
    } catch (error) {
      return absent(error instanceof Error && error.name === "TimeoutError" ? "timeout" : "unknown");
    }
    return { ...decode(payload, model.name), contextChars: advice?.length ?? 0 };
  } };
}
