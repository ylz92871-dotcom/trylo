import { act, renderHook, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { useSoftwareWorkspace } from './use-software-workspace'
import type { ToolingFacade } from './tooling-facade'
import {
  softwareScopeKey,
  type SoftwareCommand,
  type SoftwareFrame,
  type SoftwareResult,
  type SoftwareState,
} from './software-workspace-types'

const scope = { projectRoot: 'D:/project', conversationId: 'chat' }
const state: SoftwareState = {
  scope: softwareScopeKey(scope),
  sessionId: 'native-1',
  revision: 1,
  state: 'running',
  detail: '',
  control: 'agent',
  inFlight: 0,
  applications: [],
  windows: [{ id: '10', title: 'CAD', dialog: false, rect: [0, 0, 800, 600] }],
}
const frame: SoftwareFrame = {
  sessionId: 'native-1',
  seq: 1,
  windowId: '10',
  mode: 'window',
  title: 'CAD',
  dialog: false,
  data: 'image',
  mimeType: 'image/jpeg',
  width: 800,
  height: 600,
  timestamp: 100,
}
function pending<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  return {
    promise: new Promise<T>((yes, no) => {
      resolve = yes
      reject = no
    }),
    resolve: (value: T) => resolve(value),
    reject: (error: Error) => reject(error),
  }
}

describe('software workspace observations', () => {
  it('lets the current input finish and drops queued input on hand-back', async () => {
    const firstInput = pending<SoftwareResult>()
    const mutations: string[] = []
    let held = true
    const facade = {
      softwareWorkspace: vi.fn(async (request: SoftwareCommand): Promise<SoftwareResult> => {
        if (request.operation === 'status') return { ...state, control: held ? 'user' : 'agent' }
        if (request.operation === 'snapshot') return frame
        if (request.operation === 'input') {
          if (request.input.kind === 'text') mutations.push(request.input.text)
          return firstInput.promise
        }
        if (request.operation === 'control') {
          held = request.input.heldByUser
          mutations.push('hand-back')
        }
        return { ok: true }
      }),
    } as unknown as ToolingFacade
    const hook = renderHook(() => useSoftwareWorkspace({ ...scope, facade }))
    act(() => hook.result.current.setOpen(true))
    await waitFor(() => expect(hook.result.current.frame?.windowId).toBe('10'))
    const type = (text: string): Promise<void> =>
      hook.result.current.command(
        {
          operation: 'input',
          input: { kind: 'text', windowId: '10', text },
        },
        frame.sessionId,
      )
    let first!: Promise<void>
    await act(async () => {
      first = type('a')
      await Promise.resolve()
    })
    expect(mutations).toEqual(['a'])
    expect(hook.result.current.busy).toBe(false)

    await act(async () => {
      const queued = type('b')
      const handBack = hook.result.current.command({
        operation: 'control',
        input: { heldByUser: false },
      })
      firstInput.resolve({ ok: true })
      await Promise.all([first, queued, handBack])
    })
    expect(mutations).toEqual(['a', 'hand-back'])
    expect(hook.result.current.state?.control).toBe('agent')
  })

  it('removes a frame as soon as the native window disappears', async () => {
    const facade = {
      softwareWorkspace: vi
        .fn()
        .mockResolvedValueOnce(state)
        .mockResolvedValueOnce(frame)
        .mockResolvedValueOnce({ ...state, revision: 2, windows: [] }),
    } as unknown as ToolingFacade
    const hook = renderHook(() => useSoftwareWorkspace({ ...scope, facade }))

    await act(async () => hook.result.current.refresh())
    expect(hook.result.current.frame?.windowId).toBe('10')
    await act(async () => hook.result.current.refresh())
    expect(hook.result.current.frame).toBeUndefined()
  })

  it('keeps the last pixels visible while capturing the resized window', async () => {
    const picture = pending<SoftwareResult>()
    const resized = { ...frame, width: 980, height: 680, seq: 2 }
    const request = vi
      .fn()
      .mockResolvedValueOnce(state)
      .mockResolvedValueOnce(frame)
      .mockResolvedValueOnce({
        ...state,
        revision: 2,
        windows: [{ ...state.windows[0], rect: [0, 0, 980, 680] }],
      })
      .mockReturnValueOnce(picture.promise)
    const facade = { softwareWorkspace: request } as unknown as ToolingFacade
    const hook = renderHook(() => useSoftwareWorkspace({ ...scope, facade }))
    await act(async () => hook.result.current.refresh())

    let pull!: Promise<void>
    await act(async () => {
      pull = hook.result.current.refresh()
      await Promise.resolve()
    })
    expect(request).toHaveBeenCalledTimes(4)
    expect(hook.result.current.frame).toEqual(frame)

    await act(async () => {
      picture.resolve(resized)
      await pull
    })
    expect(hook.result.current.frame).toEqual(resized)
  })

  it('coalesces pulls and rejects a late screenshot after changing view', async () => {
    const picture = pending<SoftwareResult>()
    const request = vi.fn().mockResolvedValueOnce(state).mockReturnValueOnce(picture.promise)
    const facade = { softwareWorkspace: request } as unknown as ToolingFacade
    const hook = renderHook(() => useSoftwareWorkspace({ ...scope, facade }))
    let pull!: Promise<void>
    await act(async () => {
      pull = hook.result.current.refresh()
      await Promise.resolve()
    })
    expect(hook.result.current.refresh()).toBe(pull)
    act(() => hook.result.current.setMode('model'))
    await act(async () => {
      picture.resolve(frame)
      await pull
    })
    expect(hook.result.current.frame).toBeUndefined()
    expect(request).toHaveBeenCalledTimes(2)
  })
  it('does not carry a failed observation or pixels into another conversation', async () => {
    const observed = pending<SoftwareResult>()
    const facade = {
      softwareWorkspace: vi.fn().mockReturnValue(observed.promise),
    } as unknown as ToolingFacade
    const hook = renderHook(
      ({ conversationId }) => useSoftwareWorkspace({ ...scope, conversationId, facade }),
      { initialProps: { conversationId: 'chat' } },
    )
    let pull!: Promise<void>
    act(() => {
      pull = hook.result.current.refresh()
    })
    hook.rerender({ conversationId: 'other-chat' })
    await act(async () => {
      observed.reject(new Error('old process disconnected'))
      await pull
    })
    expect(hook.result.current.error).toBe('')
    expect(hook.result.current.frame).toBeUndefined()
  })
})
