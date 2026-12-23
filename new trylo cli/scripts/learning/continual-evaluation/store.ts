import { createBoardReader, withBoardWriter } from "../../../src/internal/adapters/learning-store/file-event-store.js";
import type { RewardV2Draft } from "../../../src/internal/learning/reward/v2-facts.js";

export const scope = "workspace:continual-offline";
export const at = (step: number) => new Date(Date.UTC(2026, 11, 12, 0, step)).toISOString();

export async function load(root: string) {
  const result = await createBoardReader(root).load();
  if (!result.ok) throw new Error(result.reason);
  return result.state;
}

export async function append(root: string, facts: readonly RewardV2Draft[], step: number) {
  const saved = await withBoardWriter(root, async store => {
    const current = await store.load();
    if (!current.ok) return current;
    let expectedSequence = current.state.sequence;
    for (const fact of facts) {
      const changed = await store.apply({ type: "record_reward_v2_fact", expectedSequence, issuedAt: at(step),
        commandId: "fact:" + fact.id, fact });
      if (!changed.ok) return changed;
      if (changed.idempotent) throw new Error("duplicate planned fact");
      expectedSequence = changed.state.sequence;
    }
    return { ok: true } as const;
  });
  if (!saved.ok) throw new Error(saved.reason);
}
