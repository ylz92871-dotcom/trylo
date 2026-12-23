import { useMemo } from 'react'
import type { Frame } from './types'

const names = new Map([
  ['approach', '移向工件'], ['descend', '下降'], ['close', '合拢'], ['lift', '抬升'],
  ['transfer', '横移'], ['lower', '放下'], ['release', '松开'], ['retract', '撤回'], ['observe', '观察'],
])

export function phaseName(phase: string) {
  return names.get(phase) ?? '运动'
}

export function motionStops(frames: readonly Frame[]) {
  const stops: { first: number; last: number; phase: string }[] = []
  frames.forEach(({ phase }, i) => {
    const previous = stops.at(-1)
    if (previous?.phase === phase) previous.last = i
    else stops.push({ first: i, last: i, phase })
  })
  return stops
}

interface Props {
  frames: Frame[]
  index: number
  seek: (i: number) => void
}

// Each row maps to an observed interval, never to the requested controller
// duration. In particular, the first sample may occur after the phase change.
export function MotionIndex({ frames, index, seek }: Props) {
  const stops = useMemo(() => motionStops(frames), [frames])
  const duration = frames.at(-1)?.t_ms
  if (!duration) return null
  return (
    <div className="physical-motion" role="group" aria-label="按动作定位">
      <div className="physical-motion__head"><strong>动作定位</strong><span>首帧时间</span></div>
      {stops.map(({ first, last, phase }) => {
        const start = frames[first]!.t_ms
        const end = frames[last + 1]?.t_ms ?? duration
        const label = phaseName(phase)
        const time = (start / 1000).toFixed(2)
        return (
          <button key={first} type="button" aria-label={'定位到' + label + '，' + time + ' 秒'}
            aria-current={index >= first && index <= last ? 'step' : undefined} onClick={() => seek(first)}>
            <span>{label}</span>
            <span className="physical-motion__axis" aria-hidden>
              <span style={{ left: (100 * start / duration) + '%', width: (100 * (end - start) / duration) + '%' }} />
            </span>
            <span>{time} s</span>
          </button>
        )
      })}
    </div>
  )
}
