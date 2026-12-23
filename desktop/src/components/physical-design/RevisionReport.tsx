import { ChevronRight } from 'lucide-react'
import type { Resilience } from './types'
import { designLabel, outcome } from './report-format'

const title = {
  recovered: '新构型通过全部复测',
  already_robust: '原构型通过全部复测',
  unresolved: '未找到通过全部复测的构型',
  unknown: '复测证据不足，保留原构型',
}

const limitations = new Map([
  ['no_grip_upgrade', '库存中没有夹持力或摩擦系数更高的组合。'],
  ['empty_stock', '可用零件不足。'],
  ['no_alternative_body', '现有库存没有其他可行构型。'],
  ['alternatives_exhausted', '已试完候选，仍有工况未通过。'],
  ['resilience_unavailable', '本地选型模块不可用。'],
  ['at_domain_limit', '参数已达仿真边界，无法完成全部复测。'],
  ['missing_observation', '缺少观测，无法判定是否通过。'],
  ['candidate_verification_mismatch', '重新装配后的结果与候选记录不一致。'],
])

const conditions = { mass_g: '加重', friction_scale: '减摩', reverse_x: '反转 X 轴' }

export function RevisionReport({ report }: { report: Resilience }) {
  const { status, baseline, selected, candidates } = report
  const reason = limitations.get(report.reason)
  const changed = status === 'recovered' && selected
  return (
    <div className="physical-revision" role="group" aria-label="多工况选型">
      <div className="physical-revision__summary">
        <strong>{title[status]}</strong>
        {changed && <span>{baseline.passed}/{baseline.trials.length} → {baseline.trials.length}/{baseline.trials.length}</span>}
      </div>
      {changed && <div>{designLabel({ body: selected }, baseline.body)}</div>}
      {reason && <div>{reason}</div>}
      {!!candidates.length && (
        <details>
          <summary><ChevronRight size={13} aria-hidden />选型过程 · {candidates.length} 个候选</summary>
          <div className="physical-revision__step">
            <strong>原构型 · {designLabel(baseline)}</strong>
            {baseline.trials.filter(t => t.verdict !== 'pass').map(t =>
              <span key={t.kind}>{conditions[t.kind]}后{outcome(t)}</span>)}
          </div>
          {candidates.map(({ body, nominal, robustness }, index) =>
            <div key={index} className="physical-revision__step">
              <strong>候选 {index + 1} · {designLabel({ body }, baseline.body)}</strong>
              {robustness
                ? <span>原任务通过 · 复测 {robustness.passed}/{robustness.trials.length} 通过</span>
                : <span>原任务{outcome(nominal)}，未复测</span>}
              {robustness?.trials.filter(t => t.verdict !== 'pass').map(t =>
                <span key={t.kind}>{conditions[t.kind]}后{outcome(t)}</span>)}
            </div>)}
        </details>
      )}
    </div>
  )
}
