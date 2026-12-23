import { afterEach, expect, it, vi } from 'vitest'
import { runSimulation } from './simulation-client'
import { DEFAULT_EXPERIMENT } from './types'

const native = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: native.invoke }))
vi.mock('@tauri-apps/api/event', () => ({ listen: native.listen }))

const empty = { result: { scope: 'local', task: DEFAULT_EXPERIMENT.task, attempts: [],
  reason: 'no_feasible_body', verdict: 'fail' }, traces: [] }

function transport() {
  const listeners = new Set<(value: {payload: string}) => void>()
  const sent: {id: string, method: string, params: {requestId: string}}[] = []
  native.listen.mockImplementation(async (event, cb) => {
    expect(event).toBe('servicehost://frame')
    listeners.add(cb)
    return () => listeners.delete(cb)
  })
  native.invoke.mockImplementation(async (name, {frame}) => {
    expect(name).toBe('servicehost_send')
    sent.push(JSON.parse(frame))
  })
  function receive(msg: object) {
    for (const listener of listeners) listener({payload: JSON.stringify({version: 1, ...msg})})
  }
  return { sent, listeners, receive, reply: (id: string, result: unknown) =>
    receive({type: 'response', id, ok: true, result}) }
}

afterEach(() => { vi.resetAllMocks(); vi.useRealTimers() })

it('requests autonomous revision explicitly and does not invent a candidate for an impossible task', async () => {
  const io = transport()
  const pending = runSimulation(DEFAULT_EXPERIMENT, new AbortController().signal, 'optimize')
  await vi.waitFor(() => expect(io.sent).toHaveLength(1))
  const request = io.sent[0]!
  io.reply(request.id, empty)
  expect(await pending).toEqual(empty)
  expect(request.params).toEqual({ requestId: expect.any(String), experiment: DEFAULT_EXPERIMENT, optimize: true })
})

it('sends just the experiment to the desktop host and waits past the configuration RPC deadline', async () => {
  const io = transport()
  vi.useFakeTimers()
  const pending = runSimulation(DEFAULT_EXPERIMENT, new AbortController().signal)
  await vi.advanceTimersByTimeAsync(31_000)
  const [run] = io.sent
  expect(run?.method).toBe('tooling.simulateBody')
  expect(run?.params).toEqual({requestId: expect.any(String), experiment: DEFAULT_EXPERIMENT})
  io.reply(run!.id, empty)
  expect(await pending).toEqual(empty)
  expect(io.listeners.size).toBe(0)
})

it('does not start a cancelled request and stops only the requested run', async () => {
  const io = transport()
  const abort = new AbortController()
  const one = runSimulation(DEFAULT_EXPERIMENT, abort.signal)
  const two = runSimulation(DEFAULT_EXPERIMENT, new AbortController().signal)
  await vi.waitFor(() => expect(io.sent).toHaveLength(2))
  abort.abort()
  const [a, b, cancel] = io.sent
  expect(a!.params.requestId).not.toBe(b!.params.requestId)
  expect(cancel?.method).toBe('tooling.cancelBodySimulation')
  expect(cancel?.params).toEqual({requestId: a!.params.requestId})
  io.reply(cancel!.id, {cancelled: true})
  io.reply(a!.id, empty)
  io.reply(b!.id, empty)
  await expect(one).rejects.toMatchObject({name: 'AbortError'})
  await expect(two).resolves.toEqual(empty)
  await expect(runSimulation(DEFAULT_EXPERIMENT, abort.signal)).rejects.toMatchObject({name: 'AbortError'})
  expect(io.sent).toHaveLength(3)
  expect(io.listeners.size).toBe(0)
})

it('rejects a disconnected host, then accepts a later request on its own subscription', async () => {
  const io = transport()
  const pending = runSimulation(DEFAULT_EXPERIMENT, new AbortController().signal)
  await vi.waitFor(() => expect(io.sent).toHaveLength(1))
  io.receive({type: 'event', topic: 'servicehost.exit', payload: {}})
  await expect(pending).rejects.toMatchObject({code: 'NOT_CONNECTED'})
  expect(io.listeners.size).toBe(0)

  const next = runSimulation(DEFAULT_EXPERIMENT, new AbortController().signal)
  await vi.waitFor(() => expect(io.sent).toHaveLength(2))
  io.reply(io.sent[0]!.id, null)
  io.reply(io.sent[1]!.id, empty)
  await expect(next).resolves.toEqual(empty)
  expect(io.listeners.size).toBe(0)
})

it.each(['complete', 'missing', 'duplicate', 'corrupt'])('checks %s multi-frame replies', async mode => {
  const io = transport()
  const pending = runSimulation(DEFAULT_EXPERIMENT, new AbortController().signal)
  await vi.waitFor(() => expect(io.sent).toHaveLength(1))
  const {id, params: {requestId}} = io.sent[0]!
  function emit(index: number, text: string, owner = requestId) {
    io.receive({type: 'event', topic: 'tooling.bodySimulationPart', payload: {requestId: owner, index, text}})
  }
  const text = JSON.stringify(empty)
  emit(0, 'other run', 'foreign')
  emit(0, text.slice(0, 5))
  if (mode === 'duplicate') emit(0, text.slice(0, 5))
  if (mode !== 'missing') emit(1, mode === 'corrupt' ? 'broken' : text.slice(5))
  io.reply(id, {parts: 2})
  if (mode === 'complete') await expect(pending).resolves.toEqual(empty)
  else await expect(pending).rejects.toThrow(/不完整/)
  expect(io.listeners.size).toBe(0)
})

it.each(['wrong-task', 'wrong-id', 'missing-frame', 'wrong-time', 'wrong-size', 'invalid-status'])(
  'does not play incompatible host data (%s)', async issue => {
    const io = transport()
    const pending = runSimulation(DEFAULT_EXPERIMENT, new AbortController().signal)
    await vi.waitFor(() => expect(io.sent).toHaveLength(1))
    const body = {axes: 'xz', span_mm: 220, opening_mm: 42, grip_force_n: 1, pad_friction: 1.1, rail_y_mm: 0}
    const attempt = {id: 'one', body, metrics: {}, verdict: 'fail', reason: 'no_grasp',
      choice: 'lowest_feasible_cost', final_mm: [-80, 0, 15], electrical: {duration_ms: 10}}
    const first = {t_ms: 0, tcp_mm: [0, 0, 140], phase: 'approach', block_mm: [-80, 0, 15],
      gap_mm: 42, quat_wxyz: [1, 0, 0, 0], finger_n: [0, 0], touch: false}
    const last = {...first, t_ms: issue === 'wrong-time' ? 30 : 10}
    if (issue === 'wrong-size') last.block_mm = [1]
    const task = {...DEFAULT_EXPERIMENT.task}
    if (issue === 'wrong-task') task.hold_ms += 10
    if (issue === 'invalid-status') attempt.verdict = 'done'
    io.reply(io.sent[0]!.id, {
      result: {...empty.result, attempts: [attempt], task},
      traces: [{id: issue === 'wrong-id' ? 'two' : 'one', frames: issue === 'missing-frame' ? [first] : [first, last]}],
    })
    await expect(pending).rejects.toThrow(/不完整/)
    expect(io.listeners.size).toBe(0)
  },
)
