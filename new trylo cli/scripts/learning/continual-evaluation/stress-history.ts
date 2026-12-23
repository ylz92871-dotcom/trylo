/** Synthetic Board load only. Each five-record chain represents one decision,
 * two source units, one revision and one derived hypothesis. No scored tasks. */
import { join } from "node:path";
import { mkdir } from "node:fs/promises";
import { encodeRecord } from "../../../src/internal/adapters/learning-store/codec.js";
import { BOARD_LOG_FILE } from "../../../src/internal/adapters/learning-store/board-replay.js";
import { buildOrganizationRecord, type OrganizationFeedback } from "../../../src/internal/learning/central/organization/index.js";
import { reduce } from "../../../src/internal/learning/control/reducer.js";
import { emptyBoardState } from "../../../src/internal/learning/control/state.js";
import { saveText } from "./evidence.js";

export const stressScope = "repo:synthetic-continual-stress";
export const stressSizes = [100, 1000, 10000] as const;
export type StressSize = typeof stressSizes[number];

const topics = [
  ["manifest", "preserve rejected row spacing"],
  ["pagination", "check terminal cursor before resuming"],
  ["workflow", "validate stage dependencies"],
  ["preference", "confirm decimal precision"],
  ["skill", "check the format exception"],
  ["delegation", "verify handoff receipt ownership"],
] as const;

function chain(index: number) {
  const [topic, instruction] = topics[index % topics.length]!;
  const threshold = 10 + Math.floor(index / topics.length) * 5;
  const conditions = `During ${topic} review of batches above ${threshold} items`;
  const decisionRef = `decision:${index}`;
  const sourceRefs = [`fixture:${topic}:${threshold}`];
  const conditionKeys = [topic, `batch-above:${threshold}`];
  const decision = buildOrganizationRecord(stressScope, {
    kind: "decision", decisionRef, purposeRef: `purpose:${topic}`,
    context: { purpose: conditions, conditionKeys, known: [], residual: [instruction] },
    program: { programRef: `program:${topic}`, depth: "inspect the local rule", timing: "now" },
    expectation: { change: instruction, uncertainties: ["threshold may change"] },
    alternatives: [], issueRefs: [], stageRefs: [], sourceRefs, experienceUse: null,
  });
  const correction: OrganizationFeedback = {
    kind: "feedback", decisionRef, unitRef: `revision:${index}`, sourceRefs, supersedes: null,
    result: { kind: "correction", statement: instruction, conditions },
  };
  const original = buildOrganizationRecord(stressScope, correction);
  const hypothesis = buildOrganizationRecord(stressScope, {
    kind: "knowledge", knowledgeId: `rule:${topic}:${threshold}`, supersedes: null, state: "proposed",
    statement: instruction, conditions, conditionKeys, exceptions: "site policy revoked", exceptionKeys: ["revoked"],
    implication: "inspect latest correction", supportFactIds: [original.id], counterexampleFactIds: [],
  });
  const revised = buildOrganizationRecord(stressScope, {
    ...correction, supersedes: original.id,
    result: { kind: "correction", statement: instruction, conditions: `${conditions}, up to ${threshold + 5} items only` },
  });
  const cost = buildOrganizationRecord(stressScope, {
    kind: "feedback", decisionRef, unitRef: `cost:${index}`, sourceRefs, supersedes: null,
    result: { kind: "cost", usage: { kind: "unknown", reason: "synthetic history without billing" } },
  });
  return [decision, original, hypothesis, revised, cost];
}

export function stressDrafts(size: StressSize) {
  if (!stressSizes.includes(size)) throw new Error("unregistered stress size");
  return Array.from({ length: size / 5 }, (_, index) => chain(index)).flat();
}

/** Fixture ingestion exercises the canonical reducer and codec in memory.
 * Load cost excludes corpus preparation and does not measure writer throughput. */
export async function stageHistory(size: StressSize, scratchRoot: string) {
  const drafts = stressDrafts(size);
  const root = join(scratchRoot, "stress-" + size);
  await mkdir(root);
  let state = emptyBoardState();
  const lines: string[] = [];
  for (const fact of drafts) {
    const commandId = `rw2:${fact.id}`;
    const command = { type: "record_reward_v2_fact" as const, commandId, issuedAt: fact.id, expectedSequence: state.sequence, fact };
    const result = reduce(state, command);
    if (!result.ok) throw new Error(result.reason);
    if (result.idempotent) throw new Error("duplicate stress fact");
    state = result.state;
    lines.push(encodeRecord({ sequence: state.sequence, commandId, command, events: result.events }));
  }

  const raw = lines.join("");
  return { root, sha256: saveText(root, BOARD_LOG_FILE, raw), logBytes: Buffer.byteLength(raw) };
}
