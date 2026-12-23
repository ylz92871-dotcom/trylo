import { useId } from 'react'
import type { SceneInput } from './scene-geometry'
import type { Projection } from './scene-projection'

interface FloorProps {
  camera: Projection
  input: SceneInput
  showBlock: boolean
}

export function Floor({ camera, input, showBlock }: FloorProps) {
  const grid = useId().replaceAll(':', '')
  const step = 10 ** Math.ceil(Math.log10(8 / camera.scale))
  const { task, frame } = input
  const [x, y] = task.target_mm
  const side = task.tray_inner_mm
  const [bx, by, bz] = (showBlock ? frame?.block_mm : null) ?? [...task.start_mm, task.size_mm / 2]
  const elevation = Math.max(0, bz - task.size_mm / 2)
  return (
    <svg aria-hidden="true" className="physical-scene__layer">
      <defs>
        <pattern
          id={grid}
          patternUnits="userSpaceOnUse"
          width={step}
          height={step}
          patternTransform={camera.floor}
        >
          <path
            d={'M ' + step + ' 0 H0 V' + step}
            stroke="currentColor"
            strokeWidth={1.3 / camera.scale}
            fill="none"
          />
        </pattern>
        <radialGradient id={grid + 'shadow'}>
          <stop stopColor="black" stopOpacity={0.26} />
          <stop offset="1" stopColor="black" stopOpacity={0} />
        </radialGradient>
      </defs>
      <rect
        width="100%"
        height="100%"
        fill={'url(#' + grid + ')'}
        className="physical-scene__grid"
      />
      <g transform={camera.floor}>
        <rect
          x={x - side / 2}
          y={y - side / 2}
          width={side}
          height={side}
          fill="var(--scene-green)"
          opacity={0.1}
        />
        <circle
          cx={bx}
          cy={by}
          r={task.size_mm * 0.95 + elevation * 0.25}
          fill={'url(#' + grid + 'shadow)'}
          opacity={1 / (1 + elevation / 38)}
        />
      </g>
    </svg>
  )
}
