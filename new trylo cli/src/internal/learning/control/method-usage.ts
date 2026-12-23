import { currentMethodObservations, type BoardState } from "./state.js";

export type MethodUsage = {
  readonly turns: ReadonlySet<string>;
  readonly helpedTurns: ReadonlySet<string>;
  readonly lastSeq: number;
  readonly lastUsedAt: string;
};

/** Count real opportunities per turn/version; silence contributes no helped verdict. */
export function methodUsageOf(state: BoardState): ReadonlyMap<string, MethodUsage> {
  const usage = new Map<string, {
    turns: Set<string>; helpedTurns: Set<string>; lastSeq: number; lastUsedAt: string;
  }>();

  state.fieldings.forEach((item, index) => {
    const current = usage.get(item.versionId) ?? {
      turns: new Set<string>(), helpedTurns: new Set<string>(), lastSeq: 0, lastUsedAt: item.recordedAt,
    };

    current.turns.add(item.turnId);
    current.lastSeq = index + 1;
    current.lastUsedAt = item.recordedAt;
    usage.set(item.versionId, current);
  });

  function credit(versionId: string, turnId: string) {
    const prior = usage.get(versionId);
    if (prior?.turns.has(turnId)) prior.helpedTurns.add(turnId);
  }

  // Fold revisions before deduplicating turns. A correction replaces only
  // its own opportunity and source, even when several share the same turn.
  const observations = currentMethodObservations(state);
  for (const item of observations) {
    if (item.outcome === "helped") credit(item.versionId, item.taskId);
  }

  const covered = reportedDeliveries(state, observations);
  for (const item of state.feedbacks) {
    if (item.observation !== undefined || !item.helped) continue;
    if (item.exposureId !== undefined && covered.has(JSON.stringify([item.versionId, item.turnId, item.exposureId]))) continue;
    credit(item.versionId, item.turnId);
  }

  return usage;
}

// A repeated delivery can carry a bare boolean even on a modern Board.
// Only a persisted binding can identify it as part of an existing report.
function reportedDeliveries(state: BoardState, observations: ReturnType<typeof currentMethodObservations>): Set<string> {
  const reports = new Set(observations.filter(item => item.source === "self_report")
    .map(item => JSON.stringify([item.versionId, item.taskId, item.opportunityId])));
  const covered = new Set<string>();
  for (const { versionId, turnId, binding, exposureId } of state.fieldings) {
    if (binding !== undefined && reports.has(JSON.stringify([versionId, turnId, binding.context.opportunityId]))) {
      covered.add(JSON.stringify([versionId, turnId, exposureId]));
    }
  }
  return covered;
}
