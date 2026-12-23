import { createToolCentralLearning, readToolStageEvidenceRequest } from "../../learning/agent/subsystems/tool/runtime/index.js";
import type { BoardState } from "../../learning/control/state.js";
import { CentralLearningNominationUnavailable, type CentralFundedStage, type CentralLearningExecutionPort } from "./contracts.js";
import { projectToolEvidenceRequest } from "./runtime-tool-evidence.js";

type ToolExecutionOwner = Pick<ReturnType<typeof createToolCentralLearning>, "nominateResult" | "prepare" | "dispatch" | "observe">;
type Options = Parameters<typeof createToolCentralLearning>[0] & { readonly secrets?: readonly string[] };
export type CentralToolExecution = CentralLearningExecutionPort & {
  readEvidenceRequest(board: BoardState, stage: CentralFundedStage): ReturnType<typeof projectToolEvidenceRequest> | undefined;
};

/** The host supplies the existing pipeline composition, preserving its real provider and Permission. */
export function createCentralToolExecutor({ secrets = [], ...options }: Options,
  owner: ToolExecutionOwner = createToolCentralLearning(options)): CentralToolExecution {
  return { domain: "tool", async nominate(signal) {
    signal.throwIfAborted();
    const result = await owner.nominateResult(signal);
    signal.throwIfAborted();
    if (!result.ok) throw new CentralLearningNominationUnavailable("tool", result.reason);
    return result.issueIds;
  }, prepare: owner.prepare, dispatch: owner.dispatch, observe: owner.observe,
  readEvidenceRequest(board, stage) {
    if (!options.authorized()) return undefined;
    const request = readToolStageEvidenceRequest(board, options, stage);
    return request === undefined ? undefined : projectToolEvidenceRequest(request, options.centralScope, secrets);
  } };
}
