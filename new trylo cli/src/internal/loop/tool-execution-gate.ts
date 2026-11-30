import { type ParallelGate } from "../domain/parallel-gate.js";
import type { ToolOutcome } from "../ports/tools.js";
import type { LoopPorts } from "./runner.js";
import { lookupToolBinding } from "./tool-boundary.js";
import { executeToolOnly, type ToolExecutionCall } from "./tool-execution.js";
import { type ToolRunnerHost } from "./tool-runner.js";

export async function prepareToolWrite(
  ports: LoopPorts,
  host: ToolRunnerHost,
  call: ToolExecutionCall | undefined,
): Promise<void> {
  if (call === undefined) return;
  const lookup = lookupToolBinding(ports.tools, call.name);
  if (lookup.kind !== "unavailable" && lookup.binding.sideEffect === "workspace_write")
    await host.beforeWrite(call.name);
}

export function executionCallOf(host: ToolRunnerHost, toolCallId: string): ToolExecutionCall | undefined {
  const call = host.callFor(toolCallId);
  return call === undefined
    ? undefined
    : { toolCallId, name: call.name, arguments: call.arguments };
}

/**
 * One call under the gate. The lock is held across the execution only — never
 * across the settling — because the results are written later and in order;
 * holding it longer would make the batch a queue again.
 */
export async function executeUnderGate(
  ports: LoopPorts,
  gate: ParallelGate,
  host: ToolRunnerHost,
  call: ToolExecutionCall | undefined,
  cancelled: () => boolean,
): Promise<ToolOutcome> {
  if (call === undefined) {
    return { outcome: "unknown", code: "unknown_tool_call", message: "unknown_tool_call" };
  }

  const lookup = lookupToolBinding(ports.tools, call.name);
  if (lookup.kind === "unavailable") return lookup.outcome;

  const release = await (lookup.binding.parallelSafe === true ? gate.read() : gate.write());

  try {
    if (cancelled()) return { outcome: "cancelled" };

    if (lookup.binding.sideEffect === "workspace_write") {
      await host.beforeWrite(call.name);
    }
    if (cancelled()) return { outcome: "cancelled" };

    return await executeToolOnly(ports.tools, call, host.abortSignal,
      host.cancelSignal === undefined ? undefined : { signal: host.cancelSignal, emit: host.emit });
  } finally {
    release();
  }
}
