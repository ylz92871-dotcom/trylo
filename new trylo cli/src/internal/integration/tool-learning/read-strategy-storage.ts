import { stat } from "node:fs/promises";
import { createBoardReader, withBoardWriter } from "../../adapters/learning-store/file-event-store.js";
import type { ReadStrategyStorage } from "../../learning/agent/subsystems/tool/read-strategy/runtime/archive.js";
import { createRewardBoardPort } from "../reward/board-port.js";

/** Bind the read strategy to the canonical Board and its command guard. */
export function createFileReadStrategyStorage(root: string): ReadStrategyStorage {
  return {
    async readBoard() {
      try {
        if (!(await stat(root)).isDirectory()) throw new Error("routing_board:not_directory");
      } catch (error) {
        // An absent learning directory is an empty archive; other IO faults are unavailable.
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      }

      const read = await createBoardReader(root).load();
      if (!read.ok) throw new Error(`routing_board:${read.reason}`);

      return read.state;
    },
    writeBoard: (run, canWrite) => withBoardWriter(root, run, { commandGuard: canWrite }),
    rewardLedger: canWrite => createRewardBoardPort(root, {}, canWrite),
  };
}
