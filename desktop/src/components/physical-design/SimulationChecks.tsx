import { ChevronRight } from 'lucide-react'
import type { Experiment, Resilience, Robustness, SolidAudit } from './types'
import { RevisionReport } from './RevisionReport'
import { outcome } from './report-format'
import { experimentAfterFailure } from './simulation-review'

interface Props {
  input: Experiment
  redesign: (input: Experiment, description: string) => void
  solid?: SolidAudit
  robust?: Robustness
  resilience?: Resilience
  onOptimize?: () => void
  onVerify?: () => void
  onSeek?: (ms: number) => void
  disabled: boolean
}

const labels = { mass_g: '负载', friction_scale: '摩擦倍率', reverse_x: 'X 轴' }

function reading(value: boolean | number) {
  if (typeof value === 'boolean') return value ? '反装' : '正装'
  return Number(value.toPrecision(6))
}

export function SimulationChecks({ solid, robust, resilience, onVerify, onOptimize, onSeek, disabled, input, redesign }: Props) {
  const hit = solid?.status === 'interference' ? solid.at_ms : null
  return (
    <div className="physical-checks">
      <div className="physical-checks__line">
        <strong>实体干涉</strong>
        <span>{solid?.engine}</span>
        {!solid ? '暂无记录' : solid.status === 'unavailable' ? '未启用' :
          solid.status === 'clear' ? solid.samples + ' 帧未见干涉' :
          <em data-verdict="fail">最大 {Number(solid.peak_mm3.toPrecision(4))} mm³</em>}
      </div>
      {hit !== null && <button type="button" disabled={!onSeek} onClick={() => onSeek?.(hit)}>
        {solid?.pair} · {(hit / 1000).toFixed(2)} s <ChevronRight size={14} />
      </button>}
      {resilience && <RevisionReport report={resilience} />}
      {robust ? <>
        <div className="physical-checks__line">
          <strong>固定构型复测</strong><span>每次只改一项</span>{robust.passed} / {robust.trials.length} 通过
        </div>
        {robust.trials.map(t => {
          const next = experimentAfterFailure(input, t)
          const label = labels[t.kind]
          const value = t.after === null ? '已到边界' : reading(t.after) + (t.kind === 'mass_g' ? ' g' : '')
          return <div key={t.kind} className="physical-checks__line">
            {label}<span>{reading(t.before)} → {value}</span>
            <em data-verdict={t.verdict}>{outcome(t)}</em>
            {next && <button className="physical-checks__retry" type="button" disabled={disabled}
              aria-label={label + '变化后重新选型'} title={'保持库存，按' + label + ' ' + value + ' 重新选型并仿真'}
              onClick={() => redesign(next, label + ' ' + value)}>重选<ChevronRight size={12} /></button>}
          </div>
        })}
      </> : onVerify ? <>
        <p>重新运行并固定通过的构型，分别改变负载、摩擦和驱动方向。</p>
      </> : <p>选中通过的构型后可以复测。</p>}
      {onVerify && (!robust || !resilience && robust.verdict === 'fail') &&
        <div className="physical-checks__actions">
          {!robust && <button type="button" disabled={disabled} onClick={onVerify}>复测三种工况<ChevronRight size={14} /></button>}
          {onOptimize && <button type="button" disabled={disabled} onClick={onOptimize}
            title="沿用任务与库存，复测失败后自动更换零件并重新验证">自动选型并复测<ChevronRight size={14} /></button>}
        </div>}
    </div>
  )
}
