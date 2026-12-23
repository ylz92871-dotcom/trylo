import assert from "node:assert/strict";
import test from "node:test";
import type { Envelope, JsonObject } from "../../protocol/envelope.js";
import { createToolRewardSensor } from "./journal-sensor.js";

function envelope(sequence: number, kind: string, payload: JsonObject): Envelope {
  return { protocolVersion: "0.0", eventId: `event-${sequence}`, sequence, producerId: "execution",
    producerSequence: sequence, sessionId: "session", turnId: "turn", attemptId: "attempt",
    timestamp: new Date(1000 + sequence).toISOString(), kind, payload };
}

function measuredAttribution(code: string): { readonly value: number; readonly attribution: string } {
  const sensor = createToolRewardSensor({ scope: "workspace", environment: "fixture-v1" });
  const use = sensor.capture(envelope(1, "tool_use", { toolCallId: "call-1", name: "mcp_call_tool" }));
  const closed = sensor.capture(envelope(2, "tool_result", { toolCallId: "call-1", status: "failed", code }));

  assert.equal(use[0]?.kind, "exposure");
  assert.equal(closed[0]?.kind, "feedback");
  if (closed[0]?.kind !== "feedback" || closed[0].feedback.outcome.kind !== "measured") throw new Error("feedback_missing");

  return { value: closed[0].feedback.outcome.value, attribution: closed[0].feedback.attribution.kind };
}

test("a pre-execution refusal keeps full negative weight but is not blamed on the tool", () => {
  assert.deepEqual(measuredAttribution("invalid_arguments"), { value: -1, attribution: "external" });
});

test("an execution failure keeps the unresolved blame question", () => {
  assert.deepEqual(measuredAttribution("tool_crashed"), { value: -1, attribution: "unresolved" });
});
