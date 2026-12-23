import { useMemo } from 'react'
import { BodyScene } from '../BodyScene'
import type { Task } from '../types'
import { chainBounds, chainCamera } from './camera'
import { chainParts } from './parts'
import type { ChainAssembly, ChainAttempt, ChainTrace } from './types'

interface ChainSceneProps {
  task: Task
  attempt: ChainAttempt
  trace: ChainTrace
  index: number
}

function dimensions({ links_mm, stroke_mm }: ChainAssembly) {
  const lengths = links_mm.map(mm => Number(mm.toFixed(2)))
  const bars = lengths.length ? lengths.join(' + ') + ' mm 转臂' : ''
  const slide = stroke_mm ? (bars ? '伸缩 ' : '直轨 ') + stroke_mm + ' mm' : ''
  return [bars, slide].filter(Boolean).join(' · ')
}

// Only the measured frame of the matching attempt may be drawn. The part and
// camera builders reject a stale attempt, an unread axis or an out-of-range
// cursor; that is a visible empty state, never a neighbouring pose.
function measured(task: Task, attempt: ChainAttempt, trace: ChainTrace, index: number) {
  try {
    return {
      bounds: chainBounds(task, attempt, trace),
      parts: chainParts(task, attempt, trace, index),
    }
  } catch (error) {
    if (error instanceof RangeError) return null
    throw error
  }
}

function absence(attempt: ChainAttempt, trace: ChainTrace, index: number) {
  if (attempt.id !== trace.id) return '轨迹与当前尝试不匹配'
  if (!Number.isInteger(index) || !trace.frames[index]) return '当前尝试没有这一帧的测量记录'
  return '这一帧的关节读数与机构不匹配'
}

// The caller owns both the selection and the clock. The scene keeps only the
// derived parts and projection; it never stores a cursor of its own, so a
// remount cannot resume on a sample the parent has already left.
export function ChainScene({ task, attempt, trace, index }: ChainSceneProps) {
  const frame = trace.frames[index]
  const model = useMemo(
    () => (frame ? measured(task, attempt, trace, index) : null),
    [frame, task, attempt, trace, index],
  )
  const caption = dimensions(attempt.assembly)

  if (!model || !frame) {
    return (
      <div className="physical-chain__scene physical-chain__empty" role="status">
        {absence(attempt, trace, index)}
      </div>
    )
  }

  return (
    <div className="physical-playback__scene physical-chain__scene">
      <BodyScene
        task={task}
        body={null}
        frame={frame}
        frames={trace.frames}
        index={index}
        geometry={{
          parts: model.parts,
          project: (size, orbit) => chainCamera(model.bounds, size, orbit),
        }}
      />
      {caption && <div className="physical-playback__label">{caption}</div>}
    </div>
  )
}
