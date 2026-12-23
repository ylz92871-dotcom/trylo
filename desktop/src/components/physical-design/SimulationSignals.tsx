import { useId, useMemo, useState, type KeyboardEvent, type PointerEvent } from 'react'
import { Clock3, LocateFixed } from 'lucide-react'
import { phaseName } from './MotionIndex'
import { alignSignals, type SignalComparison } from './signals-comparison'
import { fraction, nearestFrame, signalTraces } from './signals-data'
import type { Frame } from './types'

interface Props {
  frames: readonly Frame[]
  compareFrames?: readonly Frame[]
  compareLabel?: string
  index: number
  onSeek: (index: number) => void
}

const guidance = '点击或拖动定位，方向键逐帧移动，Home 和 End 跳至首尾。'

function seconds(ms: number) {
  return (ms / 1000).toFixed(3).replace(/0$/, '')
}

interface PeakProps {
  trace: ReturnType<typeof signalTraces>[number]
  frames: readonly Frame[]
  previous?: boolean
  onSeek: Props['onSeek']
}

function PeakButton({ trace, frames, previous, onSeek }: PeakProps) {
  const other = previous ? trace.previous : undefined
  const target = other?.target ?? trace.peakIndex
  const peak = other?.sample ?? frames[target]!
  const time = seconds(peak.t_ms)
  const count = other?.peakCount ?? trace.peakCount
  const total = other?.total ?? frames.length
  const note = target < 0 ? '，本次无同刻记录，无法定位'
    : count === total ? '，全程相同，取首个可定位帧'
    : count > 1 ? `，${count} 帧并列，取首次可定位帧` : ''
  const label = `定位${other ? '前次' : ''}${trace.label}峰值 ${trace.reading(peak)}，${time} 秒${note}`

  return (
    <button
      type="button"
      className="physical-signals__peak"
      aria-label={label}
      title={label}
      disabled={frames.length === 1 || target < 0}
      onClick={() => onSeek(target)}
    >
      {trace.previous ? <span>{other ? '前次' : '本次'}</span> : <LocateFixed size={13} aria-hidden />}
      <span>{time} s</span>
    </button>
  )
}

export function SimulationSignals({ frames, index, onSeek, compareFrames, compareLabel }: Props) {
  const description = useId()
  const available = useMemo(() => alignSignals(frames, compareFrames), [frames, compareFrames])
  const [selected, setSelected] = useState<SignalComparison>()
  const comparison = available === selected ? available : undefined
  const traces = useMemo(() => signalTraces(frames, comparison), [frames, comparison])
  const first = frames[0]
  const last = frames.at(-1)
  const frame = frames[index]
  if (!first || !last || !frame) {
    return <div className="physical-signals__empty">暂无可用的仿真信号</div>
  }

  const span = last.t_ms - first.t_ms
  const left = `${fraction(frames, index) * 100}%`
  const time = seconds(frame.t_ms)
  const other = comparison?.samples[index]
  const label = compareLabel?.trim()
  const phasesDiffer = other && other.phase !== frame.phase
  const currentLabel = phasesDiffer ? `本次${phaseName(frame.phase)}` : '本次'
  const priorLabel = phasesDiffer ? `前次${phaseName(other.phase)}` : label || '前次'
  const partial = comparison && (comparison.matched < frames.length || comparison.matched < comparison.source.length)
  const readings = traces.map(trace => {
    const current = `${trace.label} ${trace.reading(frame)}`
    return other ? `${current}，前次 ${trace.reading(other)}，差值 ${trace.delta(frame, other)}` : current
  })
  if (comparison && !other) readings.push('前次无同刻记录')
  if (phasesDiffer) readings.unshift(`${currentLabel}，${priorLabel}`)
  const ticks = span > 0 ? [0, 0.25, 0.5, 0.75, 1] : [0]

  function locate(event: PointerEvent<HTMLDivElement>) {
    const box = event.currentTarget.getBoundingClientRect()
    if (box.width > 0 && span > 0) onSeek(nearestFrame(frames, (event.clientX - box.left) / box.width))
  }

  function move(event: KeyboardEvent<HTMLDivElement>) {
    if (event.altKey || event.ctrlKey || event.metaKey || span <= 0) return
    let next: number
    switch (event.key) {
      case 'Home': next = 0; break
      case 'End': next = frames.length - 1; break
      case 'ArrowLeft':
      case 'ArrowDown': next = index - 1; break
      case 'ArrowRight':
      case 'ArrowUp': next = index + 1; break
      default: return
    }
    event.preventDefault()
    event.stopPropagation()
    onSeek(Math.max(0, Math.min(frames.length - 1, next)))
  }

  return (
    <div className="physical-signals" data-comparing={Boolean(comparison)}>
      {available && (
        <div className="physical-signals__toolbar">
          <button type="button" role="switch" aria-checked={Boolean(comparison)}
            className="physical-signals__toggle" onClick={() => setSelected(comparison ? undefined : available)}>
            <span aria-hidden />对比前一次
          </button>
          {comparison && <span className="physical-signals__current-key">{currentLabel}</span>}
          {(comparison || label) && (
            <span className="physical-signals__prior-key" title={label}>
              {priorLabel}{phasesDiffer && label && <span> · {label}</span>}
            </span>
          )}
        </div>
      )}
      {comparison && (
        <div className="physical-signals__caption">
          <span>{other ? '差值为本次减前次' : '无同刻记录'}</span>
          {partial && (
            <span>前次 {seconds(comparison.source[0]!.t_ms)}–{seconds(comparison.source.at(-1)!.t_ms)} s · 同刻 {comparison.matched} 帧</span>
          )}
        </div>
      )}
      <div className="physical-signals__row" aria-hidden>
        <span className="physical-signals__time"><Clock3 size={13} />{time} s</span>
        <div className="physical-signals__ticks">
          {ticks.map(tick => (
            <span key={tick} style={{ left: `${tick * 100}%` }}>
              {seconds(first.t_ms + span * tick)}
            </span>
          ))}
        </div>
        <span className="physical-signals__unit">s</span>
        <span className="physical-signals__peak-heading">定位峰值</span>
      </div>
      <div className="physical-signals__plots">
        <div
          role="slider"
          className="physical-signals__seek"
          aria-label="仿真信号时间"
          aria-valuemin={first.t_ms}
          aria-valuemax={last.t_ms}
          aria-valuenow={frame.t_ms}
          aria-valuetext={[`${time} 秒`, ...readings].join('，')}
          aria-describedby={span > 0 ? description : undefined}
          aria-disabled={span <= 0}
          tabIndex={span > 0 ? 0 : -1}
          onKeyDown={move}
          onPointerDown={event => {
            if (event.button !== 0 || event.isPrimary === false || span <= 0) return
            event.currentTarget.focus({ preventScroll: true })
            event.currentTarget.setPointerCapture?.(event.pointerId)
            locate(event)
          }}
          onPointerMove={event => {
            if (event.currentTarget.hasPointerCapture?.(event.pointerId)) locate(event)
          }}
        >
          <span className="physical-signals__cursor" style={{ left }} />
        </div>
        {traces.map(trace => (
          <div key={trace.label} className="physical-signals__row">
            <div className="physical-signals__reading" aria-hidden>
              <span>{trace.label}</span>
              <strong>{trace.reading(frame)}</strong>
              {comparison && (
                <span className="physical-signals__change" title={other && `前次 ${trace.reading(other)}`}>
                  {other ? trace.delta(frame, other) : '—'}
                </span>
              )}
            </div>
            <div className="physical-signals__plot" aria-hidden>
              <svg width="100%" height="100%" viewBox="0 0 1000 100" preserveAspectRatio="none">
                <path className="physical-signals__grid" d="M0 50H1000 M0 100H1000 M250 0V100 M500 0V100 M750 0V100" />
                {trace.area && <path className="physical-signals__fill" d={trace.area} />}
                <path className="physical-signals__line" d={trace.path} />
                {trace.points && <path className="physical-signals__points" d={trace.points} />}
                {trace.previous && <path className="physical-signals__prior" d={trace.previous.path} />}
                {trace.previous?.points && <path className="physical-signals__prior-points" d={trace.previous.points} />}
              </svg>
              <span className="physical-signals__dot" style={{ left, top: `${trace.y(frame)}%` }} />
              {other && <span className="physical-signals__prior-dot" style={{ left, top: `${trace.y(other)}%` }} />}
            </div>
            <div className="physical-signals__scale" aria-hidden><span>{trace.max}</span><span>{trace.min}</span></div>
            <div className="physical-signals__peaks">
              <PeakButton trace={trace} frames={frames} onSeek={onSeek} />
              {comparison && <PeakButton trace={trace} frames={frames} onSeek={onSeek} previous />}
            </div>
          </div>
        ))}
      </div>
      <span id={description} hidden>{guidance}</span>
    </div>
  )
}
