import path from "node:path";
import type { Envelope } from "../../protocol/envelope.js";
import type { CliContext } from "./context.js";
import type { RunScaffold } from "./run-command.js";
import { switchEnablesTool } from "../../integration/user-learning/index.js";
import type { TurnHostInput, TurnOutcome } from "./host.js";
import { isLegacyBootstrapText } from "./user-input-source.js";
import { evaluateSchemaOutput } from "../../learning/agent/subsystems/check/index.js";
import { contentHashOf } from "../../learning/control/hash.js";
import { openWorkspaceProductionTools, jsonDeliveryRequirement, recordAndScheduleToolTaskDelivery } from "../../learning/agent/subsystems/tool/runtime/index.js";
import { createToolCandidateExecutor } from "../../adapters/tool-evolution/process-executor.js";
import { createPlatformIsolation } from "../../adapters/sandbox/platform-isolation.js";
import { hostNodeExecutable } from "../../adapters/sandbox/executable.js";
import { tryloHome } from "./session-paths.js";
import { composeAdditionalTools } from "./additional-tools.js";

/** Ordinary run/REPL/TUI share this turn-boundary mount. Learning-off constructs and reads nothing. */
export async function productionToolsForTurn(ctx: Pick<CliContext, "homeDir" | "env" | "now" | "newId" | "stderr" | "toolProduction">,
  scaffold: Pick<RunScaffold, "learning" | "toolSelection" | "toolSelectionCeiling" | "workspaceId" | "sessionId" | "additionalTools">,
  taskSituation?: string) {
  if (scaffold.learning === undefined || !switchEnablesTool(scaffold.learning) || scaffold.toolSelection?.length === 0) return undefined;

  const service = ctx.toolProduction;
  if (service === undefined) {
    ctx.stderr("warning: production_checker_unavailable: production tools unavailable\n");
    return undefined;
  }

  const home = tryloHome(ctx.homeDir, ctx.env), selectedToolNames = scaffold.toolSelectionCeiling ?? scaffold.toolSelection;
  const boardRoot = path.join(home, "learning", "board");
  // One mount per run. An allocated ID is only a lookup key until the Board confirms the whole set.
  const useIds: string[] = [];
  const opened = await openWorkspaceProductionTools({ boardRoot, workspaceId: scaffold.workspaceId,
    ...(taskSituation === undefined ? {} : { taskSituation }),
    ...(selectedToolNames === undefined ? {} : { selectedToolNames }),
    sessionId: scaffold.sessionId, authority: service.authority, executePlan: service.execute, now: ctx.now, newId: () => {
      const id = ctx.newId("tool-use");
      useIds.push(id);
      return id;
    },
    warn: message => ctx.stderr(`warning: ${message}\n`), executor: { execute: (candidate, input, signal) => createToolCandidateExecutor({
      isolation: createPlatformIsolation(ctx.env), nodeExecutable: hostNodeExecutable(),
      scratchRoot: path.join(home, "learning", "tool", "quarantine"), profile: "confined_json_function_v1", timeoutMs: 5000,
    }).execute(candidate, input, signal) } });
  if (!opened.ok) {
    ctx.stderr(`warning: ${opened.code}: production tools unavailable\n`);
    return undefined;
  }

  const tools = scaffold.additionalTools === undefined ? opened.tools : composeAdditionalTools(scaffold.additionalTools, opened.tools);

  // A continuation can end with "stop" even though lastMessage only contains its tail.
  // Only observe boundary facts. Do not reconstruct a reply from preceding text.
  let boundary: "current" | "truncated" | "superseded" = "current";
  function observeDelivery(event: Envelope) {
    if (event.sessionId !== scaffold.sessionId || boundary === "superseded") return;
    if (event.kind === "user_correction") boundary = "superseded";
    else if (event.kind === "tool_use") boundary = "current";
    else if (event.kind === "stream_end" && event.payload.reason === "length") boundary = "truncated";
    else if (event.kind === "terminal" && event.payload.cause === "output_tokens_exhausted") boundary = "truncated";
  }

  async function assessDelivery(turn: TurnHostInput, finished: TurnOutcome) {
    if (useIds.length === 0 || turn.cancelSignal?.aborted || turn.userSourceAvailable === false || isLegacyBootstrapText(turn.text)) return;
    const { result } = finished;
    if (boundary === "superseded" || result.status === "cancelled" || turn.sessionId !== result.sessionId || turn.turnId !== result.turnId) return;

    const terminal = boundary === "truncated" || result.finishReason === "length" ? "truncated"
      : result.status === "completed" && result.finishReason === "stop" ? "delivered" : "interrupted";
    const schema = turn.responseSchema;
    const requirement = jsonDeliveryRequirement(turn.text, schema !== undefined);
    if (requirement === undefined) return;

    try {
      const saved = await recordAndScheduleToolTaskDelivery(boardRoot, {
        workspaceId: turn.workspaceId, sessionId: result.sessionId, taskId: result.turnId, useIds, requirement,
        terminal, answer: result.lastMessage,
        ...(schema === undefined ? {} : { schema: { digest: contentHashOf(schema), assess: value => evaluateSchemaOutput(schema, value).status } }),
        ...(result.costUsd === undefined ? {} : { cost: result.costUsd }),
      }, new Date(ctx.now()).toISOString());
      const code = !saved.ok ? saved.code : saved.learning.kind === "unavailable" ? saved.learning.code : undefined;
      if (code !== undefined) ctx.stderr(`warning: tool_delivery_feedback_unavailable (${code})\n`);
    } catch {
      // The user already has the terminal result. Never resend the task or its side effects.
      ctx.stderr("warning: tool_delivery_feedback_unavailable\n");
    }
  }

  return { tools, close: opened.close, observeDelivery, assessDelivery };
}
