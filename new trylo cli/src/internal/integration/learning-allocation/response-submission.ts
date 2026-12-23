import { createBoardReader } from "../../adapters/learning-store/file-event-store.js";
import type { BoardState } from "../../learning/control/state.js";
import { createRewardV2BoardPort, RewardV2BoardError } from "../reward/v2-board-port.js";
import { planCentralResponseStudy, type CentralResponseStudy } from "./response-study.js";

/** Only an uninterrupted prefix of this exact two-fact submission can be
 * resumed. In particular no intervening task result may precede assignment. */
function recoverPlan(board: BoardState, study: CentralResponseStudy) {
  const count = board.sequence - study.expectedSequence;
  if (count === 0) return planCentralResponseStudy(board, study);

  const stale = { status: "stale" as const };
  if (count !== 1 && count !== 2) return stale;
  const facts = board.rewardV2Facts ?? [];
  const suffix = facts.filter(row => row.sequence > study.expectedSequence);
  if (suffix.length !== count || suffix[0]?.kind !== "learning_decision") return stale;

  // The suffix consists entirely of opaque RewardV2 appends, so the financial
  // and execution state is the same at both boundaries.
  const plan = planCentralResponseStudy({ ...board, sequence: study.expectedSequence,
    rewardV2Facts: facts.slice(0, -count) }, study);
  if (plan.status !== "ready" || suffix.some((row, index) => row.id !== plan.facts[index]?.id
    || row.payloadJson !== plan.facts[index]?.payloadJson || row.algorithmVersion !== plan.facts[index]?.algorithmVersion
    || row.scope !== plan.facts[index]?.scope || row.kind !== plan.facts[index]?.kind)) return stale;

  return count === plan.facts.length ? { status: "previous" as const, receipt: plan.receipt }
    : { ...plan, facts: plan.facts.slice(count) };
}

export async function registerCentralResponse(boardRoot: string, enabled: () => boolean, input: CentralResponseStudy,
  signal?: AbortSignal) {
  if (!enabled()) return { status: "disabled" as const };
  if (signal?.aborted) return { status: "cancelled" as const };

  const study = structuredClone(input);
  const loaded = await createBoardReader(boardRoot).load();
  if (!loaded.ok) return { status: "rejected" as const, reason: loaded.reason };

  const plan = recoverPlan(loaded.state, study);
  if (plan.status !== "ready") return plan;

  const port = createRewardV2BoardPort(boardRoot, enabled);
  let sequence = loaded.state.sequence;

  try {
    for (const fact of plan.facts) {
      const result = await port.append(sequence, fact, signal);
      if (result.status === "stale" || result.idempotent || result.revision !== sequence + 1) return { status: "stale" as const };
      sequence = result.revision;
    }
  } catch (error) {
    if (!(error instanceof RewardV2BoardError)) throw error;
    return { status: "unconfirmed" as const, reason: error.reason, receipt: plan.receipt };
  }

  return { status: "registered" as const, receipt: plan.receipt };
}
