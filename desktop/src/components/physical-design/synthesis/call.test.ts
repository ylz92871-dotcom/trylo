import { describe, expect, it } from 'vitest'
import { chainCall } from './call'

const TOOL = 'mcp__trylo-body__synthesize_body'

// Verbatim compact `input` objects from
// _workspace/artifacts/trylo-body-synthesis-20261212/cases/{pivot,blind}.json.
// Keeping the recorded bytes lets the evidence script compare them directly.
function sample(json: string): Record<string, unknown> {
  return JSON.parse(json)
}
const PIVOT = sample('{"task":{"start_mm":[-80,0],"target_mm":[80,0]}}')
const BLIND = sample('{"task":{"start_mm":[-80,0],"target_mm":[80,0]},"world":{"blind":true}}')

// The public type admits only argument records. These probes exercise the
// runtime shapes a provider can still send, which recognition must reject.
function raw(value: unknown): Record<string, unknown> {
  return value as Record<string, unknown>
}

function envelope(args: unknown, extra: Record<string, unknown> = {}) {
  return { name: TOOL, arguments: args, ...extra }
}

describe('built-in synthesize_body calls', () => {
  it('preserves the recorded pivot arguments without filling defaults', () => {
    const call = chainCall(TOOL, PIVOT)
    expect(call).toEqual({ args: PIVOT })
    expect(call?.args).toBe(PIVOT)
    expect(call?.args).not.toHaveProperty('resources')
    expect(call?.args).not.toHaveProperty('world')
  })

  it('preserves an explicit blind world', () => {
    expect(chainCall(TOOL, BLIND)?.args).toBe(BLIND)
    expect(chainCall(TOOL, BLIND)?.args).toEqual(BLIND)
  })

  it('treats empty and missing arguments as an empty set', () => {
    expect(chainCall(TOOL, {})).toEqual({ args: {} })
    expect(chainCall(TOOL)).toEqual({ args: {} })
  })

  it('accepts a null-prototype record', () => {
    const args = Object.assign(Object.create(null) as Record<string, unknown>, PIVOT)
    expect(chainCall(TOOL, args)?.args).toBe(args)
  })

  it('keeps an output selection untouched instead of reading it', () => {
    const args = { ...PIVOT, output: 'model' }
    expect(chainCall(TOOL, args)?.args).toBe(args)
  })
})

describe('mcp_call_tool envelope', () => {
  it('returns the same arguments as a direct call', () => {
    const direct = chainCall(TOOL, PIVOT)
    const wrapped = chainCall('mcp_call_tool', raw(envelope(PIVOT)))
    expect(wrapped).toEqual(direct)
    expect(wrapped?.args).toBe(PIVOT)
  })

  it('accepts a null-prototype envelope with empty arguments', () => {
    const input = Object.assign(Object.create(null) as Record<string, unknown>, envelope({}))
    expect(chainCall('mcp_call_tool', input)).toEqual({ args: {} })
  })

  it('rejects extra envelope fields', () => {
    for (const extra of [{ server: 'other' }, { id: 'call-1' }, { tool: TOOL }, { capture: true }]) {
      expect(chainCall('mcp_call_tool', raw(envelope(PIVOT, extra)))).toBeUndefined()
    }
  })

  it('rejects a nested envelope instead of unwrapping twice', () => {
    const inner = envelope(PIVOT)
    expect(
      chainCall('mcp_call_tool', raw({ name: 'mcp_call_tool', arguments: inner })),
    ).toBeUndefined()
  })

  it('rejects missing or invalid envelope fields', () => {
    for (const input of [
      {},
      { name: TOOL },
      { arguments: PIVOT },
      { name: [TOOL], arguments: PIVOT },
      { name: 42, arguments: PIVOT },
      { name: TOOL, arguments: null },
      { name: TOOL, arguments: 'task' },
      { name: TOOL, arguments: [PIVOT] },
      { name: '', arguments: PIVOT },
    ]) {
      expect(chainCall('mcp_call_tool', raw(input))).toBeUndefined()
    }
  })

  it('rejects array and inherited envelope shapes', () => {
    expect(chainCall('mcp_call_tool', raw(Object.assign([], envelope(PIVOT))))).toBeUndefined()

    const inheritedName = Object.assign(Object.create({ name: TOOL }), { arguments: PIVOT })
    expect(chainCall('mcp_call_tool', raw(inheritedName))).toBeUndefined()

    const inheritedArguments = Object.assign(Object.create({ arguments: PIVOT }), { name: TOOL })
    expect(chainCall('mcp_call_tool', raw(inheritedArguments))).toBeUndefined()

    class Envelope {
      name = TOOL
      arguments = PIVOT
    }
    expect(chainCall('mcp_call_tool', raw(new Envelope()))).toBeUndefined()
  })
})

describe('exact tool names', () => {
  const names = [
    '',
    'synthesize_body',
    'mcp__trylo-body__synthesize',
    'mcp__trylo-body__synthesize_body_extra',
    'mcp__trylo-body__synthesize_body2',
    'mcp__trylo-body__synthesize-body',
    'mcp__trylo-body__simulate_body',
    'mcp__trylo-body__study_bodies',
    'mcp__other__synthesize_body',
    'mcp__trylo-body2__synthesize_body',
    'mcp__trylo-body___synthesize_body',
    'MCP__TRYLO-BODY__SYNTHESIZE_BODY',
    ` ${TOOL}`,
    `${TOOL} `,
    'mcp_call_tool',
  ]

  it.each(names)('rejects %s directly', (tool) => {
    expect(chainCall(tool, PIVOT)).toBeUndefined()
  })

  it.each(names)('rejects %s through the envelope', (tool) => {
    expect(chainCall('mcp_call_tool', raw({ name: tool, arguments: PIVOT }))).toBeUndefined()
  })
})

describe('argument record shape', () => {
  it('rejects arrays and non-record values', () => {
    for (const args of [[], [PIVOT], null, 'task', 42, true]) {
      expect(chainCall(TOOL, raw(args))).toBeUndefined()
    }
  })

  it('rejects inherited argument records', () => {
    expect(chainCall(TOOL, raw(Object.create(PIVOT)))).toBeUndefined()

    class Args {
      task = PIVOT.task
    }
    expect(chainCall(TOOL, raw(new Args()))).toBeUndefined()
  })

  it('rejects an array envelope even when it carries own fields', () => {
    const input = Object.assign([TOOL], { name: TOOL, arguments: PIVOT })
    expect(chainCall('mcp_call_tool', raw(input))).toBeUndefined()
  })
})
