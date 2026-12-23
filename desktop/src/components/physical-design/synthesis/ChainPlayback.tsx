// Playback for one synthesized chain trace. The parent owns the frame cursor
// and this component owns the only clock; every tick reports through onSeek
// and never keeps a second cursor of its own.
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { Pause, Play, RotateCcw, StepBack, StepForward } from 'lucide-react'
import { phaseName } from '../MotionIndex'
import { chainEvents, type ChainEventLabel } from './events'
import type { ChainAttempt, ChainTrace } from './types'

interface ChainPlaybackProps {
  attempt: ChainAttempt
  trace: ChainTrace
  index: number
  onSeek: (index: number) => void
}

interface Clock {
  fromMs: number
  at: number
  speed: number
}

const EVENT_NAMES: Record<ChainEventLabel, string> = {
  touch: '触碰',
  lift: '举起',
  unload: '失载',
  release: '释放',
  withdraw: '撤离',
}

const SPEEDS = [0.25, 0.5, 1, 2] as const

// The old simulation has no visual for the synthesized pre-motion sample or
// its settle phase, so name only those two here and keep every other label in
// MotionIndex's shared vocabulary.
const CHAIN_PHASE_NAMES: Record<string, string> = { initial: '初始', settle: '稳定' }

function seconds(ms: number): string {
  return (ms / 1000).toFixed(2)
}

function segmentName(phase: string): string {
  return CHAIN_PHASE_NAMES[phase] ?? phaseName(phase)
}

export function ChainPlayback({ attempt, trace, index, onSeek }: ChainPlaybackProps) {
  const frames = trace.frames
  const last = frames.length - 1
  const requested = Number.isFinite(index) ? Math.trunc(index) : 0
  const cursorIndex = last < 0 ? 0 : Math.min(last, Math.max(0, requested))
  const frame = frames[cursorIndex]

  const { segments, events } = useMemo(() => chainEvents(attempt, trace), [attempt, trace])

  const [playing, setPlaying] = useState(false)
  const [speed, setSpeed] = useState(1)
  const [clockKey, setClockKey] = useState(() => attempt.id + '\u0000' + trace.id)
  const key = attempt.id + '\u0000' + trace.id

  // A new attempt or trace must not inherit the previous clock. Adjust during
  // render so the first committed frame of the new trace is already paused.
  if (clockKey !== key) {
    setClockKey(key)
    setPlaying(false)
  }

  const cursor = useRef(cursorIndex)
  const reported = useRef<number | null>(null)
  const clock = useRef<Clock | null>(null)
  const frameHandle = useRef<number | null>(null)
  const seek = useRef(onSeek)

  useEffect(() => {
    seek.current = onSeek
  }, [onSeek])

  // Keep the clock anchored to the parent's cursor. When this component
  // reported the move itself the clock keeps running; any other cursor move
  // (a signal tap or a host-driven seek) restarts from that frame.
  useEffect(() => {
    cursor.current = cursorIndex
    if (!playing) {
      reported.current = null
      return
    }
    if (reported.current === cursorIndex) {
      reported.current = null
      return
    }
    const anchor = frames[cursorIndex]
    if (anchor) clock.current = { fromMs: anchor.t_ms, at: performance.now(), speed }
  }, [cursorIndex, frames, playing, speed])

  useEffect(() => {
    if (!playing) return
    const start = frames[cursor.current]
    if (!start) {
      setPlaying(false)
      return
    }

    clock.current = { fromMs: start.t_ms, at: performance.now(), speed }
    let disposed = false

    // requestAnimationFrame is only a tick source. The recorded t_ms is the
    // timeline, so dropped or slow frames jump over samples instead of
    // stretching them, and speed changes rescale wall time, never t_ms.
    const tick = (now: number) => {
      if (disposed) return
      const running = clock.current
      if (!running) return

      const target = running.fromMs + (now - running.at) * running.speed
      let next = cursor.current
      while (next < last && (frames[next + 1]?.t_ms ?? Infinity) <= target) next++

      if (next !== cursor.current) {
        cursor.current = next
        reported.current = next
        seek.current(next)
      }

      if (next >= last) {
        setPlaying(false)
        return
      }
      frameHandle.current = requestAnimationFrame(tick)
    }

    frameHandle.current = requestAnimationFrame(tick)

    return () => {
      disposed = true
      if (frameHandle.current !== null) cancelAnimationFrame(frameHandle.current)
      frameHandle.current = null
      clock.current = null
    }
  }, [frames, key, last, playing, speed])

  // A desktop webview may keep the document visible while the window is in
  // the background, so treat both visibility loss and window blur as pause.
  useEffect(() => {
    const pause = () => setPlaying(false)
    const onVisibility = () => {
      if (document.hidden) pause()
    }
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('blur', pause)
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('blur', pause)
    }
  }, [])

  if (!frame) {
    return (
      <div className="physical-chain__playback" role="status">
        <div className="physical-chain__empty">这次尝试没有可回放的采样。</div>
      </div>
    )
  }

  const end = frames[last]?.t_ms ?? frame.t_ms
  const start = frame.t_ms
  const currentSegment = segments.find(
    (segment) => cursorIndex >= segment.first && cursorIndex <= segment.last,
  )
  const currentPhase = segmentName(currentSegment?.phase ?? frame.phase)

  function stop() {
    setPlaying(false)
  }

  function seekTo(next: number) {
    stop()
    if (!Number.isFinite(next)) return
    const target = Math.max(0, Math.min(last, Math.trunc(next)))
    if (target !== cursorIndex) onSeek(target)
  }

  function togglePlay() {
    if (playing) {
      stop()
      return
    }
    if (cursorIndex >= last) {
      // Replay is explicit: from the last sample, play starts at the first one.
      cursor.current = 0
      reported.current = 0
      onSeek(0)
    } else {
      cursor.current = cursorIndex
    }
    setPlaying(true)
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const target = event.target
    // The range and the speed select own their arrow keys.
    if (target instanceof HTMLElement && ['INPUT', 'SELECT', 'TEXTAREA'].includes(target.tagName)) {
      return
    }

    if (event.key === 'ArrowLeft') {
      event.preventDefault()
      seekTo(cursorIndex - 1)
    } else if (event.key === 'ArrowRight') {
      event.preventDefault()
      seekTo(cursorIndex + 1)
    } else if (event.key === 'Home') {
      event.preventDefault()
      seekTo(0)
    } else if (event.key === 'End') {
      event.preventDefault()
      seekTo(last)
    }
  }

  const playLabel = playing
    ? '暂停回放'
    : last < 1
      ? '单帧无需播放'
      : cursorIndex >= last
        ? '从头重播'
        : '播放轨迹'

  return (
    <div className="physical-chain__playback" role="group" aria-label="回放与事件跳转" onKeyDown={onKeyDown}>
      <div className="physical-chain__toolbar" role="group" aria-label="回放控制">
        <button
          type="button"
          className="physical-icon"
          aria-label="上一帧"
          disabled={cursorIndex <= 0}
          onClick={() => seekTo(cursorIndex - 1)}
        >
          <StepBack size={14} aria-hidden />
        </button>
        <button
          type="button"
          className="physical-icon"
          aria-label={playLabel}
          disabled={last < 1}
          onClick={togglePlay}
        >
          {playing ? (
            <Pause size={15} fill="currentColor" aria-hidden />
          ) : cursorIndex >= last ? (
            <RotateCcw size={16} aria-hidden />
          ) : (
            <Play size={15} fill="currentColor" aria-hidden />
          )}
        </button>
        <button
          type="button"
          className="physical-icon"
          aria-label="下一帧"
          disabled={cursorIndex >= last}
          onClick={() => seekTo(cursorIndex + 1)}
        >
          <StepForward size={14} aria-hidden />
        </button>

        <span className="physical-chain__metric">{currentPhase}</span>
        <span className="physical-chain__metric">
          {`${seconds(start)} / ${seconds(end)} s`}
        </span>

        <span className="physical-chain__hint">速度</span>
        <select
          aria-label="回放速度"
          value={speed}
          onChange={(event) => setSpeed(Number(event.currentTarget.value))}
        >
          {SPEEDS.map((rate) => (
            <option key={rate} value={rate}>
              {rate}×
            </option>
          ))}
        </select>

        <input
          className="physical-chain__scrub"
          aria-label="回放进度"
          type="range"
          min={0}
          max={Math.max(0, last)}
          step={1}
          value={cursorIndex}
          disabled={last < 1}
          aria-valuetext={`${seconds(start)} 秒，${currentPhase}`}
          onPointerDown={stop}
          onChange={(event) => seekTo(Number(event.currentTarget.value))}
        />
      </div>

      <div className="physical-chain__hint">方向键逐帧，Home/End 到首末；切到后台自动暂停。</div>

      <div className="physical-chain__toolbar" role="group" aria-label="事件跳转">
        <span className="physical-chain__hint">事件</span>
        {events.length ? (
          events.map((anchor) => (
            <button
              key={anchor.label}
              type="button"
              aria-label={`定位到${EVENT_NAMES[anchor.label]}，${seconds(anchor.ms)} 秒`}
              onClick={() => seekTo(anchor.index)}
            >
              <span>{EVENT_NAMES[anchor.label]}</span>
              <span className="physical-chain__metric">{`${seconds(anchor.ms)} s`}</span>
            </button>
          ))
        ) : (
          <span className="physical-chain__hint">本次尝试没有可定位的事件。</span>
        )}
      </div>

      <div className="physical-chain__toolbar" role="group" aria-label="阶段跳转">
        <span className="physical-chain__hint">阶段</span>
        {segments.map((segment) => {
          const name = segmentName(segment.phase)
          const time = frames[segment.first]?.t_ms ?? 0
          const current = cursorIndex >= segment.first && cursorIndex <= segment.last
          return (
            <button
              key={segment.first}
              type="button"
              aria-label={`定位到${name}，${seconds(time)} 秒`}
              aria-current={current ? 'step' : undefined}
              onClick={() => seekTo(segment.first)}
            >
              <span>{name}</span>
              <span className="physical-chain__metric">{`${seconds(time)} s`}</span>
            </button>
          )
        })}
      </div>
    </div>
  )
}
