import type { ToolMessage } from '../../chat/types'
import { record } from '../body-result-call'

const SYNTHESIZE = 'mcp__trylo-body__synthesize_body'

// Discovery and arguments only. Completion state and output stay with the
// message reader, so a recorded result is never parsed or judged here.
export function chainCall(
  tool: string,
  input?: ToolMessage['input'],
): { args: Record<string, unknown> } | undefined {
  let args = input
  if (tool === 'mcp_call_tool') {
    if (
      !record(input) ||
      !Object.hasOwn(input, 'name') ||
      !Object.hasOwn(input, 'arguments') ||
      !record(input.arguments) ||
      typeof input.name !== 'string' ||
      Object.keys(input).some((key) => key !== 'name' && key !== 'arguments')
    )
      return
    tool = input.name
    args = input.arguments
  }

  // Exact names only: a suffix, another server or a nested envelope is a
  // different call. The next layer validates the arguments themselves.
  if (tool !== SYNTHESIZE) return

  // A direct call without an input object still targets this tool; an array
  // or inherited shape is not an argument record.
  if (args === undefined) return { args: {} }
  return record(args) ? { args } : undefined
}
