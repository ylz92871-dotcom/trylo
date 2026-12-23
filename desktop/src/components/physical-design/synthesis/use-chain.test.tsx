import { act, cleanup, renderHook } from '@testing-library/react'
import { StrictMode, type ReactNode } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { ChainInputError, runChain } from './client'
import { makeChainRun } from './fixtures.test-support'
import { useChain } from './use-chain'
import { DEFAULT_CHAIN, type ChainInput, type ChainRun } from './types'

vi.mock('./client', async importOriginal => {
  const actual = await importOriginal<typeof import('./client')>()
  return { ...actual, runChain: vi.fn() }
})

const call = vi.mocked(runChain)
const strict = ({ children }: { children: ReactNode }) => <StrictMode>{children}</StrictMode>

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

async function submit(run: { current: ReturnType<typeof useChain> }, input: ChainInput = DEFAULT_CHAIN) {
  await act(async () => { await run.current.start(input) })
}

afterEach(() => { cleanup(); call.mockReset() })

it('opens read-only history without sending a request', () => {
  const recorded = makeChainRun('retry').result
  const { result } = renderHook(() => useChain({ input: DEFAULT_CHAIN, recorded }))

  expect(call).not.toHaveBeenCalled()
  expect(result.current.run).toBeNull()
  expect(result.current.recorded).toBe(recorded)
  expect(result.current.busy).toBe(false)
  expect(result.current.error).toBeNull()
  expect(result.current.active).toBe(1)
  expect(result.current.index).toBe(0)
})

it('normalizes a partial submit and exposes the completed run', async () => {
  const run = makeChainRun('retry')
  call.mockResolvedValue(run)
  const partial = { task: { start_mm: [-80, 0], target_mm: [80, 0] } } as ChainInput
  const { result } = renderHook(() => useChain({ input: DEFAULT_CHAIN }))

  await act(async () => { await result.current.start(partial) })

  expect(call).toHaveBeenCalledTimes(1)
  expect(call.mock.calls[0]![0]).toEqual(DEFAULT_CHAIN)
  expect(result.current.input).toEqual(DEFAULT_CHAIN)
  expect(result.current.run).toBe(run)
  expect(result.current.busy).toBe(false)
  expect(result.current.error).toBeNull()
  expect(result.current.active).toBe(1)
})

it('reports running while the request is pending', async () => {
  const pending = deferred<ChainRun>()
  call.mockReturnValue(pending.promise)
  const { result } = renderHook(() => useChain({ input: DEFAULT_CHAIN }))

  let started!: Promise<void>
  act(() => { started = result.current.start(DEFAULT_CHAIN) })
  expect(result.current.busy).toBe(true)
  expect(result.current.run).toBeNull()

  await act(async () => { pending.resolve(makeChainRun('linear')); await started })
  expect(result.current.busy).toBe(false)
})

it('keeps only the latest of two overlapping requests', async () => {
  const first = deferred<ChainRun>()
  const second = deferred<ChainRun>()
  call.mockImplementationOnce(() => first.promise).mockImplementationOnce(() => second.promise)
  const inputA: ChainInput = { ...DEFAULT_CHAIN, task: { ...DEFAULT_CHAIN.task, mass_g: 30 } }
  const inputB: ChainInput = { ...DEFAULT_CHAIN, task: { ...DEFAULT_CHAIN.task, mass_g: 90 } }
  const { result } = renderHook(() => useChain({ input: DEFAULT_CHAIN }))

  let pendingA!: Promise<void>
  let pendingB!: Promise<void>
  act(() => { pendingA = result.current.start(inputA) })
  act(() => { pendingB = result.current.start(inputB) })
  expect(call).toHaveBeenCalledTimes(2)
  expect((call.mock.calls[0]![1] as AbortSignal).aborted).toBe(true)

  await act(async () => { second.resolve(makeChainRun('linear')); await pendingB })
  await act(async () => { first.resolve(makeChainRun('retry')); await pendingA })

  expect(result.current.run?.result.attempts[0]?.assembly.links_mm).toEqual([])
  expect(result.current.input.task.mass_g).toBe(90)
  expect(result.current.error).toBeNull()
})

it('ignores a superseded rejection after the new request fails', async () => {
  const first = deferred<ChainRun>()
  const second = deferred<ChainRun>()
  call.mockImplementationOnce(() => first.promise).mockImplementationOnce(() => second.promise)
  const { result } = renderHook(() => useChain({ input: DEFAULT_CHAIN }))

  let pendingA!: Promise<void>
  let pendingB!: Promise<void>
  act(() => { pendingA = result.current.start(DEFAULT_CHAIN) })
  act(() => { pendingB = result.current.start({ ...DEFAULT_CHAIN, task: { ...DEFAULT_CHAIN.task, mass_g: 90 } }) })

  await act(async () => { second.reject(new Error('runtime_unavailable down')); await pendingB })
  expect(result.current.error?.kind).toBe('unavailable')

  await act(async () => { first.reject(new Error('late')); await pendingA })
  expect(result.current.error?.kind).toBe('unavailable')
  expect(result.current.run).toBeNull()
})

it('cancels the current request and allows a fresh start', async () => {
  const first = deferred<ChainRun>()
  call.mockImplementationOnce(() => first.promise).mockResolvedValueOnce(makeChainRun('linear'))
  const { result } = renderHook(() => useChain({ input: DEFAULT_CHAIN }))

  let pending!: Promise<void>
  act(() => { pending = result.current.start(DEFAULT_CHAIN) })
  act(() => { result.current.cancel() })

  expect(result.current.busy).toBe(false)
  expect(result.current.error?.kind).toBe('canceled')
  expect((call.mock.calls[0]![1] as AbortSignal).aborted).toBe(true)

  await act(async () => { first.resolve(makeChainRun('retry')); await pending })
  expect(result.current.run).toBeNull()

  let restarted!: Promise<void>
  act(() => { restarted = result.current.start(DEFAULT_CHAIN) })
  expect(result.current.busy).toBe(true)
  expect(result.current.error).toBeNull()
  await act(async () => { await restarted })
  expect(result.current.run?.result.attempts[0]?.assembly.links_mm).toEqual([])
})

it('does not clobber a completed run when cancel is idle', async () => {
  call.mockResolvedValue(makeChainRun('linear'))
  const { result } = renderHook(() => useChain({ input: DEFAULT_CHAIN }))
  await submit(result)

  act(() => { result.current.cancel() })

  expect(result.current.run?.result.verdict).toBe('pass')
  expect(result.current.error).toBeNull()
})

it('aborts the live request on unmount and ignores its late reply', async () => {
  const pending = deferred<ChainRun>()
  call.mockReturnValue(pending.promise)
  const { result, unmount } = renderHook(() => useChain({ input: DEFAULT_CHAIN }))

  let started!: Promise<void>
  act(() => { started = result.current.start(DEFAULT_CHAIN) })
  const signal = call.mock.calls[0]![1] as AbortSignal
  unmount()
  expect(signal.aborted).toBe(true)

  await act(async () => { pending.resolve(makeChainRun('linear')); await started })
})

it('keeps one request through StrictMode mount effects', async () => {
  const run = makeChainRun('retry')
  call.mockResolvedValue(run)
  const { result } = renderHook(() => useChain({ input: DEFAULT_CHAIN }), { wrapper: strict })

  await act(async () => { await result.current.start(DEFAULT_CHAIN) })

  expect(call).toHaveBeenCalledTimes(1)
  expect(result.current.run).toBe(run)
  expect(result.current.run?.result.selected_id).toBe(run.result.selected_id)
})

it('rejects an invalid envelope without sending a request', async () => {
  const { result } = renderHook(() => useChain({ input: DEFAULT_CHAIN }))
  const invalid: ChainInput = { ...DEFAULT_CHAIN, task: { ...DEFAULT_CHAIN.task, size_mm: 999 } }

  await act(async () => { await result.current.start(invalid) })

  expect(call).not.toHaveBeenCalled()
  expect(result.current.busy).toBe(false)
  expect(result.current.error).toMatchObject({ kind: 'input', field: 'task.size_mm', reason: 'out_of_range' })
})

it('sends zero stock and an empty grip list as a legal failed run', async () => {
  const blocked = makeChainRun('blocked')
  call.mockResolvedValue(blocked)
  const input: ChainInput = {
    ...DEFAULT_CHAIN,
    resources: { ...DEFAULT_CHAIN.resources, bar_mm: 0, stroke_mm: 0, grip_forces_n: [] },
  }
  const { result } = renderHook(() => useChain({ input: DEFAULT_CHAIN }))

  await submit(result, input)

  expect(call).toHaveBeenCalledTimes(1)
  expect(result.current.error).toBeNull()
  expect(result.current.run?.result.verdict).toBe('fail')
  expect(result.current.run?.result.selected_id).toBeNull()
  expect(result.current.active).toBe(-1)
})

it('keeps the last evidence attempt for a failed search', async () => {
  const retry = makeChainRun('retry')
  const failed: ChainRun = {
    ...retry,
    result: {
      ...retry.result,
      verdict: 'fail',
      reason: 'exhausted',
      selected_id: null,
      attempts: [retry.result.attempts[0]!],
    },
    traces: [retry.traces[0]!],
  }
  call.mockResolvedValue(failed)
  const { result } = renderHook(() => useChain({ input: DEFAULT_CHAIN }))

  await submit(result)

  expect(result.current.run?.result.verdict).toBe('fail')
  expect(result.current.run?.result.reason).toBe('exhausted')
  expect(result.current.active).toBe(0)
  expect(result.current.index).toBe(0)
})

it('keeps an unknown result readable instead of inventing success', async () => {
  call.mockResolvedValue(makeChainRun('blind'))
  const { result } = renderHook(() => useChain({ input: DEFAULT_CHAIN }))

  await submit(result)

  expect(result.current.error).toBeNull()
  expect(result.current.run?.result.verdict).toBe('unknown')
  expect(result.current.run?.result.selected_id).toBeNull()
  expect(result.current.active).toBe(-1)
  expect(result.current.index).toBe(0)
})

it.each([
  ['runtime_unavailable python missing', 'unavailable'],
  ['simulation_busy another run', 'busy'],
  ['simulation_cancelled by host', 'canceled'],
  ['NOT_CONNECTED host gone', 'failed'],
])('classifies %s as %s', async (message, kind) => {
  call.mockRejectedValue(new Error(message))
  const { result } = renderHook(() => useChain({ input: DEFAULT_CHAIN }))

  await submit(result)

  expect(result.current.error?.kind).toBe(kind)
  expect(result.current.run).toBeNull()
  expect(result.current.busy).toBe(false)
})

it('classifies a typed input rejection and keeps its field', async () => {
  call.mockRejectedValue(new ChainInputError('task.mass_g', 'out_of_range'))
  const { result } = renderHook(() => useChain({ input: DEFAULT_CHAIN }))

  await submit(result)

  expect(result.current.error).toMatchObject({ kind: 'input', field: 'task.mass_g', reason: 'out_of_range' })
})

it('clears a failed attempt on the next submit', async () => {
  call.mockRejectedValueOnce(new Error('runtime_unavailable down'))
    .mockResolvedValueOnce(makeChainRun('linear'))
  const { result } = renderHook(() => useChain({ input: DEFAULT_CHAIN }))

  await submit(result)
  expect(result.current.error?.kind).toBe('unavailable')

  await submit(result)
  expect(result.current.error).toBeNull()
  expect(result.current.run?.result.verdict).toBe('pass')
})

it('does not let an old selected body survive a new task failure', async () => {
  const first = makeChainRun('retry')
  call.mockResolvedValueOnce(first).mockRejectedValueOnce(new Error('runtime_unavailable down'))
  const { result } = renderHook(() => useChain({ input: DEFAULT_CHAIN }))

  await submit(result)
  expect(result.current.run?.result.selected_id).toBe(first.result.selected_id)

  let started!: Promise<void>
  act(() => {
    started = result.current.start({ ...DEFAULT_CHAIN, task: { ...DEFAULT_CHAIN.task, mass_g: 90 } })
  })
  // The previous winner must disappear before the replacement succeeds.
  expect(result.current.run).toBeNull()

  await act(async () => { await started })
  expect(result.current.run).toBeNull()
  expect(result.current.error?.kind).toBe('unavailable')
})

it('replaces an old winner with the new failed result', async () => {
  call.mockResolvedValueOnce(makeChainRun('retry')).mockResolvedValueOnce(makeChainRun('blocked'))
  const { result } = renderHook(() => useChain({ input: DEFAULT_CHAIN }))

  await submit(result)
  expect(result.current.run?.result.verdict).toBe('pass')

  await submit(result, { ...DEFAULT_CHAIN, task: { ...DEFAULT_CHAIN.task, mass_g: 90 } })

  expect(result.current.run?.result.verdict).toBe('fail')
  expect(result.current.run?.result.selected_id).toBeNull()
  expect(result.current.run?.result.attempts).toEqual([])
  expect(result.current.active).toBe(-1)
})

it('resets the frame cursor on select and clamps seek to the active trace', async () => {
  const run = makeChainRun('retry')
  call.mockResolvedValue(run)
  const { result } = renderHook(() => useChain({ input: DEFAULT_CHAIN }))
  await submit(result)
  expect(result.current.active).toBe(1)

  act(() => { result.current.select(0) })
  expect(result.current.active).toBe(0)
  expect(result.current.index).toBe(0)

  act(() => { result.current.seek(7) })
  expect(result.current.index).toBe(7)
  act(() => { result.current.seek(9999) })
  expect(result.current.index).toBe(run.traces[0]!.frames.length - 1)
  act(() => { result.current.seek(-5) })
  expect(result.current.index).toBe(0)

  act(() => { result.current.select(1) })
  expect(result.current.index).toBe(0)
  act(() => { result.current.select(99) })
  expect(result.current.active).toBe(1)
  expect(result.current.run?.result.selected_id).toBe(run.result.selected_id)
})

it('does not move a history cursor that has no trace', () => {
  const recorded = makeChainRun('retry').result
  const { result } = renderHook(() => useChain({ input: DEFAULT_CHAIN, recorded }))

  act(() => { result.current.select(0) })
  act(() => { result.current.seek(12) })

  expect(result.current.active).toBe(0)
  expect(result.current.index).toBe(0)
  expect(call).not.toHaveBeenCalled()
})

it('keeps the recorded history beside a new local run', async () => {
  const recorded = makeChainRun('retry').result
  call.mockResolvedValue(makeChainRun('linear'))
  const { result } = renderHook(() => useChain({ input: DEFAULT_CHAIN, recorded }))

  await submit(result)

  expect(result.current.recorded).toBe(recorded)
  expect(result.current.run?.result.attempts[0]?.assembly.links_mm).toEqual([])
  expect(result.current.active).toBe(0)
})
