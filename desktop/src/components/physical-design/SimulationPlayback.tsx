import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from 'react'
import { Pause, Play, RotateCcw, StepBack, StepForward } from 'lucide-react'
import type { Attempt, Frame, Task } from './types'
import { phaseName } from './MotionIndex'

const Scene = lazy(() => import('./BodyScene').then(module => ({ default: module.BodyScene })))

interface Props {
  task: Task
  attempt?: Attempt
  frames?: Frame[]
  running: boolean
  inspector: (index: number, seek: (index: number) => void) => ReactNode
}

function time(t: number) {
  return (t / 1000).toFixed(2)
}

export function SimulationPlayback({ task, attempt, frames, running, inspector }: Props) {
  const [playing, setPlaying] = useState(() => Boolean(frames?.length) &&
    !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
  const [index, setIndex] = useState(0)
  const cursor = useRef(0)
  const [speed, setSpeed] = useState(1)
  const last = (frames?.length ?? 0) - 1
  const frame = frames?.[index]
  const end = frames?.[last]?.t_ms ?? 0

  function seek(next: number) {
    cursor.current = next
    setIndex(next)
  }

  function scrub(next: number) {
    setPlaying(false)
    seek(Math.max(0, Math.min(last, next)))
  }

  useEffect(() => { if (running) setPlaying(false) }, [running])

  useEffect(() => {
    if (!playing || !frames || !end) return
    if (cursor.current === last) seek(0)
    const start = performance.now() - frames[cursor.current]!.t_ms / speed
    // Advance over the recorded timestamps. Never interpolate between trials.
    const update = (now: number) => {
      const elapsed = (now - start) * speed
      let next = cursor.current
      while (next < last && frames[next + 1]!.t_ms <= elapsed) next++
      if (next !== cursor.current) seek(next)
      if (next === last) setPlaying(false)
      else tick = requestAnimationFrame(update)
    }
    let tick = requestAnimationFrame(update)
    return () => cancelAnimationFrame(tick)
  }, [playing, frames, last, end, speed])

  return (
    <section className="physical-playback" aria-label="仿真场景">
      <div className="physical-playback__scene">
        <Suspense fallback={<span className="physical-playback__loading">正在准备视图…</span>}>
          <Scene task={task} body={attempt?.body ?? null} frame={frame ?? null} frames={frames} index={index} />
        </Suspense>
        <div className="physical-playback__label">
          {attempt ? <>{!frame && '初始装配 · '}{attempt.body.axes.toUpperCase()} 滑台 · {attempt.body.span_mm} mm · 每指 {attempt.body.grip_force_n} N</>
            : '任务布局'}
        </div>
      </div>
      {frame && (
        <div className="physical-playback__bar">
          <button type="button" aria-label="上一帧" className="physical-icon physical-playback__step"
            disabled={!index} onClick={() => scrub(index - 1)}><StepBack size={14} /></button>
          <button type="button" className="physical-icon" aria-label={playing ? '暂停回放' : index === last ? '重新播放' : '播放轨迹'}
            onClick={() => setPlaying(value => !value)}>
            {playing ? <Pause size={15} fill="currentColor" /> : index === last ? <RotateCcw size={16} /> : <Play size={15} fill="currentColor" />}
          </button>
          <button type="button" aria-label="下一帧" className="physical-icon physical-playback__step"
            disabled={index === last} onClick={() => scrub(index + 1)}><StepForward size={14} /></button>
          <span className="physical-playback__phase">{phaseName(frame.phase)}</span>
          <input aria-label="回放进度" type="range" min={0} max={last} step={1} value={index}
            aria-valuetext={`${time(frame.t_ms)} 秒`} onChange={event => scrub(event.currentTarget.valueAsNumber)} />
          <span className="physical-playback__time">{time(frame.t_ms)} / {time(end)} s</span>
          <select aria-label="回放速度" value={speed} onChange={event => setSpeed(Number(event.target.value))}>
            {[0.25, 0.5, 1, 2].map(rate => <option key={rate} value={rate}>{rate}×</option>)}
          </select>
        </div>
      )}
      {inspector(index, scrub)}
    </section>
  )
}
