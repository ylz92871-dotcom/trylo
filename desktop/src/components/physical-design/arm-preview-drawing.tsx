import { useId, useMemo } from 'react'
import type { ArmPreviewData } from './arm-preview-data'
import { type Pair, forward, formatMeasure, jointRanges } from './arm-preview-geometry'

const width = 400
const height = 292
const origin: Pair = [0, 0]

function boundary(arm: ArmPreviewData) {
  // The elbow branch is monotone in radius. Its four joint stops trace
  // the actual boundary, unlike a pair of unconstrained reach circles.
  const [[lo, hi], [closed, open]] = jointRanges
  const corners: Pair[] = [[lo, closed], [hi, closed], [hi, open], [lo, open], [lo, closed]]
  return corners.slice(1).flatMap(([s, e], i) => {
    const [a, b] = corners[i]!
    const steps = Math.ceil(Math.hypot(s - a, e - b) / 2)
    return Array.from({ length: steps }, (_, n) =>
      forward(arm, [a + (s - a) * n / steps, b + (e - b) * n / steps]).tip)
  })
}

function buildView(data: ArmPreviewData, envelope: boolean, manual: Pair | null) {
  let minX = 0, minZ = 0, maxX = 0, maxZ = 0
  function include([x, z]: Pair) {
    minX = Math.min(minX, x)
    maxX = Math.max(maxX, x)
    minZ = Math.min(minZ, z)
    maxZ = Math.max(maxZ, z)
  }
  const limits = envelope ? boundary(data) : []
  limits.forEach(include)
  const trace: Pair[] = []
  if (manual) {
    const geometry = forward(data, manual)
    include(geometry.elbow)
    include(geometry.tip)
  }
  const frames = manual ? [] : data.frames
  for (const [index, frame] of frames.entries()) {
    include(frame.target)
    if (!frame.pose) continue
    const previous = data.frames[index - 1]?.pose
    const end = frame.pose
    const start = previous && data.motion ? previous : end
    // Quintic timing changes speed, not the joint-space line's locus.
    const delta = Math.abs(end[0] - start[0]) + Math.abs(end[1] - start[1])
    const steps = Math.max(1, Math.ceil(delta / 4))
    for (let j = 1; j <= steps; j++) {
      const { elbow, tip } = forward(data, [
        start[0] + (end[0] - start[0]) * j / steps,
        start[1] + (end[1] - start[1]) * j / steps,
      ])
      include(elbow)
      include(tip)
      if (data.motion) trace.push(tip)
    }
  }
  const span = data.upperMm + data.forearmMm
  const scale = Math.min((width - 94) / Math.max(maxX - minX, span / 3),
    (height - 98) / Math.max(maxZ - minZ, span / 4))
  const screen = ([x, z]: Pair): Pair => [
    width / 2 + (x - (minX + maxX) / 2) * scale,
    height / 2 - (z - (minZ + maxZ) / 2) * scale,
  ]
  const raw = 60 / scale
  const base = 10 ** Math.floor(Math.log10(raw))
  const unit = base * (raw >= 5 * base ? 5 : raw >= 2 * base ? 2 : 1)
  const points = (list: Pair[]) => list.map(point => screen(point).join(',')).join(' ')
  return { screen, unit, spacing: unit * scale, limit: points(limits), path: points(trace) }
}

type LinkProps = { from: Pair; to: Pair; length: number; color: string; dimension: boolean }

function Link({ from, to, length, color, dimension }: LinkProps) {
  const dx = to[0] - from[0]
  const dy = to[1] - from[1]
  const size = Math.hypot(dx, dy)
  const angle = Math.atan2(dy, dx) * 180 / Math.PI
  const label = formatMeasure(length, 2)
  const flips = Math.abs(angle) > 90
  const show = size > label.length * 9 + 34
  return (
    <g transform={`translate(${from}) rotate(${angle})`} color={color}>
      <path d={`M0 0H${size}`} stroke="currentColor" strokeWidth={16} strokeLinecap="round" />
      <path d={`M0 -5H${size}`} stroke="white" strokeOpacity=".32" strokeWidth={2} />
      {dimension && show && (
        <g stroke="var(--fg-muted)" fill="none" strokeWidth="1.1">
          <path d={`M0 17V32 M${size} 17V32 M0 26H${size} M-3 29l6 -6 M${size-3} 29l6 -6`} />
        </g>
      )}
      {show && (
        <g transform={`translate(${size / 2} ${dimension ? 26 : 0}) rotate(${flips ? 180 : 0})`}>
          {dimension && <rect x={-label.length * 5 - 3} y="-9" width={label.length * 10 + 6} height="18" fill="var(--arm-paper)" />}
          <text textAnchor="middle" y="4.2" fontWeight="600" fill={dimension ? 'var(--fg)' : 'white'}>{label}</text>
        </g>
      )}
    </g>
  )
}

function Pivot({ at, shoulder }: { at: Pair; shoulder?: boolean }) {
  return (
    <g transform={`translate(${at})`}>
      <circle r={shoulder ? 13 : 10} fill="var(--arm-paper)" stroke="var(--arm-metal)" strokeWidth="2" />
      <circle r={shoulder ? 8 : 6} fill="var(--arm-metal)" />
      <circle r="2.5" fill="var(--arm-paper)" />
    </g>
  )
}

type Props = {
  data: ArmPreviewData
  pose: Pair | null
  index: number
  envelope: boolean
}

export function ArmDrawing({ data, pose, index, envelope }: Props) {
  const grid = useId()
  const manual = data.kind === 'arm_mjcf' && !envelope ? pose : null
  const { screen, spacing, unit, limit, path } = useMemo(
    () => buildView(data, envelope, manual), [data, envelope, manual])
  const targets = useMemo(() => data.kind === 'arm_mjcf' ? null : data.frames.map((frame, i) => {
    const [x, y] = screen(frame.target)
    return frame.issue
      ? <path key={i} d={`M${x-4} ${y-4}l8 8m0 -8l-8 8`} stroke="var(--arm-red)" strokeWidth="2.6" />
      : <circle key={i} cx={x} cy={y} r="4.5" stroke="var(--arm-green)" strokeWidth="2" fill="var(--arm-paper)" />
  }), [data, screen])
  const base = screen(origin)
  const [x, y] = base
  const current = pose && forward(data, pose)
  const elbow = current && screen(current.elbow)
  const tip = screen(current?.tip ?? data.frames[index]!.target)
  return (
    <svg className="physical-arm__drawing" role="img" aria-label="双连杆机械臂 XZ 平面图，单位毫米"
      viewBox={`0 0 ${width} ${height}`}>
      <defs>
        <pattern id={grid} x={x} y={y} width={spacing / 2} height={spacing / 2} patternUnits="userSpaceOnUse">
          <circle cx={spacing / 4} cy={spacing / 4} r=".9" fill="var(--fg-muted)" opacity=".38" />
        </pattern>
      </defs>
      <rect width={width} height={height} fill={`url(#${grid})`} />
      {envelope && <polygon points={limit} fill="var(--arm-green)" fillOpacity=".07" stroke="var(--arm-green)"
        strokeOpacity=".68" strokeDasharray="4 4" />}
      <g stroke="var(--fg-muted)" strokeOpacity=".54" fill="none">
        <path d={`M12 ${y}H376l-6 -3m6 3l-6 3M${x} 274V24l-3 6m3 -6l3 6`} />
      </g>
      <g fill="var(--fg-muted)" fontSize="13">
        <text x="382" y={y+4}>X</text>
        <text x={x-4} y="17">Z</text>
        {!manual && <>
          <path d={`M17 266v8m0 -4h${spacing}m0 -4v8`} stroke="currentColor" />
          <text x={spacing + 24} y="274">{formatMeasure(unit)} mm</text>
        </>}
      </g>
      {path && <polyline points={path} fill="none" stroke="var(--arm-green)" strokeWidth="2" strokeDasharray="4 3" />}
      {elbow && <>
        <Link from={base} to={elbow} length={data.upperMm} color="var(--arm-upper)" dimension={!!manual} />
        <Link from={elbow} to={tip} length={data.forearmMm} color="var(--arm-lower)" dimension={!!manual} />
        <Pivot at={elbow} />
      </>}
      <Pivot at={base} shoulder />
      {targets}
      <g transform={`translate(${tip})`} color={pose ? 'var(--arm-green)' : 'var(--arm-red)'}>
        <circle r="12" fill="currentColor" fillOpacity=".13" stroke="currentColor" strokeWidth="1.6" />
        {pose && <circle r="5" fill="currentColor" stroke="var(--arm-paper)" strokeWidth="2" />}
      </g>
    </svg>
  )
}
