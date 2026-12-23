import assert from "node:assert/strict";
import test from "node:test";
import type { MethodFeedback } from "./contracts.js";
import { contentHashOf } from "./hash.js";
import { methodUsageOf } from "./method-usage.js";
import { emptyBoardState } from "./state.js";

const recordedAt = "2026-12-12T00:00:00.000Z";
const first = {
  observationId: "observation", taskId: "turn", versionId: "version", opportunityId: "opportunity",
  source: "self_report", sequence: 1, revision: 0, scopeId: "workspace", features: { format: "plain" },
  adoption: "displayed", outcome: "helped",
} as const;

function boardWith(...observations: NonNullable<MethodFeedback["observation"]>[]) {
  const ids = { turnId: first.taskId, versionId: first.versionId, exposureId: "exposure", recordedAt };
  return { ...emptyBoardState(), fieldings: [{ ...ids, proposalId: "proposal", beat: 1, requestId: "request", scope: first.scopeId }],
    feedbacks: observations.map(observation => ({ ...ids, observation, helped: observation.outcome === "helped" })) };
}

test("replaying corrected method feedback leaves the original history and hash intact", () => {
  const board = boardWith(first, { ...first, revision: 1, outcome: "unhelpful" });
  const hash = contentHashOf(board);
  const usage = methodUsageOf(board).get(first.versionId);

  assert.ok(usage);
  assert.deepEqual([...usage.turns], [first.taskId]);
  assert.equal(usage.helpedTurns.size, 0);
  assert.equal(contentHashOf(board), hash);
  assert.equal(board.feedbacks.length, 2);
});

test("retention rejects conflicting verdicts, changed identity and invalid observation data", () => {
  assert.throws(() => methodUsageOf(boardWith(first, { ...first, outcome: "unknown" })), /conflicting_revision/);
  assert.throws(() => methodUsageOf(boardWith(first, { ...first, revision: 1, scopeId: "other" })), /immutable_observation_identity/);
  assert.throws(() => methodUsageOf(boardWith({ ...first, revision: -1 })), /invalid_observation/);
});
