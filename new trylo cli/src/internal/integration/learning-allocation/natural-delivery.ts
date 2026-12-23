import type { BoardState } from "../../learning/control/state.js";
import { contentHashOf } from "../../learning/control/hash.js";
import { readToolDeliveries } from "../../learning/agent/subsystems/tool/runtime/central-delivery.js";

type Delivery = ReturnType<typeof readToolDeliveries>[number];

function review({ feedback }: Delivery) {
  if (feedback.outcome === "unknown") return "wait_for_acceptance";
  if (feedback.attribution === "implementation") return "consider_implementation_review";
  if (feedback.attribution === "usage") return "review_delivery_before_rebuild";
  return feedback.outcome === "solved" ? "retain_without_extra_spend" : "wait_for_acceptance";
}

function grantCost(board: BoardState, scope: string, { issueId, grantId }: Delivery) {
  const grant = board.centralLearningGrants?.find(row => row.scope === scope && row.issueId === issueId
    && row.grantId === grantId && row.domain === "tool");
  if (!grant || board.tombstones.some(row => row.entityId === grantId)) return null;

  let reportedTokens = 0, unresolvedReservations = 0;
  for (const reservation of grant.reservations) {
    if (reservation.state === "settled" && reservation.usage?.kind === "reported") reportedTokens += reservation.usage.totalTokens;
    else unresolvedReservations++;
  }
  return { grantId, reportedTokens, unresolvedReservations };
}

/** One current suggestion per issue and exact package. This is descriptive
 * evidence, never a response window, a marginal reward or a spending permit. */
export function naturalToolAdvice(board: BoardState, scope: string, workspaceId: string | undefined, issues: ReadonlySet<string>) {
  if (!workspaceId) return [];
  const groups = new Map<string, Delivery[]>();
  for (const row of readToolDeliveries(board, scope, workspaceId, issues)) {
    const key = contentHashOf([row.issueId, row.versionId]);
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
  }

  return [...groups.values()].map(group => {
    const last = group[group.length - 1]!;
    const { issueId, versionId, current, relation, feedback } = last;
    const tasks = new Set(group.map(row => contentHashOf([row.feedback.sessionId, row.feedback.taskId])));
    const actions = new Set(group.map(review));
    const suggestion = !current ? "withhold_inactive_version"
      : actions.size > 1 ? "compare_conditions_before_spending" : review(last);

    return { issueId, versionId, relation, tasks: tasks.size, suggestion, incrementalGain: null,
      issueGrant: grantCost(board, scope, last), last: { factRef: last.factRef, feedbackId: feedback.feedbackId,
        outcome: feedback.outcome, cost: feedback.observedMetrics?.cost ?? null, unit: "turn_usd" } } as const;
  });
}
