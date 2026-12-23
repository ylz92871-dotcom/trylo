import type { SetMethodRetentionCommand } from "./commands.js";
import { fail, nextSeq, succeed, type ReduceResult } from "./result.js";
import type { BoardState } from "./state.js";
import { isMethodRetention } from "./contracts.js";
import { effectiveRetentionLayer, nextMethodLayer } from "./method-retention-policy.js";
import { methodUsageOf, type MethodUsage } from "./method-usage.js";

// Old logs admitted promotions using every historical positive. Reconstruct
// that decision only for replay. Live projections always use current verdicts.
function legacyHelped(state: BoardState, versionId: string, usage: MethodUsage): number {
  const turns = new Set<string>();
  for (const row of state.feedbacks) {
    if (row.versionId === versionId && row.helped && usage.turns.has(row.turnId)) turns.add(row.turnId);
  }
  return turns.size;
}

export function applySetMethodRetention(state: BoardState, command: SetMethodRetentionCommand,
  origin: "live" | "recorded" = "live"): ReduceResult {
  const record = command.record;
  if (!isMethodRetention(record)) return fail(state, "invalid_method_retention", command.commandId);

  if (!state.assets.some(asset => asset.versionId === record.versionId)) {
    return fail(state, "asset_not_found", record.versionId);
  }

  const previous = state.methodRetentions?.find(item => item.versionId === record.versionId);
  const usage = methodUsageOf(state).get(record.versionId);
  const before = effectiveRetentionLayer(previous?.layer, usage);
  const promotion = (helped: number) => nextMethodLayer({ layer: previous?.layer ?? "working",
    fielded: usage?.turns.size ?? 0, helped, lastUsedAt: usage?.lastUsedAt, at: record.recordedAt });
  const legalLayer = record.layer === promotion(usage?.helpedTurns.size ?? 0) ||
    (origin === "recorded" && usage !== undefined && record.layer === "middle" &&
      record.layer === promotion(legacyHelped(state, record.versionId, usage)));
  const eviction = before === "working" && record.layer === "working" && record.retention === "evicted";
  if (previous?.retention === "evicted" || (!eviction && (!legalLayer || record.retention !== "retained")) ||
      typeof record.recordedAt !== "string" || !Number.isFinite(Date.parse(record.recordedAt))) {
    return fail(state, "invalid_method_retention", record.versionId);
  }

  return succeed(state, command.commandId, [{
    type: "method_retention_changed", sequence: nextSeq(state), commandId: command.commandId,
    occurredAt: command.issuedAt, record,
  }], { methodRetentions: [...(state.methodRetentions ?? []).filter(item => item.versionId !== record.versionId), record] });
}
