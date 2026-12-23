import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionRecord } from "../../ports/session.js";
import type { ProviderPort } from "../../ports/provider.js";
import { createNormalTaskContentRuntime } from "./task-runtime.js";

const at = "2026-12-14T09:00:00.000Z";
const sessionId = "boundary-session";

function records(): SessionRecord[] {
  return [
    { formatVersion: "1", sequence: 0, type: "session_start", sessionId, at,
      payload: { fingerprint: { schemaVersion: "1", workspaceId: "workspace:boundary", providerId: "fixture", model: "fixture", toolCatalogHash: "tools" } } },
    { formatVersion: "1", sequence: 1, type: "transcript_item", sessionId, turnId: "first", at,
      payload: { kind: "user", sequence: 0, text: "Review the boundary behavior." } },
    { formatVersion: "1", sequence: 2, type: "envelope", sessionId, turnId: "first", at,
      payload: { envelope: { protocolVersion: "0.0", sequence: 2, producerSequence: 2, eventId: "evt-ghost",
        producerId: "loop", timestamp: at, sessionId, turnId: "first", attemptId: "attempt-1",
        kind: "tool_result", payload: { toolCallId: "ghost", status: "failed", code: "tool_crashed" } } } },
  ];
}

test("one unreadable feedback source warns once per turn, not once per provider request", async () => {
  const root = await mkdtemp(join(tmpdir(), "trylo-reference-boundary-"));
  const raw = records();
  const session = {
    readRecords: async () => ({ ok: true as const, view: { records: raw, tornTail: false } }),
    append: async () => ({ ok: true as const, sequence: raw.length }),
  };
  const runtime = createNormalTaskContentRuntime({ boardRoot: join(root, "board"), scope: "workspace:boundary", domain: "tool",
    session, sessionId, turnId: "first", enabled: () => true, now: () => Date.parse(at) });
  const provider: ProviderPort = { async *stream() {
    yield { type: "stream_start", providerId: "local-contract", model: "local-contract", warnings: [] };
    yield { type: "finish", reason: "stop", rawReason: "stop", requiresFollowUp: false };
  } };
  const warnings: string[] = [];
  const wrapped = runtime.withAutomaticReferences(provider, 20000);

  try {
    for (let iteration = 0; iteration < 3; iteration += 1) {
      for await (const event of wrapped.stream({ attemptId: `attempt-${iteration}`,
        model: "local-contract", messages: [{ role: "user", content: "Review the boundary behavior." }], tools: [] },
        new AbortController().signal)) {
        if (event.type === "warning") warnings.push(event.code);
      }
    }

    assert.deepEqual(warnings, ["content_reference_degraded"]);

    const reference = await runtime.referenceForTask(20000, new AbortController().signal);

    assert.ok(reference.ok, JSON.stringify(reference));
    assert.equal(reference.degradations?.[0]?.component, "feedback");
    assert.equal(reference.degradations?.[0]?.reason, "source_response_without_request");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
