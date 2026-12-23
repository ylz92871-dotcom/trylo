import type { ProjectedTrace } from './scene-trace'

type Props = { trace: ProjectedTrace }

function seconds(ms: number) {
  return (ms / 1000).toFixed(2) + ' s'
}

function distance(trace: ProjectedTrace) {
  return '中心距 ' + trace.distance.toFixed(1) + ' mm'
}

function clearance(trace: ProjectedTrace) {
  return trace.separation ? '分离 ' + seconds(trace.separation.time) : ''
}

// A screen-space annotation over either renderer. The centres lie inside
// solids by definition, so the marks never write depth or cast shadows.
export function TraceLayer({ trace }: Props) {
  const { tool, block, separation } = trace
  return (
    <svg
      className="physical-scene__layer physical-scene__trace"
      role="img"
      aria-label={`工具中心虚线与工件中心实线，至 ${seconds(trace.time)}，${distance(trace)} ${clearance(trace)}`}
      fill="none"
      strokeLinejoin="round"
    >
      <path d={block.d} stroke="var(--ink-deep)" strokeWidth={3.5} opacity={0.8} />
      <path d={block.d} stroke="var(--link)" strokeWidth={1.8} />
      <g strokeDasharray="5 3">
        <path d={tool.d} stroke="var(--ink-deep)" strokeWidth={3.5} opacity={0.8} />
        <path d={tool.d} stroke="var(--warning)" strokeWidth={1.8} />
      </g>
      {separation && (
        <g transform={`translate(${separation.x} ${separation.y})`}>
          <path d="M0 -8 L8 0 0 8 -8 0 Z" stroke="var(--ink-deep)" strokeWidth={3.5} />
          <path d="M0 -8 L8 0 0 8 -8 0 Z" stroke="var(--warning)" strokeWidth={1.6} />
        </g>
      )}
      <circle cx={tool.x} cy={tool.y} r={5.5} stroke="var(--ink-deep)" strokeWidth={3.5} />
      <circle
        data-trace="tcp"
        cx={tool.x}
        cy={tool.y}
        r={5.5}
        stroke="var(--warning)"
        strokeWidth={2}
      />
      <circle
        data-trace="block"
        cx={block.x}
        cy={block.y}
        r={3}
        fill="var(--link)"
        stroke="var(--ink-deep)"
        strokeWidth={1.2}
      />
    </svg>
  )
}

export function TraceLegend({ trace }: Props) {
  const event = clearance(trace)
  const meaning = '抬升或横移中，指垫下缘首次高于工件顶部的采样时刻'
  return (
    <div
      className="physical-scene__legend"
      title={
        event ? `${event} · ${meaning} · 当前${distance(trace)}` : '工具中心与工件中心的三维距离'
      }
    >
      <span>
        <i />
        夹爪
        <i />
        工件
      </span>
      <span>{event || distance(trace)}</span>
    </div>
  )
}
