import '@testing-library/jest-dom/vitest'
import { StrictMode, useState } from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChainPlayback } from './ChainPlayback'
import type { ChainAttempt, ChainFrame, ChainTrace } from './types'

const FIRST_ID = 'ed5c522e3e64562fb73b'
const SECOND_ID = '4a3bcdadf183cecf341d'
const SHORT_ID = 'd33324d5e80ba431e26d'

type Run = readonly [phase: string, first: number, last: number]

// Phase runs copied from the retry case's view traces. Only the boundaries
// matter to playback; the dynamics stay in the worker.
const FIRST_RUNS: readonly Run[] = [
  ['initial', 0, 0], ['approach', 1, 219], ['settle', 220, 244], ['descend', 245, 286],
  ['close', 287, 326], ['lift', 327, 368], ['transfer', 369, 473], ['lower', 474, 515],
  ['release', 516, 555], ['retract', 556, 597], ['observe', 598, 657],
]
const SECOND_RUNS: readonly Run[] = [
  ['initial', 0, 0], ['approach', 1, 282], ['settle', 283, 307], ['descend', 308, 349],
  ['close', 350, 389], ['lift', 390, 431], ['transfer', 432, 536], ['lower', 537, 578],
  ['release', 579, 618], ['retract', 619, 660], ['observe', 661, 720],
]

let now = 0
let nextHandle = 1
let pending = new Map<number, FrameRequestCallback>()

function installClock() {
  now = 0
  nextHandle = 1
  pending = new Map()
  vi.spyOn(performance, 'now').mockImplementation(() => now)
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    const handle = nextHandle++
    pending.set(handle, callback)
    return handle
  })
  vi.stubGlobal('cancelAnimationFrame', (handle: number) => {
    pending.delete(handle)
  })
}

function advance(ms: number) {
  now += ms
  const due = [...pending.values()]
  pending.clear()
  act(() => {
    for (const callback of due) callback(now)
  })
}

function frame(t_ms: number, phase: string): ChainFrame {
  return {
    t_ms, phase, valid: true,
    encoder_mm: [0, 0, 140], tcp_mm: [0, 0, 140], block_mm: [-80, 0, 15],
    half_extent_mm: [15, 15, 15], quat_wxyz: [1, 0, 0, 0], finger_offsets_mm: [-21, 21],
    contact_n: 0, gap_mm: 42, touch: false, finger_n: [0, 0],
    joints_si: [], command_si: [], effort_si: [],
  }
}

function timeline(runs: readonly Run[], step = 10): ChainFrame[] {
  const frames: ChainFrame[] = []
  for (const [phase, first, last] of runs) {
    for (let index = first; index <= last; index++) frames.push(frame(index * step, phase))
  }
  return frames
}

function simpleFrames(count: number): ChainFrame[] {
  return Array.from({ length: count }, (_, index) =>
    frame(index * 10, index === 0 ? 'initial' : 'observe'))
}

function attempt(
  id: string,
  metrics: ChainAttempt['metrics'],
  verdict: ChainAttempt['verdict'] = 'pass',
): ChainAttempt {
  return {
    id, choice: 'minimum_actuators', verdict, reason: 'test',
    assembly: { base_mm: [0, -150], links_mm: [], stroke_mm: 100, opening_mm: 42,
      pad_friction: 1.1, grip_force_n: 1 },
    metrics, final_mm: [80, 0, 15],
  }
}

const FIRST = attempt(FIRST_ID, { sample_ms: 10, samples: 658, unloaded_at_ms: 5080 }, 'fail')
const SECOND = attempt(SECOND_ID, { sample_ms: 10, samples: 721, first_touch_ms: 3840,
  pickup_ms: 3970, release_ms: 5840, withdrawn_at_ms: 6420, withdrawn_ms: 780, hold_ms: 400 })
const FIRST_TRACE: ChainTrace = { id: FIRST_ID, axes: [], frames: timeline(FIRST_RUNS) }
const SECOND_TRACE: ChainTrace = { id: SECOND_ID, axes: [], frames: timeline(SECOND_RUNS) }
// short.json uses the same phase boundaries as the first retry attempt.
const SHORT = attempt(SHORT_ID, { sample_ms: 10, samples: 658, first_touch_ms: 3210,
  pickup_ms: 3330, release_ms: 5210, withdrawn_at_ms: 5790, withdrawn_ms: 780, hold_ms: 400 })
const SHORT_TRACE: ChainTrace = { id: SHORT_ID, axes: [], frames: timeline(FIRST_RUNS) }
const CLOCK_TRACE: ChainTrace = { id: 'clock', axes: [], frames: simpleFrames(100) }
const SCRUB_TRACE: ChainTrace = { id: 'scrub', axes: [], frames: simpleFrames(400) }

function Controlled({
  attempt: chainAttempt,
  trace,
  initial = 0,
  seeks,
}: {
  attempt: ChainAttempt
  trace: ChainTrace
  initial?: number
  seeks: number[]
}) {
  const [index, setIndex] = useState(initial)
  return (
    <ChainPlayback
      attempt={chainAttempt}
      trace={trace}
      index={index}
      onSeek={(next) => {
        seeks.push(next)
        setIndex(next)
      }}
    />
  )
}

function AttemptHarness({ seeks }: { seeks: number[] }) {
  const [active, setActive] = useState(0)
  const [index, setIndex] = useState(0)
  return (
    <>
      <button type="button" onClick={() => { setActive(0); setIndex(0) }}>第一条尝试</button>
      <button type="button" onClick={() => { setActive(1); setIndex(0) }}>第二条尝试</button>
      <ChainPlayback
        attempt={active === 0 ? FIRST : SECOND}
        trace={active === 0 ? FIRST_TRACE : SECOND_TRACE}
        index={index}
        onSeek={(next) => {
          seeks.push(next)
          setIndex(next)
        }}
      />
    </>
  )
}

beforeEach(installClock)

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('ChainPlayback', () => {
  it('jumps the first retry attempt to the 5.08 s unload and starts the second at zero', () => {
    const seeks: number[] = []
    render(<AttemptHarness seeks={seeks} />)

    expect(screen.getByText('0.00 / 6.57 s')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '定位到失载，5.08 秒' }))
    expect(seeks).toEqual([508])
    expect(screen.getByText('5.08 / 6.57 s')).toBeInTheDocument()
    expect((screen.getByRole('slider', { name: '回放进度' }) as HTMLInputElement).value).toBe('508')
    expect(screen.getByRole('button', { name: '定位到放下，4.74 秒' }))
      .toHaveAttribute('aria-current', 'step')

    fireEvent.click(screen.getByRole('button', { name: '第二条尝试' }))
    expect(seeks).toEqual([508])
    expect(screen.getByText('0.00 / 7.20 s')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /失载/ })).toBeNull()
    expect(screen.getByRole('button', { name: '定位到释放，5.84 秒' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '播放轨迹' }))
    advance(100)
    expect(seeks.slice(1)).toEqual([10])
  })

  it('jumps to a phase start and marks the active phase', () => {
    const seeks: number[] = []
    render(<Controlled attempt={FIRST} trace={FIRST_TRACE} seeks={seeks} />)

    fireEvent.click(screen.getByRole('button', { name: '定位到合拢，2.87 秒' }))
    expect(seeks).toEqual([287])
    expect(screen.getByRole('button', { name: '定位到合拢，2.87 秒' }))
      .toHaveAttribute('aria-current', 'step')
    expect(screen.getByText('2.87 / 6.57 s')).toBeInTheDocument()
  })

  it('anchors the short case at its own touch and withdraw samples', () => {
    const seeks: number[] = []
    render(<Controlled attempt={SHORT} trace={SHORT_TRACE} seeks={seeks} />)

    fireEvent.click(screen.getByRole('button', { name: '定位到触碰，3.21 秒' }))
    expect(seeks).toEqual([321])

    fireEvent.click(screen.getByRole('button', { name: '定位到撤离，5.79 秒' }))
    expect(seeks.at(-1)).toBe(579)
    expect(screen.getByText('5.79 / 6.57 s')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /失载/ })).toBeNull()
  })

  it('keeps phase jumps but hides event jumps when the trace belongs to another attempt', () => {
    const seeks: number[] = []
    render(<Controlled attempt={FIRST} trace={{ ...FIRST_TRACE, id: 'other-trace' }} seeks={seeks} />)

    expect(screen.getByText('本次尝试没有可定位的事件。')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '定位到合拢，2.87 秒' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /失载/ })).toBeNull()
  })

  it('jumps several recorded samples per animation tick at 2x and stops at the last', () => {
    const seeks: number[] = []
    render(<Controlled attempt={FIRST} trace={CLOCK_TRACE} seeks={seeks} />)

    fireEvent.change(screen.getByRole('combobox', { name: '回放速度' }), { target: { value: '2' } })
    fireEvent.click(screen.getByRole('button', { name: '播放轨迹' }))
    expect(pending.size).toBe(1)

    advance(100)
    expect(seeks.at(-1)).toBe(20)
    advance(100)
    expect(seeks.at(-1)).toBe(40)

    advance(1000)
    expect(seeks.at(-1)).toBe(99)
    expect(pending.size).toBe(0)
    expect(screen.getByRole('button', { name: '从头重播' })).toBeInTheDocument()

    const count = seeks.length
    advance(500)
    expect(seeks).toHaveLength(count)
  })

  it('stops advancing while paused and resumes from the current cursor', () => {
    const seeks: number[] = []
    render(<Controlled attempt={FIRST} trace={CLOCK_TRACE} seeks={seeks} />)

    fireEvent.click(screen.getByRole('button', { name: '播放轨迹' }))
    advance(50)
    expect(seeks.at(-1)).toBe(5)

    fireEvent.click(screen.getByRole('button', { name: '暂停回放' }))
    expect(pending.size).toBe(0)
    advance(500)
    expect(seeks.at(-1)).toBe(5)

    fireEvent.click(screen.getByRole('button', { name: '播放轨迹' }))
    advance(50)
    expect(seeks.at(-1)).toBe(10)
  })

  it('changes speed mid-play without jumping the cursor', () => {
    const seeks: number[] = []
    render(<Controlled attempt={FIRST} trace={CLOCK_TRACE} seeks={seeks} />)

    fireEvent.click(screen.getByRole('button', { name: '播放轨迹' }))
    advance(50)
    expect(seeks.at(-1)).toBe(5)

    fireEvent.change(screen.getByRole('combobox', { name: '回放速度' }), { target: { value: '2' } })
    advance(50)
    expect(seeks.at(-1)).toBe(15)
  })

  it('holds both ends and restarts from the first sample', () => {
    const seeks: number[] = []
    render(<Controlled attempt={FIRST} trace={CLOCK_TRACE} seeks={seeks} />)
    const root = screen.getByRole('group', { name: '回放与事件跳转' })

    expect(screen.getByRole('button', { name: '上一帧' })).toBeDisabled()
    fireEvent.keyDown(root, { key: 'ArrowLeft' })
    fireEvent.keyDown(root, { key: 'Home' })
    expect(seeks).toEqual([])

    fireEvent.click(screen.getByRole('button', { name: '下一帧' }))
    expect(seeks).toEqual([1])

    fireEvent.keyDown(root, { key: 'End' })
    expect(seeks.at(-1)).toBe(99)
    expect(screen.getByRole('button', { name: '下一帧' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '从头重播' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '从头重播' }))
    expect(seeks.at(-1)).toBe(0)
    advance(20)
    expect(seeks.at(-1)).toBe(2)
  })

  it('keeps one clock when mounted twice and releases it on unmount', () => {
    const seeks: number[] = []
    const first = render(<Controlled attempt={FIRST} trace={CLOCK_TRACE} seeks={seeks} />)

    fireEvent.click(screen.getByRole('button', { name: '播放轨迹' }))
    expect(pending.size).toBe(1)
    advance(30)
    expect(seeks.at(-1)).toBe(3)

    first.unmount()
    expect(pending.size).toBe(0)
    const count = seeks.length
    advance(50)
    expect(seeks).toHaveLength(count)

    render(<Controlled attempt={FIRST} trace={CLOCK_TRACE} seeks={seeks} />)
    fireEvent.click(screen.getByRole('button', { name: '播放轨迹' }))
    advance(20)
    expect(seeks.at(-1)).toBe(2)
  })

  it('does not duplicate the clock under StrictMode', () => {
    const seeks: number[] = []
    render(
      <StrictMode>
        <Controlled attempt={FIRST} trace={CLOCK_TRACE} seeks={seeks} />
      </StrictMode>,
    )

    fireEvent.click(screen.getByRole('button', { name: '播放轨迹' }))
    expect(pending.size).toBe(1)
    advance(20)
    expect(seeks.at(-1)).toBe(2)
  })

  it('pauses when the document is hidden and does not auto-resume', () => {
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
    const seeks: number[] = []
    render(<Controlled attempt={FIRST} trace={CLOCK_TRACE} seeks={seeks} />)

    fireEvent.click(screen.getByRole('button', { name: '播放轨迹' }))
    advance(20)
    expect(seeks.at(-1)).toBe(2)

    hidden.mockReturnValue(true)
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(pending.size).toBe(0)
    expect(screen.getByRole('button', { name: '播放轨迹' })).toBeInTheDocument()

    advance(200)
    expect(seeks.at(-1)).toBe(2)

    hidden.mockReturnValue(false)
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(screen.getByRole('button', { name: '播放轨迹' })).toBeInTheDocument()
  })

  it('pauses when the window loses focus', () => {
    const seeks: number[] = []
    render(<Controlled attempt={FIRST} trace={CLOCK_TRACE} seeks={seeks} />)

    fireEvent.click(screen.getByRole('button', { name: '播放轨迹' }))
    advance(20)
    expect(seeks.at(-1)).toBe(2)

    act(() => { window.dispatchEvent(new Event('blur')) })
    expect(pending.size).toBe(0)
    advance(100)
    expect(seeks.at(-1)).toBe(2)
  })

  it('keeps focus while arrow keys step frames', () => {
    const seeks: number[] = []
    render(<Controlled attempt={FIRST} trace={CLOCK_TRACE} initial={10} seeks={seeks} />)
    const play = screen.getByRole('button', { name: '播放轨迹' })

    play.focus()
    expect(document.activeElement).toBe(play)

    fireEvent.keyDown(play, { key: 'ArrowRight' })
    expect(seeks.at(-1)).toBe(11)
    expect(document.activeElement).toBe(play)

    fireEvent.keyDown(play, { key: 'ArrowLeft' })
    expect(seeks.at(-1)).toBe(10)

    const count = seeks.length
    fireEvent.keyDown(screen.getByRole('slider', { name: '回放进度' }), { key: 'ArrowRight' })
    expect(seeks).toHaveLength(count)
  })

  it('pauses when the scrubber moves to another sample', () => {
    const seeks: number[] = []
    render(<Controlled attempt={FIRST} trace={SCRUB_TRACE} seeks={seeks} />)

    fireEvent.click(screen.getByRole('button', { name: '播放轨迹' }))
    advance(50)
    expect(seeks.at(-1)).toBe(5)

    fireEvent.change(screen.getByRole('slider', { name: '回放进度' }), { target: { value: '300' } })
    expect(seeks.at(-1)).toBe(300)
    expect(pending.size).toBe(0)
    expect(screen.getByRole('button', { name: '播放轨迹' })).toBeInTheDocument()
  })

  it('releases the previous clock when the attempt changes mid-play', () => {
    const seeks: number[] = []
    render(<AttemptHarness seeks={seeks} />)

    fireEvent.click(screen.getByRole('button', { name: '播放轨迹' }))
    advance(100)
    expect(seeks.at(-1)).toBe(10)

    fireEvent.click(screen.getByRole('button', { name: '第二条尝试' }))
    expect(pending.size).toBe(0)
    expect(screen.getByText('0.00 / 7.20 s')).toBeInTheDocument()

    const count = seeks.length
    advance(500)
    expect(seeks).toHaveLength(count)
  })

  it('disables transport for a single-sample trace', () => {
    const seeks: number[] = []
    render(<Controlled attempt={FIRST} trace={{ id: 'single', axes: [], frames: [frame(0, 'initial')] }} seeks={seeks} />)

    expect(screen.getByRole('button', { name: '单帧无需播放' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '上一帧' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '下一帧' })).toBeDisabled()
    expect(screen.getByRole('slider', { name: '回放进度' })).toBeDisabled()
  })

  it('shows an empty state for a trace without samples', () => {
    render(
      <ChainPlayback
        attempt={FIRST}
        trace={{ id: FIRST_ID, axes: [], frames: [] }}
        index={0}
        onSeek={() => {}}
      />,
    )

    expect(screen.getByRole('status')).toHaveTextContent('这次尝试没有可回放的采样')
    expect(screen.queryByRole('slider')).toBeNull()
  })
})
