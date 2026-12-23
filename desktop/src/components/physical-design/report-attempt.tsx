import { measure } from './report-format'
import type { Attempt } from './types'

const axisLabels = new Map([['left', '左指'], ['right', '右指']])

function DriveEstimate({ electrical }: { electrical: NonNullable<Attempt['electrical']> }) {
  // Only winding loss is integrated across the full interval, including holds.
  const averageLoss = measure(1000 * electrical.copper_loss_j / electrical.duration_ms, 'W')
  const currents = Object.entries(electrical.axes).flatMap(([axis, values]) => {
    const peak = measure(values.peak_current_a, 'A')
    return peak ? [`${axisLabels.get(axis) ?? axis.toUpperCase()} ${peak}`] : []
  })

  return (
    <div className="physical-report__energy">
      <strong>驱动估算</strong>
      <span>
        绕组热耗 {measure(electrical.copper_loss_j, 'J')}
        {averageLoss && ` · 平均铜损 ${averageLoss}`}
        {' · '}正向机械功 {measure(electrical.positive_work_j, 'J')}
      </span>
      {currents.length > 0 && <span>峰值电流 {currents.join(' · ')}</span>}
      <span>不含重力补偿、驱动电路及能量回收。</span>
    </div>
  )
}

export function AttemptDetails({ item }: { item: Attempt }) {
  const { body, calibration, metrics, electrical } = item
  const reversed = Object.entries(calibration?.axis_sign ?? {})
    .filter(([, sign]) => sign === -1)
    .map(([axis]) => `${axis.toUpperCase()} 轴反向`)
  const values = [
    ['最高离桌高度', measure(metrics.peak_bottom_mm, 'mm')],
    ['接触样本', measure(metrics.contact_samples, '帧')],
    ['单指最小接触力', measure(metrics.min_carry_finger_n, 'N')],
    ['越沿净空', measure(metrics.min_rim_clearance_mm, 'mm')],
    ['稳定停留', measure(metrics.hold_ms, 'ms')],
    ['最小边距', measure(metrics.min_margin_mm, 'mm')],
    ['最终位置', item.final_mm && `${item.final_mm.join(', ')} mm`],
  ]
  return (
    <div className="physical-report__facts">
      <strong className="physical-report__design">
        <span>{body.axes.toUpperCase()} · 行程 {body.span_mm} mm</span>
        <span>开口 {body.opening_mm} mm</span>
        <span>每指限力 {body.grip_force_n} N</span>
        <span>摩擦系数 {body.pad_friction}</span>
      </strong>
      <dl className="physical-report__metrics">
        {values.map(([label, value]) => value && <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
      </dl>
      {calibration && (
        <div>
          标定偏移 {calibration.offset_mm.join(', ')} mm · 不确定度 {calibration.uncertainty_mm} mm
          {reversed.length > 0 && ` · ${reversed.join('、')}`}
        </div>
      )}
      {electrical && <DriveEstimate electrical={electrical} />}
    </div>
  )
}
