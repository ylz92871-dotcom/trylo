import '@testing-library/jest-dom/vitest'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ChatMessage, ToolMessage } from '../../chat/types'
import { makeChainRun } from './fixtures.test-support'
import { ChainMessage, chainMessages, readChainCard } from './ChainMessage'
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
    outputText: JSON.stringify(makeChainRun('pivot').result),
    ...patch,
  }
}

function pivot(): ChainResult {
  return makeChainRun('pivot').result
}

function retry(): ChainResult {
  return makeChainRun('retry').result
}

// The recorded exhausted case fails with no grasp, without an unload instant.
function exhausted(): ChainResult {
  const failed = structuredClone(retry().attempts[0]!)
  failed.reason = 'no_grasp'
  delete failed.metrics.unloaded_at_ms
  return { ...retry(), attempts: [failed], selected_id: null, verdict: 'fail', reason: 'exhausted' }
}

function blind(): ChainResult {
  return makeChainRun('blind').result
}

function blocked(): ChainResult {
  return makeChainRun('blocked').result
}

function card(message: ToolMessage) {
  const read = readChainCard(message)
  if (!read) throw new Error('expected a readable synthesis row')
  return read
}

function model(attempt: ChainAttempt) {
  const duration = (Number(attempt.metrics.samples) - 1) * SAMPLE_MS
  const ctrl = Array.from({ length: axisNames(attempt.assembly).length }, () => 0)
  return {
    attempt_id: attempt.id,
    keyframe: 'start',
    sample_ms: SAMPLE_MS,
    timestep_ms: 1,
    control: 'SI',
    xml: '<?xml version="1.0"?><mujoco model="trylo"><worldbody/></mujoco>',
    plan: CHAIN_PHASES.slice(1).map(phase => ({
      phase,
      duration_ms: duration / (CHAIN_PHASES.length - 1),
      ctrl,
    })),
  }
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('compact card projection', () => {
  it('names the selected structure and attempt count for a first-try pass', () => {
    expect(card(row())).toMatchObject({
      verdict: '通过',
      attempts: '1 次尝试',
      structure: '选用 1 杆 170 mm',
      failure: '无失败尝试',
    })
    expect(card(row()).input).toEqual(DEFAULT_CHAIN)
  })

  it('keeps the earlier failure visible after a retry passes', () => {
    expect(card(row({ input: RETRY_REQUEST, outputText: JSON.stringify(retry()) }))).toMatchObject({
      verdict: '通过',
      attempts: '2 次尝试',
      structure: '选用 1 杆 70 mm · 伸缩 100 mm',
      failure: '失败依据：第 1 次 夹指失载（slip）',
    })
  })

  it('shows an exhausted search without promoting its last structure', () => {
    expect(card(row({
      input: RETRY_REQUEST,
      outputText: JSON.stringify(exhausted()),
    }))).toMatchObject({
      verdict: '未通过',
      attempts: '1 次尝试',
      structure: '未选出 · 最后尝试 1 杆 170 mm',
      failure: '失败依据：第 1 次 未能抓起（no_grasp）',
    })
  })

  it('keeps a blind run at unknown with no invented attempt', () => {
    expect(card(row({
      input: { task: REQUEST.task, world: { blind: true } },
      outputText: JSON.stringify(blind()),
    }))).toMatchObject({
      verdict: '无法判定',
      attempts: '未产生尝试',
      structure: '未选出 · 无尝试',
      failure: '失败依据：观测缺失（missing_observation）',
    })
  })

  it('keeps an unreachable request as a concrete failure', () => {
    expect(card(row({
      input: { task: REQUEST.task, resources: { bar_mm: 0, stroke_mm: 0 } },
      outputText: JSON.stringify(blocked()),
    }))).toMatchObject({
      verdict: '未通过',
      attempts: '未产生尝试',
      structure: '未选出 · 无尝试',
      failure: '失败依据：资源不可达（unreachable）',
    })
  })
})

describe('card rendering and preview entry', () => {
  it('renders one compact card and opens the recorded seed only on click', () => {
    const open = vi.fn()
    const message = row()
    const before = JSON.stringify(message)
    render(<ChainMessage message={message} open={open} />)

    const region = screen.getByRole('region', { name: '身体合成结果' })
    expect(region).toHaveTextContent('通过 · 1 次尝试')
    expect(region).toHaveTextContent('选用 1 杆 170 mm')
    expect(region).toHaveTextContent('无失败尝试')
    expect(open).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: '打开合成预览' }))
    expect(open).toHaveBeenCalledTimes(1)
    expect(open.mock.calls[0]![0]).toEqual({ input: DEFAULT_CHAIN, recorded: pivot() })
    expect(JSON.stringify(message)).toBe(before)

    // The shared host keys a synthesis panel by seed identity. A second click
    // on the same card must reuse that seed so a running panel is not remounted.
    fireEvent.click(screen.getByRole('button', { name: '打开合成预览' }))
    expect(open).toHaveBeenCalledTimes(2)
    expect(open.mock.calls[1]![0]).toBe(open.mock.calls[0]![0])
  })

  it('stays inert without a preview host', () => {
    render(<ChainMessage message={row()} />)
    expect(screen.getByRole('region', { name: '身体合成结果' })).toBeVisible()
    expect(screen.queryByRole('button', { name: '打开合成预览' })).toBeNull()
  })

  it.each(['code', 'work'] as const)('renders the same evidence in %s', surface => {
    const open = vi.fn()
    render(<div data-surface={surface}><ChainMessage message={row({
      input: RETRY_REQUEST,
      outputText: JSON.stringify(retry()),
    })} open={open} /></div>)
    const region = screen.getByRole('region', { name: '身体合成结果' })
    expect(region).toHaveTextContent('2 次尝试')
    expect(region).toHaveTextContent('失败依据：第 1 次 夹指失载（slip）')
    fireEvent.click(screen.getByRole('button', { name: '打开合成预览' }))
    expect(open).toHaveBeenCalledTimes(1)
  })
})

describe('message selection and dedupe', () => {
  it('keeps only strict synthesis identities', () => {
    const rows: ChatMessage[] = [
      row({ id: 'direct' }),
      row({ id: 'wrapped', tool: 'mcp_call_tool', input: { name: TOOL, arguments: REQUEST } }),
      row({ id: 'suffixed', tool: `${TOOL}_extra` }),
      row({ id: 'other', tool: 'mcp__other__synthesize_body' }),
      { kind: 'text', role: 'assistant', id: 'text', createdAt: 1, text: '合成完成' },
    ]
    expect(chainMessages(rows).map(message => message.id)).toEqual(['direct', 'wrapped'])
  })

  it('keeps the latest copy of a streamed or replayed row id', () => {
    const running = row({ status: 'running' })
    const done = row()
    expect(chainMessages([running, done])).toEqual([done])
    expect(chainMessages([done, done])).toHaveLength(1)
    expect(chainMessages([row({ id: 'a' }), row({ id: 'b' })])).toHaveLength(2)
  })
})

describe('strict identity and damaged rows', () => {
  it.each([
    { label: 'a suffixed tool name', patch: { tool: `${TOOL}_extra` } },
    { label: 'another server', patch: { tool: 'mcp__other__synthesize_body' } },
    { label: 'an unrelated tool with a matching payload', patch: { tool: 'Bash' } },
    { label: 'a wrapper with an extra field', patch: { tool: 'mcp_call_tool', input: { name: TOOL, arguments: REQUEST, server: 'other' } } },
    { label: 'a nested wrapper', patch: { tool: 'mcp_call_tool', input: { name: 'mcp_call_tool', arguments: { name: TOOL, arguments: REQUEST } } } },
    { label: 'a running row', patch: { status: 'running' as const } },
    { label: 'an interrupted row', patch: { status: 'interrupted' as const } },
    { label: 'a refused row', patch: { outputError: 'refused' } },
    { label: 'a truncated row', patch: { truncated: true } },
    { label: 'partial JSON', patch: { outputText: JSON.stringify(pivot()).slice(0, -1) } },
    { label: 'conflicting copies', patch: { outputContent: [{ type: 'structured' as const, value: retry() }] } },
  ])('stays on the raw path for $label', ({ patch }) => {
    const open = vi.fn()
    const { container } = render(<ChainMessage message={row(patch)} open={open} />)
    expect(container).toBeEmptyDOMElement()
    expect(open).not.toHaveBeenCalled()
  })

  it('reads the discovery wrapper exactly like a direct call', () => {
    const direct = readChainCard(row())
    const wrapped = readChainCard(row({
      tool: 'mcp_call_tool',
      input: { name: TOOL, arguments: REQUEST },
    }))
    expect(wrapped).toEqual(direct)
  })

  it('accepts agreeing text and structured copies once', () => {
    render(<ChainMessage message={row({
      outputContent: [{ type: 'text', text: JSON.stringify(pivot()) }, { type: 'structured', value: pivot() }],
    })} />)
    expect(screen.getAllByRole('region', { name: '身体合成结果' })).toHaveLength(1)
  })
})

describe('streaming, history and payload safety', () => {
  it('appears once when a running row completes and survives rerenders', () => {
    const open = vi.fn()
    const view = render(<ChainMessage message={row({ status: 'running' })} open={open} />)
    expect(screen.queryByRole('region', { name: '身体合成结果' })).toBeNull()

    const done = row()
    view.rerender(<ChainMessage message={done} open={open} />)
    expect(screen.getAllByRole('region', { name: '身体合成结果' })).toHaveLength(1)
    view.rerender(<ChainMessage message={{ ...done }} open={open} />)
    expect(screen.getAllByRole('region', { name: '身体合成结果' })).toHaveLength(1)
    expect(open).not.toHaveBeenCalled()
  })

  it('never puts the recorded XML or model plan into the DOM', () => {
    const full = { ...pivot(), last_model: model(pivot().attempts[0]!) }
    const message = row({ outputText: JSON.stringify(full) })
    expect(message.outputText).toContain('<mujoco')
    const { container } = render(<ChainMessage message={message} />)
    expect(container.textContent).not.toContain('mujoco')
    expect(container.textContent).not.toContain('<')
    expect(container.querySelector('script')).toBeNull()
  })

  it('does not call a host, worker or model while reading and opening', () => {
    const fetchSpy = vi.fn()
    const invoke = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    vi.stubGlobal('__TAURI_INTERNALS__', { invoke })
    const open = vi.fn()
    render(<ChainMessage message={row()} open={open} />)
    fireEvent.click(screen.getByRole('button', { name: '打开合成预览' }))
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(invoke).not.toHaveBeenCalled()
  })
})
