import { canonicalJson, contentHashOf } from "../../learning/control/hash.js";
import type { BoardState } from "../../learning/control/state.js";
import { isCentralLearningSourceContext, type CentralLearningSourceContext } from "../../learning/control/source-context.js";
import { isCentralLearningOperation, isCentralRuntimeMaterial, isCentralRuntimeReferences } from "../../learning/central/runtime/validation.js";
import { lookupCentralRuntimeRecords } from "../../learning/central/runtime/records.js";
import { identity } from "../../validation/json-shape.js";
import { centralResearchReadSourceSignatures, centralResearchSourcePage } from "./research-intake-episode-sources.js";
import { CentralResearchIntakeError } from "./research-intake-common.js";

function packet(context: CentralLearningSourceContext | undefined) {
  if (!isCentralLearningSourceContext(context) || context.ref !== `central-runtime-context:${contentHashOf(context.text)}`) return undefined;

  let body: unknown;
  try { body = JSON.parse(context.text); }
  catch { return undefined; } // Free text is not an authenticated runtime packet.

  if (typeof body !== "object" || body === null || !("type" in body) || body.type !== "central_runtime_learning_signal"
    || !("schemaVersion" in body) || body.schemaVersion !== 1 || !("intent" in body)
    || typeof body.intent !== "object" || body.intent === null || !("intentId" in body.intent) || !identity(body.intent.intentId)
    || !("operation" in body) || !isCentralLearningOperation(body.operation)
    || !("materials" in body) || !Array.isArray(body.materials) || !body.materials.every(isCentralRuntimeMaterial)) return undefined;

  const refs = new Set(body.operation.sourceRefs);
  if ("sourceRefs" in body.intent && isCentralRuntimeReferences(body.intent.sourceRefs)) {
    for (const ref of body.intent.sourceRefs) refs.add(ref);
  }

  return { intentId: body.intent.intentId, materials: body.materials, refs };
}

/** A new source is a reason to reconsider a question, never a judgment that it
 * is answered. The original research reader owns unit/edition and page identity. */
export function hasNewToolRuntimeSource(board: BoardState, scope: string, previous: CentralLearningSourceContext | undefined,
  current: CentralLearningSourceContext | undefined): boolean {
  if (previous?.ref === current?.ref) return false;

  const before = packet(previous), after = packet(current);
  if (!before || !after || before.intentId !== after.intentId) return false;

  const hidden = new Set(board.tombstones.map(row => row.entityId));
  if (hidden.has(after.intentId)) return false;

  const candidates = after.materials.filter(row => row.kind === "source" && row.ref.startsWith("central-source-page:")
    && after.refs.has(row.ref) && !hidden.has(row.ref) && !row.sourceRefs.some(ref => hidden.has(ref)));
  if (!candidates.length) return false;

  const originals = lookupCentralRuntimeRecords(board.rewardV2Facts ?? [], scope, board.sequence,
    candidates.map(row => ({ kind: "material", ref: row.ref })));

  try {
    const seen = new Set(centralResearchReadSourceSignatures(before.materials, scope, { board }));
    return candidates.some((row, index) => {
      const original = originals[index];
      if (original?.status !== "found" || canonicalJson(original.value) !== canonicalJson(row)) return false;

      const page = centralResearchSourcePage(row, scope, { board });
      if (!page || [page.ref, page.originalRef, page.coordinate.runId, page.originalSource?.ref, page.originalSource?.runId]
        .some(ref => ref !== undefined && hidden.has(ref))) return false;

      return centralResearchReadSourceSignatures([row], scope, { board }).some(key => !seen.has(key));
    });
  } catch (error) {
    if (error instanceof CentralResearchIntakeError) return false;
    throw error;
  }
}
