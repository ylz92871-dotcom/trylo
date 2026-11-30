import assert from "node:assert/strict";
import { test } from "node:test";
import { compactionWiring, estimatePromptTokens } from "./compaction-wiring.js";
import { runCompactionFor, promptMessages, type CompactionInput } from "../../loop/compact-boundary.js";
import { adoptResumedWindow, createCompactionLedger, journalView } from "../../loop/compact-ledger.js";
import { runTurn } from "../../loop/runner.js";
import { createFakeProvider, createFakePermission, createFakeTools, echoBinding, emptyProfileLoader, toolResult } from "../../loop/fakes.js";
import type { ProviderEvent } from "../../ports/provider.js";
import type { TranscriptItem } from "../../protocol/transcript.js";

function scenario() {
  const transcript: TranscriptItem[] = [{ kind: "user", sequence: 0, text: "Keep the public API compatible. Verify the migration before finishing." }];
  const ledger = createCompactionLedger();
  const input: CompactionInput = {
    transcript, ledger, seedMessages: [], sessionId: "s", contextTokenLimit: 500,
    wiring: compactionWiring({ nowMs: 0, summarize: () => "The task is still in progress." }),
    tools: undefined, reported: undefined,
  };

  return { input, transcript, ledger };
}

test("a short first gap must not disable compaction when the same task later grows", async () => {
  const { input, transcript } = scenario();
  assert.equal((await runCompactionFor(input)).storedWindow, false);
  transcript.push({ kind: "assistant_text", sequence: 1, blockId: "b1", text: "inspection detail ".repeat(100) });
  assert.equal((await runCompactionFor(input)).storedWindow, true);
});

test("one long task can compact repeatedly after each successful reduction", async () => {
  const stages: (readonly ProviderEvent[])[] = Array.from({ length: 8 }, (_, round) => [
    { type: "text_start", blockId: `facts:${round}` },
    { type: "text_delta", blockId: `facts:${round}`, text: "new investigation facts ".repeat(100) },
    { type: "text_end", blockId: `facts:${round}` },
    { type: "tool_call", toolCallId: `check:${round}`, name: "echo", arguments: { value: round } },
    { type: "finish", reason: "tool_calls", rawReason: "tool_calls", requiresFollowUp: true },
  ]);
  stages.push([{ type: "text_delta", blockId: "done", text: "All checks complete." },
    { type: "finish", reason: "stop", rawReason: "stop", requiresFollowUp: false }]);
  const result = await runTurn({ provider: createFakeProvider(stages), profile: emptyProfileLoader(),
    permission: createFakePermission("approved"),
    tools: createFakeTools(Array.from({ length: 8 }, () => toolResult({ ok: true })), [echoBinding({ needsApproval: false })]),
    // The controlled provider uses this declared deterministic token basis.
    compaction: compactionWiring({ nowMs: 0, estimatePromptTokens, summarize: () => "The task is still in progress." }),
  }, { sessionId: "s", turnId: "t", correlationId: "c", text: "Keep the public API compatible. Verify every stage.",
    budget: { contextTokenLimit: 2000 } });

  assert.equal(result.state.terminalReason, "completed");
  assert.equal(result.iterations, 9);
  assert.ok(result.compactions.length >= 2, JSON.stringify({ compactions: result.compactions.length, events: result.envelopes.filter(event => event.kind === "compact" || event.kind === "observation" && event.payload.component === "compaction") }));
  assert.equal(result.transcript.filter(item => item.kind === "tool_result" && item.outcome === "succeeded").length, 8);
});

test("successive compaction and resume retain the original requirements", async () => {
  const { input, transcript, ledger } = scenario();
  const real = { ...input, wiring: compactionWiring({ nowMs: 0 }) };

  await runCompactionFor(real, { force: true });

  for (let round = 1; round <= 3; round += 1) {
    transcript.push({ kind: "user", sequence: round, text: `Continue migration stage ${round}.` });
    assert.equal((await runCompactionFor(real, { force: true })).storedWindow, true);
    assert.match(ledger.window!.summary, /Keep the public API compatible/);
    assert.match(ledger.window!.summary, /Verify the migration/);
    assert.match(ledger.window!.summary, new RegExp(`stage ${round}`));
  }

  const records = journalView("s", transcript, ledger.entries);
  const resumed = createCompactionLedger();

  adoptResumedWindow(resumed, ledger.window, records, transcript);
  transcript.push({ kind: "user", sequence: 4, text: "Now verify the restored session." });
  const resumedInput = { ...real, ledger: resumed };

  await runCompactionFor(resumedInput, { force: true });
  const prompt = promptMessages(resumedInput).map(message => message.content).join("\n");

  assert.match(prompt, /Keep the public API compatible/);
  assert.match(prompt, /verify the restored session/);
});
