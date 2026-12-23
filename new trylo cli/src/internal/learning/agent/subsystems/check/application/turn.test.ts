import assert from "node:assert/strict";
import test from "node:test";
import { EMPTY_PROFILE } from "../../../../../contract/profile.js";
import type { ProviderRequest } from "../../../../../ports/provider.js";
import { requirementDigest } from "../domain/v2/parse.js";
import { createCheckTurn } from "./turn.js";

test("the next provider sees the actual failed check and its tool call after two passing checks", async () => {
  const text = "Read three invoices and fix any calculation errors.";
  const requirements = { ref: "requirement:invoice", digest: requirementDigest({ text }), text };
  const signal = new AbortController().signal;
  const requests: ProviderRequest[] = [];
  const captured: string[] = [];
  const turn = createCheckTurn({
    scope: "project:invoice", sessionId: "session:invoice", turnId: "turn:invoice", requirements, text, signal,
    allowance: { modelCalls: 0, executions: 0, tokens: 0 },
    runtime: {
      async check({ input, requirements: standard }) {
        const incorrect = input.tool?.args.index === 3;

        return { ok: true, runs: [{
          runId: incorrect ? "checker-run:failed" : `checker-run:pass-${input.tool?.args.index}`, versionId: "checker:invoice",
          outcome: { kind: "checked", verdict: incorrect
            ? { status: "fail", findings: [{ requirementRef: standard.ref, message: "invoice is one unit high" }] }
            : { status: "pass", findings: [] } },
        }] };
      },
      async capture(experience) {
        captured.push(experience.id);
        return { ok: true };
      },
      async learn() { return { ok: true }; },
    },
    ports: {
      provider: { async *stream(request) { requests.push(request); } },
      tools: {
        snapshot: () => [],
        async cancel() {},
        async execute(call) {
          return { outcome: "result", output: "read", truncated: false,
            value: { content: JSON.stringify({ invoice: call.arguments.index }) } };
        },
      },
      permission: { async request() { return { ticketId: "unused", toolCallId: "unused" }; },
        async awaitDecision() { return { resolution: "denied", scope: "once" }; } },
      profile: { async load() { return EMPTY_PROFILE; } },
    },
    artifacts: { same: (first, second) => first === second, async read() { return undefined; } },
    assess: () => undefined,
    warn: code => assert.fail(code),
    publishResult: () => undefined,
    beginLearning: () => undefined,
  });

  for (const index of [1, 2, 3]) await turn.ports.tools.execute({
    name: "read_file", toolCallId: `tool:invoice-${index}`, arguments: { index },
  }, signal);

  for await (const _event of turn.ports.provider.stream({ attemptId: "next", model: "fixture", messages: [], tools: [] }, signal)) {
    assert.fail("the recording provider emits no stream events");
  }

  assert.equal(captured.length, 3);
  const delivery = requests[0]?.messages[0]?.content;
  assert.equal(typeof delivery, "string");
  assert.match(String(delivery), /invoice is one unit high/);
  assert.match(String(delivery), /"runId":"checker-run:failed","versionId":"checker:invoice","toolCallId":"tool:invoice-3"/);
});
