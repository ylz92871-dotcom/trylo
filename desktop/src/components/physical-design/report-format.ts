import type { AttemptSummary, Body, Task, Verdict } from './types'

// Planar start-to-target distance shared by the parameter form and the scene.
export function planarSpacing({ start_mm, target_mm }: Pick<Task, 'start_mm' | 'target_mm'>) {
  const distance = Math.hypot(target_mm[0] - start_mm[0], target_mm[1] - start_mm[1])
  return distance > 0 && distance < 0.01 ? '< 0.01' : String(Number(distance.toFixed(2)))
}

const reasons = new Map<string, string>([
  ['no_grasp', '未能抓起'],
  ['slip', '搬运中滑落'],
  ['outside', '未完全入盘'],
  ['not_released', '未确认松开并撤离'],
  ['unstable', '放置后不稳定'],
  ['wrong_start', '起点不符'],
  ['missing_observation', '缺少观测数据'],
  ['insufficient_dwell', '停留观测时间不足'],
  ['ambiguous', '观测结果不明确'],
  ['no_feasible_body', '没有可用构型'],
  ['exhausted', '已尝试所有可用构型'],
  ['missing_probes', '缺少标定数据'],
  ['invalid_probe', '标定数据无效'],
  ['missing_probe_positions', '标定位置不足'],
  ['inconsistent_probes', '标定结果不一致'],
  ['ambiguous_drive_excitation', '无法确认驱动方向'],
  ['insufficient_evidence', '观测证据不足'],
])

const choices = new Map<string, string>([
  ['lowest_feasible_cost', '优先低成本'],
  ['transfer_contact_recovery', '复用夹持经验'],
  ['increase_support_after_no_grasp', '增强夹持'],
  ['increase_support_after_slip', '防止滑落'],
  ['change_opening_after_miss', '调整开口'],
  ['fallback_untried', '改试其他构型'],
  ['robust_recovery', '多工况重选'],
])

const rejections = new Map<string, string>([
  ['missing_axes', '未选择运动轴组'],
  ['missing_spans_mm', '未选择导轨行程'],
  ['missing_openings_mm', '未选择夹爪开口'],
  ['missing_grip_forces_n', '未选择夹持力'],
  ['missing_pad_frictions', '未选择垫片'],
  ['missing_y_axis', '横向移动需要 Y 轴'],
  ['rail_alignment', '导轨未对准'],
  ['axis_travel', '导轨行程不足'],
  ['vertical_clearance', '升降空间不足'],
  ['opening_too_small', '夹爪开口过小'],
  ['finger_table_clearance', '夹指与桌面间隙不足'],
  ['tray_too_small', '托盘内宽不足'],
  ['palm_width', '夹具宽于托盘'],
  ['palm_hits_rim', '夹具与盘沿干涉'],
  ['finger_hits_rim', '夹指与盘沿干涉'],
  ['release_clearance', '松开空间不足'],
  ['start_intersects_tray', '起点与托盘重叠'],
  ['insufficient_grip', '夹持能力不足'],
])

export function outcome({ verdict, reason }: { verdict: Verdict; reason: string }) {
  if (verdict === 'pass') return '通过'
  return reasons.get(reason) ?? (verdict === 'unknown' ? '无法判定' : '未通过')
}

export function choiceLabel(choice: string) {
  return choices.get(choice) ?? '选型依据未提供'
}

export function rejectionLabel(key: string) {
  return rejections.get(key) ?? key
}

export function measure(value: unknown, unit: string) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  const rounded = Number(value.toPrecision(4))
  return unit ? `${rounded} ${unit}` : String(rounded)
}

export function designLabel({ body }: Pick<AttemptSummary, 'body'>, before?: Body) {
  const axes = body.axes.toUpperCase()
  if (before) {
    const changes: string[] = []
    if (before.axes !== body.axes) changes.push(`${before.axes.toUpperCase()} → ${axes}`)
    if (before.span_mm !== body.span_mm) changes.push(`行程 ${before.span_mm} → ${body.span_mm} mm`)
    if (before.opening_mm !== body.opening_mm) changes.push(`开口 ${before.opening_mm} → ${body.opening_mm} mm`)
    if (before.rail_y_mm !== body.rail_y_mm) changes.push(`导轨 Y ${before.rail_y_mm} → ${body.rail_y_mm} mm`)
    if (before.grip_force_n !== body.grip_force_n) changes.push(`每指 ${before.grip_force_n} → ${body.grip_force_n} N`)
    if (before.pad_friction !== body.pad_friction) changes.push(`摩擦系数 ${before.pad_friction} → ${body.pad_friction}`)
    if (changes.length) return changes.join(' · ')
  }
  return `${axes} · ${body.span_mm} mm · 每指 ${body.grip_force_n} N`
}
