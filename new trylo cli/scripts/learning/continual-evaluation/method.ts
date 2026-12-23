import { createMethodBoardWriter, variantsOf } from "../../../src/internal/learning/agent/subsystems/method/adapters/board-writer.js";
import { createMethodBoard } from "../../../src/internal/learning/agent/subsystems/method/orchestration/board.js";
import { nicheOf } from "../../../src/internal/learning/agent/subsystems/method/domain/niche.js";
import { DEFAULT_METHOD_GRANT, type MethodCard } from "../../../src/internal/learning/agent/subsystems/method/domain/contracts.js";
import { contentHashOf } from "../../../src/internal/learning/control/hash.js";
import { type Family } from "./cases/corpus.js";
import { catalog, controls, initial, type Arm, type Source } from "./protocol.js";
import { at, load } from "./store.js";

export type Proposal = { id: string; family: Family; hint: string };
export async function commit(root: string, proposal: Proposal, step: number) {
  const { id, family, hint } = proposal;
  const card: MethodCard = { schemaVersion: 1, hint, appliesWhen: { tools: [catalog[family]] }, labels: [],
    lineage: { createdFrom: { turnId: id, beat: 1, reason: "containment" } } };
  const versionId = "method:" + contentHashOf(card);
  const result = await createMethodBoardWriter(root).commitCard({ card, versionId, nicheId: nicheOf(card),
    proposalId: "proposal:" + id, evidenceId: "admission:" + id, writeId: id,
    sample: "controlled:" + id, observedAt: at(step) });
  if (!result.ok) throw new Error(result.reason);
  if (result.duplicate) throw new Error("duplicate proposal");
  return versionId;
}

export async function snapshot(root: string) {
  const state = await load(root), archive = variantsOf(state);
  return { sequence: state.sequence, assets: archive.length, assetBytes: Buffer.byteLength(JSON.stringify(archive)),
    archiveHash: contentHashOf(archive), boardHash: contentHashOf(state), fieldings: state.fieldings.length };
}

export async function initialize(root: string) {
  for (const proposal of initial) await commit(root, proposal, 0);
  return snapshot(root);
}

export type Slot = { version: string | null; proposal: string | null; niche: string | null;
  hint: string | null; message: string | null; source: Source; why: string };

export async function select(root: string, arm: Arm, task: { id: string; family: Family },
    sources: ReadonlyMap<string, Source>): Promise<Slot> {
  const empty = { version: null, proposal: null, niche: null, hint: null, message: null, source: "none" } as const;
  if (arm === "A" || arm === "B") return { ...empty, why: "off" };
  const writer = createMethodBoardWriter(root);
  const observations: string[] = [];
  const board = createMethodBoard({ archive: writer, now: () => at(0),
    grant: { ...DEFAULT_METHOD_GRANT, slotChars: controls.slotChars, slotCards: controls.slotCards },
    emit: (kind, details) => observations.push(JSON.stringify({ kind, details })) });
  const delivery = await board.requestSlot({ turnId: task.id, beat: 1,
    toolNames: [catalog[task.family]], availableChars: controls.slotChars });
  const receipt = delivery?.receipts[0];
  if (!receipt) return { ...empty, why: observations.join(" ") || "empty_slot" };
  const loaded = await writer.load();
  if (!loaded.ok) throw new Error(loaded.reason);
  const item = loaded.variants.find(candidate => candidate.versionId === receipt.versionId);
  if (!item || !delivery?.message.content.includes(item.card.hint)) throw new Error("method delivery mismatch");
  const source = sources.get(item.proposalId);
  if (!source) throw new Error("unrecorded method origin");
  return { version: item.versionId, proposal: item.proposalId, niche: receipt.nicheId,
    hint: item.card.hint, message: delivery.message.content, source, why: "selected" };
}
