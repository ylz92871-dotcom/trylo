// Trylo Desktop — which orchestration calls still earn a visible receipt.
//
// A successful collaboration is represented by the compact roster entry, so
// routine bookkeeping calls (waiting, follow-up input, release) would duplicate
// it. The call that CREATED the teammate is different: it is the moment the
// main agent delegated work, and hiding it left the reasoning panel and the
// process block with no record that a subagent had been called at all.
// Failures and interruptions always stay visible.

import type { ToolMessage } from './types';

const BOOKKEEPING_TOOLS = new Set([
  'spawn_agent',
  'send_input',
  'wait_agent',
  'close_agent',
  'resume_agent',
  'Agent',
  'Task',
]);

const SPAWN_TOOLS = new Set(['spawn_agent', 'delegate_subagent', 'Agent', 'Task']);

/** The delegation call itself — the one that starts a teammate. */
export function isSubagentSpawnCall(tool: Pick<ToolMessage, 'tool'>): boolean {
  return SPAWN_TOOLS.has(tool.tool);
}

/** True when a successful bookkeeping receipt is replaced by the roster entry. */
export function suppressesOrchestrationReceipt(tool: ToolMessage): boolean {
  return BOOKKEEPING_TOOLS.has(tool.tool)
    && !SPAWN_TOOLS.has(tool.tool)
    && tool.status !== 'error'
    && tool.status !== 'interrupted';
}
