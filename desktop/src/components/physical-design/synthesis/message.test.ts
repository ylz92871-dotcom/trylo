import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ToolMessage } from '../../chat/types'
import { makeChainRun } from './fixtures.test-support'
import { readChainMessage } from './message'
import messageSource from './message.ts?raw'
import { DEFAULT_CHAIN, axisNames, type ChainAttempt, type ChainResult } from './types'
import { CHAIN_PHASES, SAMPLE_MS } from './result'

const TOOL = 'mcp__trylo-body__synthesize_body'
const REQUEST = { task: { start_mm: [-80, 0], target_mm: [80, 0] } }
const RETRY_REQUEST = {
  task: { start_mm: [-80, 0], target_mm: [80, 0] },
  resources: { grip_forces_n: [1], hinges: 2 },
  world: { friction_scale: 0.334 },
}

function row(patch: Partial<ToolMessage> = {}): ToolMessage {
  return {
    kind: 'tool',
    id: 'synthesis',
    role: 'assistant',
    createdAt: 2,
    turnId: 'turn',
    status: 'done',
    tool: TOOL,
    summary: '合成搬运杆',
    input: REQUEST,
    ...patch,
  }
}

const passed = () => makeChainRun('pivot').result
const blocked = () => makeChainRun('blocked').result
const text = () => JSON.stringify(passed())

function projection(message: ToolMessage) {
  const read = readChainMessage(message)
  if (!read) throw new Error('expected a readable synthesis row')
  return read
}

// Same receipt, keys written in reverse order — the shape a second producer
// (or a different JSON writer) can legally emit.
function reversed(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reversed)
  if (typeof value !== 'object' || value === null) return value
  return Object.fromEntries(Object.entries(value).reverse().map(([key, item]) => [key, reversed(item)]))
}

function model(attempt: ChainAttempt, attemptId = attempt.id) {
  const duration = (Number(attempt.metrics.samples) - 1) * SAMPLE_MS
  const ctrl = Array.from({ length: axisNames(attempt.assembly).length }, () => 0)
  return {
    attempt_id: attemptId,
    keyframe: 'start',
    sample_ms: SAMPLE_MS,
    timestep_ms: 1,
    control: 'SI',
    xml: '<?xml version="1.0"?><mujoco model="trylo"><worldbody/></mujoco>',
    plan: CHAIN_PHASES.slice(1).map(phase => ({
      phase, duration_ms: duration / (CHAIN_PHASES.length - 1), ctrl,
    })),
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('finished rows', () => {
  it('restores the executed request and keeps the recorded row readable', () => {
    const message = row({ outputText: text() })
    const before = JSON.stringify(message)
    const read = projection(message)
    expect(read).toEqual({ input: DEFAULT_CHAIN, result: passed() })
    expect(JSON.stringify(message)).toBe(before)
    expect(read.input).not.toBe(DEFAULT_CHAIN)
    expect(read.input.task).not.toBe(REQUEST.task)
    read.input.resources.grip_forces_n.push(99)
    expect(DEFAULT_CHAIN.resources.grip_forces_n).toEqual([1, 6, 14])
  })

  it('reads a discovery wrapper exactly like a direct call', () => {
    const direct = projection(row({ outputText: text() }))
    const wrapped = projection(row({
      tool: 'mcp_call_tool',
      input: { name: TOOL, arguments: REQUEST },
      outputText: text(),
    }))
    expect(wrapped).toEqual(direct)
  })

  it('accepts the request output choice without keeping it in the restored input', () => {
    const read = projection(row({ input: { ...REQUEST, output: 'model' }, outputText: text() }))
    expect(read.input).toEqual(DEFAULT_CHAIN)
    expect(read.input).not.toHaveProperty('output')
  })

  it.each([
    { label: 'a summary text', patch: { outputText: text() } },
    { label: 'a text block', patch: { outputContent: [{ type: 'text' as const, text: text() }] } },
    { label: 'a structured block', patch: { outputContent: [{ type: 'structured' as const, value: passed() }] } },
    {
      label: 'summary text and a structured block',
      patch: { outputText: text(), outputContent: [{ type: 'structured' as const, value: passed() }] },
    },
  ])('accepts $label', ({ patch }) => {
    expect(projection(row(patch))).toEqual({ input: DEFAULT_CHAIN, result: passed() })
  })

  it('compares text and structured copies by value, not by key order', () => {
    const copy = reversed(passed()) as ChainResult
    expect(JSON.stringify(copy)).not.toBe(text())
    const read = projection(row({
      outputText: text(),
      outputContent: [{ type: 'structured', value: copy }],
    }))
    expect(read.result).toEqual(passed())
  })

  it('ignores unrelated structured metadata next to the receipt', () => {
    const read = projection(row({
      outputContent: [{ type: 'structured', value: { provider: 'local' } }, { type: 'structured', value: passed() }],
    }))
    expect(read.result).toEqual(passed())
  })

  it('keeps a blind run without inventing an attempt or a selection', () => {
    const blind = makeChainRun('blind').result
    const read = projection(row({
      input: { task: REQUEST.task, world: { blind: true } },
      outputText: JSON.stringify(blind),
    }))
    expect(read.result).toEqual(blind)
    expect(read.result.attempts).toEqual([])
    expect(read.result.selected_id).toBeNull()
    expect(read.input.world.blind).toBe(true)
  })

  it('keeps a retry with its failed trial and the calibrated world', () => {
    const retry = makeChainRun('retry').result
    const read = projection(row({ input: RETRY_REQUEST, outputText: JSON.stringify(retry) }))
    expect(read.result.attempts.map(a => [a.verdict, a.reason]))
      .toEqual([['fail', 'slip'], ['pass', 'verified']])
    expect(read.result.selected_id).toBe(retry.selected_id)
    expect(read.input.resources).toEqual({ ...DEFAULT_CHAIN.resources, grip_forces_n: [1], hinges: 2 })
    expect(read.input.world).toEqual({ ...DEFAULT_CHAIN.world, friction_scale: 0.334 })
  })

  it('keeps an exhausted search without promoting its last failure', () => {
    const retry = makeChainRun('retry').result
    const failed = structuredClone(retry.attempts[0]!)
    const exhausted: ChainResult = { ...retry, attempts: [failed], selected_id: null, verdict: 'fail', reason: 'exhausted' }
    const read = projection(row({ input: RETRY_REQUEST, outputText: JSON.stringify(exhausted) }))
    expect(read.result).toEqual(exhausted)
    expect(read.result.selected_id).toBeNull()
  })

  it('keeps a legitimate empty failure for an unreachable request', () => {
    const message = row({
      input: { task: REQUEST.task, resources: { bar_mm: 0, stroke_mm: 0 } },
      outputText: JSON.stringify(blocked()),
    })
    expect(projection(message).result).toEqual(blocked())
  })
})

describe('model metadata', () => {
  it('strips the opaque model XML while leaving it in the raw row', () => {
    const result = passed()
    const full = { ...result, last_model: model(result.attempts[0]!) }
    const message = row({ outputText: JSON.stringify(full) })
    const read = projection(message)
    expect(read.result).toEqual(result)
    expect(read.result).not.toHaveProperty('last_model')
    expect(JSON.stringify(read)).not.toContain('mujoco')
    expect(message.outputText).toContain('mujoco')
  })

  it('rejects a model bound to another attempt', () => {
    const retry = makeChainRun('retry').result
    const [first, last] = retry.attempts
    const wrong = { ...retry, last_model: model(last!, first!.id) }
    expect(readChainMessage(row({ input: RETRY_REQUEST, outputText: JSON.stringify(wrong) }))).toBeUndefined()
  })

  it.each([
    { label: 'an XML document as summary text', patch: { outputText: '<?xml version="1.0"?><mujoco/>' } },
    { label: 'an XML text block', patch: { outputContent: [{ type: 'text' as const, text: '<mujoco/>' }] } },
  ])('does not parse $label', ({ patch }) => {
    expect(readChainMessage(row(patch))).toBeUndefined()
  })
})

describe('damaged rows stay on the raw path', () => {
  it.each(['pending', 'running', 'error', 'interrupted'] as const)('rejects a row whose status is %s', status => {
    expect(readChainMessage(row({ status, outputText: text() }))).toBeUndefined()
  })

  it('rejects truncated and refused rows but accepts an explicit false truncation', () => {
    expect(readChainMessage(row({ outputText: text(), truncated: true }))).toBeUndefined()
    expect(readChainMessage(row({ outputText: text(), outputError: 'refused' }))).toBeUndefined()
    expect(projection(row({ outputText: text(), truncated: false })).result).toEqual(passed())
  })

  it.each([
    { label: 'a suffixed tool name', patch: { tool: `${TOOL}_extra` } },
    { label: 'another server', patch: { tool: 'mcp__other__synthesize_body' } },
    { label: 'an unrelated tool', patch: { tool: 'Bash' } },
    { label: 'a wrapper without arguments', patch: { tool: 'mcp_call_tool', input: { name: TOOL } } },
    { label: 'a wrapper with an extra field', patch: { tool: 'mcp_call_tool', input: { name: TOOL, arguments: REQUEST, server: 'other' } } },
    { label: 'a nested wrapper', patch: { tool: 'mcp_call_tool', input: { name: 'mcp_call_tool', arguments: { name: TOOL, arguments: REQUEST } } } },
    { label: 'array arguments', patch: { input: [REQUEST] as unknown as ToolMessage['input'] } },
    { label: 'no input', patch: { input: undefined } },
    { label: 'an extra instruction', patch: { input: { task: REQUEST.task, stock: {} } } },
    { label: 'a program path', patch: { input: { task: REQUEST.task, program: 'worker.py' } } },
    { label: 'an invalid output choice', patch: { input: { task: REQUEST.task, output: 'file' } } },
  ])('rejects $label', ({ patch }) => {
    expect(readChainMessage(row({ outputText: text(), ...patch }))).toBeUndefined()
  })

  it.each([
    { label: 'no output', patch: {} },
    { label: 'partial JSON', patch: { outputText: text().slice(0, -1) } },
    { label: 'a JSON scalar', patch: { outputText: 'null' } },
    { label: 'non-string summary text', patch: { outputText: 42 as unknown as string } },
    { label: 'non-array content', patch: { outputContent: { type: 'structured' } as unknown as ToolMessage['outputContent'] } },
    { label: 'a non-record block', patch: { outputContent: ['text'] as unknown as ToolMessage['outputContent'] } },
    { label: 'a text block without text', patch: { outputContent: [{ type: 'text', text: 42 }] as unknown as ToolMessage['outputContent'] } },
    { label: 'a scoped but incomplete receipt', patch: { outputContent: [{ type: 'structured' as const, value: { scope: 'simulation' } }] } },
    { label: 'structured metadata without a scope', patch: { outputContent: [{ type: 'structured' as const, value: { verdict: 'pass' } }] } },
    { label: 'a view run envelope', patch: { outputContent: [{ type: 'structured' as const, value: { result: passed(), traces: [] } }] } },
  ])('rejects $label', ({ patch }) => {
    expect(readChainMessage(row(patch))).toBeUndefined()
  })

  it('rejects conflicting copies instead of choosing one', () => {
    expect(readChainMessage(row({
      outputText: text(),
      outputContent: [{ type: 'structured', value: blocked() }],
    }))).toBeUndefined()
    expect(readChainMessage(row({
      outputText: text(),
      outputContent: [{ type: 'structured', value: { scope: 'simulation' } }],
    }))).toBeUndefined()
  })

  it('accepts duplicate copies that agree', () => {
    const read = projection(row({
      outputText: text(),
      outputContent: [{ type: 'text', text: text() }, { type: 'structured', value: passed() },
        { type: 'structured', value: passed() }],
    }))
    expect(read.result).toEqual(passed())
  })

  it('rejects a receipt for another task or another request', () => {
    const other = structuredClone(passed())
    other.task.mass_g = 66
    expect(readChainMessage(row({ outputText: JSON.stringify(other) }))).toBeUndefined()
    expect(readChainMessage(row({
      input: { task: { start_mm: [-70, 0], target_mm: [80, 0] } },
      outputText: text(),
    }))).toBeUndefined()
  })

  it('never restores a request from the Chinese summary', () => {
    expect(readChainMessage(row({ outputText: undefined, summary: '合成成功：已通过验证' }))).toBeUndefined()
    expect(readChainMessage(row({ input: undefined, summary: '起点 -80 到 80，双杆通过' }))).toBeUndefined()
    expect(projection(row({ outputText: text(), summary: '工具执行失败' })).result).toEqual(passed())
  })
})

describe('parsing boundary', () => {
  it('reads synchronously without host calls or model execution', () => {
    const fetchSpy = vi.fn()
    const invoke = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    vi.stubGlobal('__TAURI_INTERNALS__', { invoke })
    const result = passed()
    const read = readChainMessage(row({ outputText: JSON.stringify({ ...result, last_model: model(result.attempts[0]!) }) }))
    expect(read?.result).toEqual(result)
    expect(read).not.toBeInstanceOf(Promise)
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(invoke).not.toHaveBeenCalled()
  })

  it('imports only local readers, never a host, IPC or worker entry', () => {
    const specifiers = [...messageSource.matchAll(/\bfrom\s+'([^']+)'/g)].map(match => match[1]!)
    expect(specifiers.sort()).toEqual([
      '../../chat/types', '../body-result-call', './call', './input', './result', './types',
    ])
    expect(messageSource).not.toMatch(/\bimport\(|\bfetch\(|DOMParser|innerHTML/)
  })
})
