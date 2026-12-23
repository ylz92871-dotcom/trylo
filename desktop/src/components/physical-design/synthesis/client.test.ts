import { afterEach, expect, it, vi } from 'vitest'
import { runChain } from './client'
import { makeChainRun } from './fixtures.test-support'
import { DEFAULT_CHAIN, type ChainInput } from './types'
import { runSimulation } from '../simulation-client'
import { DEFAULT_EXPERIMENT, type Attempt, type Body, type Frame, type Robustness,
  type SimulationRun } from '../types'

const native = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: native.invoke }))
vi.mock('@tauri-apps/api/event', () => ({ listen: native.listen }))

interface SentFrame {
  id: string
  method: string
  params: { requestId: string, mode?: string, experiment?: ChainInput }
}

function transport() {
  const listeners = new Set<(value: { payload: string }) => void>()
  const sent: SentFrame[] = []
  native.listen.mockImplementation(async (event, cb) => {
    expect(event).toBe('servicehost://frame')
    listeners.add(cb)
    return () => listeners.delete(cb)
  })
  native.invoke.mockImplementation(async (name, { frame }) => {
    expect(name).toBe('servicehost_send')
    sent.push(JSON.parse(frame))
  })
  function receive(msg: object) {
    for (const listener of listeners) listener({ payload: JSON.stringify({ version: 1, ...msg }) })
  }
  return {
    sent,
    listeners,
    receive,
    reply: (id: string, result: unknown) => receive({ type: 'response', id, ok: true, result }),
    fail: (id: string, code: string, message: string) =>
      receive({ type: 'response', id, ok: false, error: { code, message } }),
    part: (requestId: string, index: number, text: string) =>
      receive({ type: 'event', topic: 'tooling.bodySimulationPart', payload: { requestId, index, text } }),
  }
}

const LINEAR: ChainInput = {
  ...DEFAULT_CHAIN,
  resources: { ...DEFAULT_CHAIN.resources, base_mm: [-120, 0], hinges: 0, stroke_mm: 250 },
}

function split(text: string, count: number): string[] {
  const size = Math.ceil(text.length / count)
  return Array.from({ length: count }, (_, index) => text.slice(index * size, (index + 1) * size))
    .filter(part => part.length > 0)
}

// Any real reply crossed the JSON frame. The fixtures hold signed zeros that
// JSON normalizes to 0, so compare against the same wire representation.
function wire<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

afterEach(() => { vi.resetAllMocks() })

it('sends one synthesis envelope and accepts a direct reply', async () => {
  const io = transport()
  const run = wire(makeChainRun('retry'))
  const pending = runChain(DEFAULT_CHAIN, new AbortController().signal)
  await vi.waitFor(() => expect(io.sent).toHaveLength(1))

  const request = io.sent[0]!
  expect(request.method).toBe('tooling.simulateBody')
  expect(request.params).toEqual({ mode: 'synthesis', requestId: expect.any(String), experiment: DEFAULT_CHAIN })

  io.reply(request.id, run)
  await expect(pending).resolves.toEqual(run)
  expect(io.listeners.size).toBe(0)
})

it('fills omitted resources and world before the host sees them', async () => {
  const io = transport()
  const partial = { task: { start_mm: [-80, 0], target_mm: [80, 0] } } as ChainInput
  const pending = runChain(partial, new AbortController().signal)
  await vi.waitFor(() => expect(io.sent).toHaveLength(1))

  expect(io.sent[0]!.params.experiment).toEqual(DEFAULT_CHAIN)
  const run = wire(makeChainRun('retry'))
  io.reply(io.sent[0]!.id, run)
  await expect(pending).resolves.toEqual(run)
})

it('assembles a large reply from request-scoped parts', async () => {
  const io = transport()
  const run = wire(makeChainRun('retry'))
  const parts = split(JSON.stringify(run), 3)
  expect(parts.length).toBeGreaterThan(1)

  const pending = runChain(DEFAULT_CHAIN, new AbortController().signal)
  await vi.waitFor(() => expect(io.sent).toHaveLength(1))
  const { id, params: { requestId } } = io.sent[0]!

  io.part('another-request', 0, 'foreign chunk')
  for (const [index, text] of parts.entries()) io.part(requestId, index, text)
  io.reply(id, { parts: parts.length })

  await expect(pending).resolves.toEqual(run)
  expect(io.listeners.size).toBe(0)
})

it.each(['out-of-order', 'duplicate', 'corrupt', 'missing'])('refuses %s parts', async mode => {
  const io = transport()
  const text = JSON.stringify(makeChainRun('retry'))
  const parts = split(text, 2)
  expect(parts).toHaveLength(2)

  const pending = runChain(DEFAULT_CHAIN, new AbortController().signal)
  await vi.waitFor(() => expect(io.sent).toHaveLength(1))
  const { id, params: { requestId } } = io.sent[0]!
  const emit = (index: number, part: string) => io.part(requestId, index, part)

  if (mode === 'out-of-order') {
    emit(1, parts[1]!)
    emit(0, parts[0]!)
  }
  if (mode === 'duplicate') {
    emit(0, parts[0]!)
    emit(0, parts[0]!)
    emit(1, parts[1]!)
  }
  if (mode === 'corrupt') {
    emit(0, parts[0]!)
    emit(1, 'broken')
  }
  if (mode === 'missing') emit(0, parts[0]!)
  io.reply(id, { parts: 2 })

  await expect(pending).rejects.toThrow(/不完整/)
  expect(io.listeners.size).toBe(0)
})

it('keeps two overlapping runs on their own request ids and parts', async () => {
  const io = transport()
  const first = wire(makeChainRun('retry'))
  const second = wire(makeChainRun('linear'))
  const firstParts = split(JSON.stringify(first), 3)
  const secondParts = split(JSON.stringify(second), 2)

  const one = runChain(DEFAULT_CHAIN, new AbortController().signal)
  const two = runChain(LINEAR, new AbortController().signal)
  await vi.waitFor(() => expect(io.sent).toHaveLength(2))

  const oneFrame = io.sent.find(frame => frame.params.experiment?.resources.base_mm[0] === 0)!
  const twoFrame = io.sent.find(frame => frame.params.experiment?.resources.base_mm[0] === -120)!
  expect(oneFrame.params.requestId).not.toBe(twoFrame.params.requestId)

  for (let index = 0; index < Math.max(firstParts.length, secondParts.length); index++) {
    const a = firstParts[index]
    const b = secondParts[index]
    if (a !== undefined) io.part(oneFrame.params.requestId, index, a)
    if (b !== undefined) io.part(twoFrame.params.requestId, index, b)
  }
  io.reply(oneFrame.id, { parts: firstParts.length })
  io.reply(twoFrame.id, { parts: secondParts.length })

  await expect(one).resolves.toEqual(first)
  await expect(two).resolves.toEqual(second)
  expect(io.listeners.size).toBe(0)
})

it('keeps a slide run and a chain run on their own shared-transport subscriptions', async () => {
  const io = transport()
  const emptySlide = {
    result: { scope: 'local', task: DEFAULT_EXPERIMENT.task, attempts: [], reason: 'no_feasible_body', verdict: 'fail' },
    traces: [],
  }
  const slide = runSimulation(DEFAULT_EXPERIMENT, new AbortController().signal)
  const chain = runChain(DEFAULT_CHAIN, new AbortController().signal)
  await vi.waitFor(() => expect(io.sent).toHaveLength(2))

  const slideFrame = io.sent.find(frame => frame.params.mode === undefined)!
  const chainFrame = io.sent.find(frame => frame.params.mode === 'synthesis')!
  const run = wire(makeChainRun('retry'))
  io.part(chainFrame.params.requestId, 0, JSON.stringify(run))
  io.reply(slideFrame.id, emptySlide)
  io.reply(chainFrame.id, { parts: 1 })

  await expect(slide).resolves.toEqual(emptySlide)
  await expect(chain).resolves.toEqual(run)
  expect(io.listeners.size).toBe(0)
})

it('keeps the slide verify flag and its own robustness check on the shared transport', async () => {
  const io = transport()
  const body: Body = { axes: 'xz', span_mm: 220, opening_mm: 42, grip_force_n: 1, pad_friction: 1.1, rail_y_mm: 0 }
  const attempt: Attempt = { id: 'a'.repeat(20), body, choice: 'lowest_feasible_cost', metrics: {},
    final_mm: [80, 0, 15], verdict: 'pass', reason: 'verified' }
  const frames: Frame[] = [0, 10].map(t_ms => ({ t_ms, phase: 'lift', tcp_mm: [0, 0, 30],
    block_mm: [-80, 0, 15], quat_wxyz: [1, 0, 0, 0], gap_mm: 30, finger_n: [1, 1], touch: true }))
  const robustness: Robustness = { body, verdict: 'pass', passed: 3, trials: [
    { kind: 'mass_g', before: 65, after: 81.25, verdict: 'pass', reason: 'verified' },
    { kind: 'friction_scale', before: 1, after: 0.2, verdict: 'pass', reason: 'verified' },
    { kind: 'reverse_x', before: false, after: true, verdict: 'pass', reason: 'verified' },
  ] }
  const run: SimulationRun = { result: { scope: 'local', task: DEFAULT_EXPERIMENT.task,
    attempts: [attempt], verdict: 'pass', reason: 'verified' }, traces: [{ id: attempt.id, frames }], robustness }

  const pending = runSimulation(DEFAULT_EXPERIMENT, new AbortController().signal, true)
  await vi.waitFor(() => expect(io.sent).toHaveLength(1))
  expect(io.sent[0]!.params).toEqual({ requestId: expect.any(String), experiment: DEFAULT_EXPERIMENT, verify: true })
  io.reply(io.sent[0]!.id, wire(run))
  await expect(pending).resolves.toEqual(wire(run))
  expect(io.listeners.size).toBe(0)
})

it('does not subscribe or send when cancelled before start', async () => {
  const io = transport()
  const abort = new AbortController()
  abort.abort()

  await expect(runChain(DEFAULT_CHAIN, abort.signal)).rejects.toMatchObject({ name: 'AbortError' })
  expect(io.sent).toHaveLength(0)
  expect(io.listeners.size).toBe(0)
})

it('cancels by request id and ignores a reply that arrives afterwards', async () => {
  const io = transport()
  const abort = new AbortController()
  const pending = runChain(DEFAULT_CHAIN, abort.signal)
  await vi.waitFor(() => expect(io.sent).toHaveLength(1))
  const { id, params: { requestId } } = io.sent[0]!

  abort.abort()
  await vi.waitFor(() => expect(io.sent).toHaveLength(2))
  const cancel = io.sent[1]!
  expect(cancel.method).toBe('tooling.cancelBodySimulation')
  expect(cancel.params).toEqual({ requestId })
  io.reply(cancel.id, { cancelled: true })

  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  const run = wire(makeChainRun('retry'))
  io.reply(id, run)
  io.part(requestId, 0, JSON.stringify(run))
  expect(io.listeners.size).toBe(0)
})

const INVALID_INPUTS: [string, ChainInput][] = [
  ['task.size_mm', { ...DEFAULT_CHAIN, task: { ...DEFAULT_CHAIN.task, size_mm: 999 } }],
  // The desktop envelope must never carry the MCP-only output selector.
  ['output', { ...DEFAULT_CHAIN, output: 'model' } as ChainInput],
]

it.each(INVALID_INPUTS)('refuses %s before starting a client', async (field, input) => {
  const io = transport()
  await expect(runChain(input, new AbortController().signal))
    .rejects.toMatchObject({ name: 'ChainInputError', field })
  expect(io.sent).toHaveLength(0)
  expect(io.listeners.size).toBe(0)
})

const FAILURES: [string, RegExp][] = [
  ['SIMULATION_UNAVAILABLE', /^runtime_unavailable /],
  ['SIMULATION_INPUT', /^invalid_chain_input /],
  ['SIMULATION_BUSY', /^simulation_busy /],
]

it.each(FAILURES)('%s fails one run and does not poison the next', async (code, message) => {
  const io = transport()
  const first = runChain(DEFAULT_CHAIN, new AbortController().signal)
  await vi.waitFor(() => expect(io.sent).toHaveLength(1))
  io.fail(io.sent[0]!.id, code, 'detail')
  await expect(first).rejects.toThrow(message)
  expect(io.listeners.size).toBe(0)

  const next = runChain(DEFAULT_CHAIN, new AbortController().signal)
  await vi.waitFor(() => expect(io.sent).toHaveLength(2))
  io.reply(io.sent[1]!.id, wire(makeChainRun('retry')))
  await expect(next).resolves.toEqual(wire(makeChainRun('retry')))
  expect(io.listeners.size).toBe(0)
})

it('recovers after a capture that does not match the request', async () => {
  const io = transport()
  const wrong = wire(makeChainRun('retry'))
  wrong.traces[0]!.id = 'f'.repeat(20)

  const first = runChain(DEFAULT_CHAIN, new AbortController().signal)
  await vi.waitFor(() => expect(io.sent).toHaveLength(1))
  io.reply(io.sent[0]!.id, wrong)
  await expect(first).rejects.toThrow(/不完整/)
  expect(io.listeners.size).toBe(0)

  const next = runChain(DEFAULT_CHAIN, new AbortController().signal)
  await vi.waitFor(() => expect(io.sent).toHaveLength(2))
  io.reply(io.sent[1]!.id, wire(makeChainRun('retry')))
  await expect(next).resolves.toEqual(wire(makeChainRun('retry')))
})
