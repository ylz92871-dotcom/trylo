// Cross-layer regression for one synthesized body. The real request client and
// the shared chain panel run against a simulated Service Host transport, so the
// chunk identity, request count, cancellation and panel state are all observable.
// The recorded MCP views are cross-checked separately by the package evidence
// script; this suite never reads the machine's case directory at runtime.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ToolMessage } from '../../chat/types'
import type { ToolPlatformState } from '../../../tooling/use-tool-platform-state'
import ChainPanel from './ChainPanel'
import { readChainInput } from './input'
import { readChainMessage } from './message'
import { makeChainRun } from './fixtures.test-support'
import { DEFAULT_CHAIN, type ChainInput, type ChainRun } from './types'

const native = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: native.invoke }))
vi.mock('@tauri-apps/api/event', () => ({ listen: native.listen }))

interface SentFrame {
  id: string
  method: string
  params: {
    requestId?: string
    mode?: string
    experiment?: ChainInput
  }
}

const pkg = {
  id: 'physical-design', displayName: '机械臂设计与验证', version: '0.2.0',
  serverName: 'trylo-body', builtIn: true, available: true, state: 'installed', adoption: 'trial',
  expectedTools: ['simulate_body', 'synthesize_body'], checkedAt: 0, autoUpdate: false,
  protocol: 'not-checked', detail: '', reportedVersion: null, versionMatches: null,
} as const

function platform(): ToolPlatformState {
  return {
    serviceHealth: 'ready', packages: [pkg], byId: { [pkg.id]: pkg }, loading: false,
    actions: {}, transportError: null, refresh: vi.fn(), install: vi.fn(), installBrowser: vi.fn(), uninstall: vi.fn(),
  }
}

// A local Service Host stand-in. It keeps every listener and frame this test
// sends, exactly like the desktop boundary, without starting a native process.
function transport() {
  const listeners = new Set<(value: { payload: string }) => void>()
  const sent: SentFrame[] = []

  native.listen.mockImplementation(async (event: string, cb: (value: { payload: string }) => void) => {
    expect(event).toBe('servicehost://frame')
    listeners.add(cb)
    return () => listeners.delete(cb)
  })
  native.invoke.mockImplementation(async (name: string, args: { frame: string }) => {
    expect(name).toBe('servicehost_send')
    sent.push(JSON.parse(args.frame) as SentFrame)
  })

  function receive(message: object) {
    for (const listener of listeners) listener({ payload: JSON.stringify({ version: 1, ...message }) })
  }

  const runs = () => sent.filter(frame => frame.method === 'tooling.simulateBody')
  const cancels = () => sent.filter(frame => frame.method === 'tooling.cancelBodySimulation')

  return {
    sent,
    listeners,
    runs,
    cancels,
    receive,
    reply: (id: string, result: unknown) => receive({ type: 'response', id, ok: true, result }),
    part: (requestId: string, index: number, text: string) =>
      receive({ type: 'event', topic: 'tooling.bodySimulationPart', payload: { requestId, index, text } }),
  }
}

// The wire round-trip normalizes signed zero in the fixtures, just as a real
// JSON frame does; compare against the same representation.
function wire<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function split(text: string, count: number): string[] {
  const size = Math.ceil(text.length / count)
  return Array.from({ length: count }, (_, index) => text.slice(index * size, (index + 1) * size))
    .filter(part => part.length > 0)
}

function renderChain(seed: { input: ChainInput, recorded?: ChainRun['result'] } = { input: DEFAULT_CHAIN }) {
  return render(<ChainPanel seed={seed} platform={platform()} />)
}

async function start() {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: '运行仿真' }))
    await Promise.resolve()
  })
}

function onlyRun(io: ReturnType<typeof transport>): SentFrame {
  const runs = io.runs()
  expect(runs).toHaveLength(1)
  return runs[0]!
}

function complete(io: ReturnType<typeof transport>, request: SentFrame, run: ChainRun, count: number) {
  const text = JSON.stringify(wire(run))
  const parts = split(text, count)
  expect(parts.length).toBeGreaterThan(1)
  for (const [index, part] of parts.entries()) io.part(request.params.requestId!, index, part)
  io.reply(request.id, { parts: parts.length })
}

afterEach(() => {
  cleanup()
  vi.resetAllMocks()
  delete document.documentElement.dataset.mode
})

describe('synthesis service boundary', () => {
  it('assembles one chunked retry run and keeps the measured conclusion and playback', async () => {
    const io = transport()
    renderChain()
    await start()

    const request = onlyRun(io)
    expect(request.params).toMatchObject({ mode: 'synthesis', experiment: DEFAULT_CHAIN })
    expect(request.params.requestId).toEqual(expect.any(String))

    complete(io, request, makeChainRun('retry'), 3)
    await waitFor(() =>
      expect(document.querySelector('[data-source="run"]')).toHaveTextContent('本次重算 · 搬运通过'),
    )

    expect(screen.getByText(/入选：第 2 次尝试/)).toBeVisible()
    expect(io.runs()).toHaveLength(1)

    // The old failed attempt keeps its own unload instant; switching attempts
    // resets the shared cursor instead of borrowing the previous trace's frame.
    fireEvent.click(screen.getByRole('button', { name: /第 1 次尝试/ }))
    expect(screen.getByText(/第 1 次尝试：夹指失载/)).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: '定位到失载，0.06 秒' }))
    expect(screen.getByText(/0\.06 \/ 0\.50 s/)).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: /第 2 次尝试/ }))
    expect(screen.getByText(/0\.00 \/ 0\.50 s/)).toBeVisible()

    expect(io.listeners.size).toBe(0)
  })

  it.each(['out-of-order', 'duplicate', 'missing'] as const)(
    'rejects %s parts without keeping a stale conclusion, then accepts a clean rerun',
    async mode => {
      const io = transport()
      renderChain()
      await start()

      const first = onlyRun(io)
      const parts = split(JSON.stringify(wire(makeChainRun('retry'))), 2)
      const emit = (index: number, part: string) => io.part(first.params.requestId!, index, part)

      if (mode === 'out-of-order') {
        emit(1, parts[1]!)
        emit(0, parts[0]!)
      } else if (mode === 'duplicate') {
        emit(0, parts[0]!)
        emit(0, parts[0]!)
        emit(1, parts[1]!)
      } else {
        emit(0, parts[0]!)
      }
      io.reply(first.id, { parts: 2 })

      await screen.findByText('仿真结果不完整，请重新运行。')
      expect(screen.queryByText(/本次重算/)).toBeNull()
      expect(document.querySelector('.physical-chain')).toHaveAttribute('data-state', 'error')

      fireEvent.click(screen.getByRole('button', { name: '重试' }))
      await waitFor(() => expect(io.runs()).toHaveLength(2))
      complete(io, io.runs()[1]!, makeChainRun('pivot'), 3)
      await waitFor(() =>
        expect(document.querySelector('[data-source="run"]')).toHaveTextContent('本次重算 · 搬运通过'),
      )

      expect(io.runs()).toHaveLength(2)
      expect(io.listeners.size).toBe(0)
    },
  )

  it('cancels by the active request id and ignores a late part and reply', async () => {
    const io = transport()
    renderChain()
    await start()

    const first = onlyRun(io)
    fireEvent.click(screen.getByRole('button', { name: '停止本次运行' }))
    await waitFor(() => expect(io.cancels()).toHaveLength(1))

    const cancel = io.cancels()[0]!
    expect(cancel.params).toEqual({ requestId: first.params.requestId })
    io.reply(cancel.id, { cancelled: true })
    await screen.findByText('已停止本次运行。')

    // A late chunk and a late reply belong to the abandoned request. Neither
    // may revive a conclusion after the panel already reported cancellation.
    io.part(first.params.requestId!, 0, JSON.stringify(wire(makeChainRun('retry'))))
    io.reply(first.id, wire(makeChainRun('retry')))
    await act(async () => { await Promise.resolve() })
    expect(screen.queryByText(/本次重算/)).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '重新运行' }))
    await waitFor(() => expect(io.runs()).toHaveLength(2))
    const second = io.runs()[1]!
    expect(second.params.requestId).not.toBe(first.params.requestId)
    complete(io, second, makeChainRun('pivot'), 2)
    await waitFor(() =>
      expect(document.querySelector('[data-source="run"]')).toHaveTextContent('本次重算 · 搬运通过'),
    )

    expect(io.runs()).toHaveLength(2)
    expect(io.cancels()).toHaveLength(1)
    expect(io.listeners.size).toBe(0)
  })

  it('keeps a blind submit as unknown and never draws a substitute scene', async () => {
    const io = transport()
    const view = renderChain()

    fireEvent.click(screen.getByText('安装、杆料与条件'))
    fireEvent.click(screen.getByLabelText('遮挡观测'))
    await start()

    const request = onlyRun(io)
    expect(request.params.experiment?.world.blind).toBe(true)
    complete(io, request, makeChainRun('blind'), 2)

    await screen.findByText('观测缺失')
    expect(view.container.querySelector('.physical-chain')).toHaveAttribute('data-state', 'empty')
    expect(view.container.querySelector('svg.physical-scene__model')).toBeNull()
    expect(view.container.querySelector('canvas')).toBeNull()
    expect(screen.queryByRole('group', { name: '尝试选择' })).toBeNull()
    expect(io.runs()).toHaveLength(1)
  })

  it('accepts zero stock as a legal unreachable run without inventing a body', async () => {
    const io = transport()
    const view = renderChain()

    fireEvent.click(screen.getByText('安装、杆料与条件'))
    fireEvent.change(screen.getByLabelText('杆料总长 (mm)'), { target: { value: '0' } })
    fireEvent.change(screen.getByLabelText('伸缩行程 (mm)'), { target: { value: '0' } })
    await start()

    const request = onlyRun(io)
    expect(request.params.experiment?.resources).toMatchObject({ bar_mm: 0, stroke_mm: 0 })
    complete(io, request, makeChainRun('blocked'), 2)

    await screen.findByText('资源不可达')
    expect(view.container.querySelector('.physical-chain')).toHaveAttribute('data-state', 'empty')
    expect(view.container.querySelector('svg.physical-scene__model')).toBeNull()
    expect(screen.queryByText(/入选：第/)).toBeNull()
  })

  it('submits an empty grip inventory as the worker-declared missing-grip failure', async () => {
    const io = transport()
    const view = renderChain()

    fireEvent.click(screen.getByText('安装、杆料与条件'))
    fireEvent.change(screen.getByLabelText('每指限力 (N)'), { target: { value: '' } })
    await start()

    const request = onlyRun(io)
    expect(request.params.experiment?.resources.grip_forces_n).toEqual([])
    const missing: ChainRun = {
      result: {
        scope: 'simulation', task: DEFAULT_CHAIN.task, attempts: [], selected_id: null,
        verdict: 'fail', reason: 'missing_grip_forces_n',
      },
      traces: [],
    }
    complete(io, request, missing, 2)

    await screen.findByText('没有夹持力库存')
    expect(view.container.querySelector('.physical-chain')).toHaveAttribute('data-state', 'empty')
    expect(view.container.querySelector('svg.physical-scene__model')).toBeNull()
  })

  it('keeps recorded history read-only until an explicit recompute and labels both sources', async () => {
    const io = transport()
    const recorded = makeChainRun('retry').result
    const view = renderChain({ input: DEFAULT_CHAIN, recorded })

    expect(view.container.querySelector('.physical-chain')).toHaveAttribute('data-state', 'history')
    expect(io.sent).toHaveLength(0)
    expect(screen.getByText('历史记录只有摘要')).toBeVisible()
    expect(view.container.querySelector('[data-source="recorded"]')).toHaveTextContent('历史记录 · 搬运通过')

    fireEvent.click(screen.getByRole('button', { name: '按历史输入重算' }))
    await waitFor(() => expect(io.runs()).toHaveLength(1))
    expect(io.runs()[0]!.params.experiment).toEqual(DEFAULT_CHAIN)
    complete(io, io.runs()[0]!, makeChainRun('pivot'), 3)
    await waitFor(() =>
      expect(document.querySelector('[data-source="run"]')).toHaveTextContent('本次重算 · 搬运通过'),
    )

    expect(view.container.querySelector('[data-source="run"]')).toHaveTextContent('本次重算 · 搬运通过')
    expect(view.container.querySelector('[data-source="recorded"]')).toHaveTextContent('历史记录 · 搬运通过')

    // The old record stays a closed, explicitly dated caption; opening it
    // reveals the caveat instead of presenting it as this run's evidence.
    const history = view.container.querySelector('details[data-source="recorded"]') as HTMLDetailsElement
    expect(history.open).toBe(false)
    fireEvent.click(history.querySelector('summary')!)
    expect(history.open).toBe(true)
    expect(screen.getByText(/不代表本次重算/)).toBeVisible()
    expect(screen.getAllByText(/1 杆 170 mm/).length).toBeGreaterThan(0)
  })

  it('does not inherit a previous conclusion or live request when the panel is reopened', async () => {
    const io = transport()
    const first = renderChain()
    await start()
    expect(onlyRun(io).params.experiment).toEqual(DEFAULT_CHAIN)

    // Closing the panel must release its request identity, not park it for a
    // later mount. A fresh panel starts from the seed and the default input.
    first.unmount()
    await waitFor(() => expect(io.cancels()).toHaveLength(1))
    io.reply(io.cancels()[0]!.id, { cancelled: true })
    await waitFor(() => expect(io.listeners.size).toBe(0))

    renderChain()
    expect(screen.getByText('尚未运行')).toBeVisible()
    expect(screen.queryByText(/本次重算/)).toBeNull()
    expect(io.runs()).toHaveLength(1)
  })

  it('keeps the recorded request beside the summary so every result can be recomputed', () => {
    const run = makeChainRun('blocked')
    const message: ToolMessage = {
      kind: 'tool', role: 'assistant', id: 'synthesis-row', createdAt: 1, status: 'done',
      summary: '{"verdict":"pass","reason":"verified"}',
      tool: 'mcp__trylo-body__synthesize_body',
      input: { task: { start_mm: [-80, 0], target_mm: [80, 0] } },
      outputText: JSON.stringify(run.result),
    }

    const read = readChainMessage(message)
    expect(read).toBeDefined()
    // The summary claims success; the reader follows the recorded receipt and
    // still retains the complete legal input needed for a fresh run.
    expect(read!.result.verdict).toBe('fail')
    expect(read!.result.reason).toBe('unreachable')
    expect(readChainInput(read!.input, 'manual')).toEqual({ ok: true, value: DEFAULT_CHAIN })

    const truncated: ToolMessage = { ...message, truncated: true }
    expect(readChainMessage(truncated)).toBeUndefined()
  })
})
