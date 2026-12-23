import type { ToolMessage } from '../chat/types'

export function record(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === null || prototype === Object.prototype
}

// The provider can wrap a discovered tool. Never match on a suffix, summary,
// or arbitrary text that another tool could also have printed.
export function bodyCall(tool: string, input?: ToolMessage['input']) {
  if (tool === 'mcp_call_tool') {
    if (
      !input ||
      !record(input.arguments) ||
      typeof input.name !== 'string' ||
      Object.keys(input).some((key) => key !== 'name' && key !== 'arguments')
    )
      return
    tool = input.name
    input = input.arguments
  }

  if (tool === 'mcp__trylo-body__simulate_body') {
    return { kind: 'single' as const, label: '模拟搬运', input }
  }
  if (tool === 'mcp__trylo-body__study_bodies') {
    return { kind: 'series' as const, label: '比较搬运方案', input }
  }
  return undefined
}
