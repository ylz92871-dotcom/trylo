// Explain a synthesized-chain result in concise Chinese. Every measured value
// comes from the recorded probes, calibration or attempt metrics. A missing
// measurement stays missing: world settings never fill in an observation and
// a blind run is never rewritten as a zero offset.
import type { ChainAttempt, ChainResult } from './types'

export type ChainDiagnosis = {
  title: string
  detail: string
  evidence: string[]
  hint?: string
}

type Wording = { title: string, detail: string, hint?: string }

const REASONS = new Map<string, Wording>([
  ['verified', { title: '搬运通过', detail: '搬运已由独立采样的观测判定通过。' }],
  ['missing_grip_forces_n', {
    title: '没有夹持力库存',
    detail: '资源清单中的夹持力为空，未开始标定或搬运。',
    hint: '空清单是合法失败；需要尝试时先补充至少一档夹持力，再按同一任务重跑。',
  }],
  ['missing_probes', {
    title: '缺少标定探针',
    detail: '没有足够的探针位置，无法估计安装偏移。',
    hint: '重新执行空载标定；不要用默认零偏置代替实测。',
  }],
  ['invalid_probe', {
    title: '标定探针无效',
    detail: '探针的指令或观测坐标不完整，无法计算偏移。',
    hint: '重新采集完整的三维探针记录后再运行。',
  }],
  ['missing_probe_positions', {
    title: '标定位置不足',
    detail: '所有探针都落在同一位置，无法分离平移偏移。',
    hint: '至少使用两个不同高度的探针位置。',
  }],
  ['inconsistent_probes', {
    title: '标定结果不一致',
    detail: '不同探针给出的平移区间没有交集，测量自相矛盾。',
    hint: '检查探针安装和重复定位精度后重新标定。',
  }],
  ['missing_observation', {
    title: '观测缺失',
    detail: '没有返回可用的观测帧，无法判断搬运结果。',
    hint: '若为盲测，关闭盲测后重跑；不要把缺失观测补成零偏置。',
  }],
  ['unreachable', {
    title: '资源不可达',
    detail: '现有杆长、行程和铰链无法同时覆盖起点与目标。',
    hint: '补充杆长、行程或铰链库存后重跑；这是几何筛除，不是夹持力问题。',
  }],
  ['insufficient_grip', {
    title: '夹持能力不足',
    detail: '库存候选的摩擦与夹持力上限不足，未进入实跑。',
    hint: '可补充夹持力或摩擦库存后重测；静态估算不足不等于夹力一定能解决。',
  }],
  ['start_intersects_tray', {
    title: '起点与托盘重叠',
    detail: '起点方块与托盘外沿的通道重叠。',
    hint: '核对起点与托盘位置后重跑。',
  }],
  ['tray_too_small', {
    title: '托盘内宽不足',
    detail: '托盘内宽容不下方块与标定不确定度。',
    hint: '测量托盘内宽后补充库存。',
  }],
  ['opening_too_small', {
    title: '夹爪开口过小',
    detail: '现有开口容不下方块与标定不确定度。',
    hint: '核对开口、方块尺寸和不确定度。',
  }],
  ['finger_table_clearance', {
    title: '夹指离桌间隙不足',
    detail: '夹指厚度在最低位与桌面冲突。',
    hint: '复核垂直装偏和夹指厚度。',
  }],
  ['palm_width', {
    title: '夹具宽于托盘',
    detail: '夹爪座宽度超过托盘内宽。',
    hint: '核对夹爪座与托盘尺寸。',
  }],
  ['palm_hits_rim', {
    title: '夹具与盘沿干涉',
    detail: '夹爪座在取放路径上碰到盘沿。',
    hint: '核对取放路径与盘沿高度。',
  }],
  ['release_clearance', {
    title: '松开空间不足',
    detail: '盘沿高度下没有足够的张爪空间。',
    hint: '核对托盘内宽、盘沿高度和夹指厚度。',
  }],
  ['finger_hits_rim', {
    title: '夹指与盘沿干涉',
    detail: '夹指在取放路径上碰到盘沿。',
    hint: '核对取放距离和盘沿高度。',
  }],
  ['vertical_clearance', {
    title: '升降空间不足',
    detail: '所需的抬升与下落高度超出 Z 行程。',
    hint: '核对 Z 行程、盘沿高度和装偏。',
  }],
  ['exhausted', {
    title: '库存已耗尽',
    detail: '库存中没有更多可执行候选。',
  }],
  ['no_grasp', {
    title: '未能抓起',
    detail: '夹指没有把方块抬离桌面。',
    hint: '核对接触与承载证据；可改试其它构型或夹力，但必须实跑验证。',
  }],
  ['slip', {
    title: '搬运中滑移',
    detail: '搬运过程中未能保持稳定夹持，记录没有定位到具体失载时刻。',
    hint: '核对承载力与接触记录；可改试其它构型或夹力，但必须实跑验证。',
  }],
  ['outside', {
    title: '未完全入盘',
    detail: '方块放下后越出托盘内区。',
    hint: '核对终点边距与标定偏移。',
  }],
  ['not_released', {
    title: '未确认松开',
    detail: '夹指没有在终点张开并撤离。',
    hint: '核对松开时序与观测间隙。',
  }],
  ['unstable', {
    title: '放置后不稳定',
    detail: '方块在停留段漂移或支撑高度超差。',
    hint: '核对停留段观测与支撑面。',
  }],
  ['wrong_start', {
    title: '起点不符',
    detail: '初始方块位置与任务起点不一致。',
    hint: '核对任务起点与初始观测。',
  }],
  ['insufficient_dwell', {
    title: '停留观测时间不足',
    detail: '撤离后的观测持续时间短于任务要求。',
    hint: '延长停留或检查采样窗口。',
  }],
  ['ambiguous', {
    title: '观测不明确',
    detail: '现有观测落在判定容差内，不能给出通过或失败。',
    hint: '需要更清晰的观测或更多采样后再判定。',
  }],
  ['invalid_physics_feedback', {
    title: '仿真反馈无效',
    detail: '物理积分出现非有限值或警告，搜索中止。',
    hint: '保留当前输入后重新运行；不要把中止当成通过。',
  }],
])

const ISSUES = new Map<string, string>([
  ['floor_conflict', '方块或夹指低于桌面允许误差'],
  ['opposed_contact_impossible', '空中接触时对置夹持几何不成立'],
])

function amount(value: number): string {
  const rounded = Math.round(value * 1000) / 1000
  return String(Object.is(rounded, -0) ? 0 : rounded)
}

function vector(values: readonly [number, number, number]): string {
  return `[${amount(values[0])},${amount(values[1])},${amount(values[2])}]`
}

function reasonWording(reason: string): Wording {
  const known = REASONS.get(reason)
  if (known) return known
  if (reason.startsWith('invalid_')) {
    return {
      title: '输入或运行参数无效',
      detail: '仿真在执行前或执行中拒绝了当前输入，未形成可复查的通过结论。',
      hint: '按原码核对输入与运行条件；不要用默认值补观测。',
    }
  }
  return {
    title: `未收录的原因（${reason}）`,
    detail: '结果返回了诊断表未收录的原因码，保留原码供排查。',
    hint: '按原码与下方实测数据排查；不要用世界设定或默认零偏置补观测。',
  }
}

function metricValue(attempt: ChainAttempt, key: string): number | undefined {
  const value = attempt.metrics[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function metric(attempt: ChainAttempt, key: string, unit: string): string | undefined {
  const value = metricValue(attempt, key)
  return value === undefined ? undefined : `${amount(value)} ${unit}`
}

function measured(result: ChainResult): string[] {
  const lines: string[] = []
  const calibration = result.calibration
  if (calibration) {
    lines.push(`标定实测偏移 ${vector(calibration.offset_mm)} mm；不确定度 ${amount(calibration.uncertainty_mm)} mm`)
  } else if (result.probes?.length) {
    lines.push('标定偏移未提供；不能用默认零偏置替代实测。')
  }
  for (const [index, probe] of (result.probes ?? []).entries()) {
    const difference: [number, number, number] = [
      probe.observed_mm[0] - probe.command_mm[0],
      probe.observed_mm[1] - probe.command_mm[1],
      probe.observed_mm[2] - probe.command_mm[2],
    ]
    lines.push(`探针 ${index + 1}：指令 ${vector(probe.command_mm)} → 观测 ${vector(probe.observed_mm)} mm，差 ${vector(difference)} mm`)
  }
  return lines
}

// A zero normal force at one pad does not imply total contact loss.
export function attemptWording(attempt: ChainAttempt): Wording {
  const wording = reasonWording(attempt.reason)
  if (attempt.reason !== 'slip' || metricValue(attempt, 'unloaded_at_ms') === undefined) return wording
  return { ...wording, title: '夹指失载', detail: '方块离开支撑面时，至少一侧夹指的承载力读数降为零。' }
}

function attemptFacts(attempt: ChainAttempt, index: number, holdRequiredMs: number): string[] {
  const wording = attemptWording(attempt)
  const position = index >= 0 ? `第 ${index + 1} 次尝试` : '本次尝试'
  const lines = [`${position} ${attempt.id}：${wording.title}（${attempt.reason}）`]

  const contact = metric(attempt, 'contact_samples', '帧')
  const loaded = metric(attempt, 'loaded_samples', '帧')
  const counts = [contact && `接触 ${contact}`, loaded && `承载 ${loaded}`].filter(Boolean)
  if (counts.length) lines.push(counts.join('；'))

  const first = metric(attempt, 'first_touch_ms', 'ms')
  const last = metric(attempt, 'last_touch_ms', 'ms')
  if (first && last) lines.push(`首次接触 ${first}；末次接触 ${last}`)

  const unloaded = metric(attempt, 'unloaded_at_ms', 'ms')
  if (unloaded) lines.push(`承载在 ${unloaded} 丢失`)

  const carry = metric(attempt, 'min_carry_finger_n', 'N')
  if (carry) lines.push(`单指最小承载 ${carry}`)

  const peak = metric(attempt, 'peak_bottom_mm', 'mm')
  if (peak) lines.push(`最高离桌 ${peak}`)

  const finalMargin = metric(attempt, 'final_margin_mm', 'mm')
  if (finalMargin) lines.push(`终点最小边距 ${finalMargin}`)

  const margin = metric(attempt, 'min_margin_mm', 'mm')
  if (margin) lines.push(`稳定段最小边距 ${margin}`)

  const hold = metric(attempt, 'hold_ms', 'ms')
  if (hold) lines.push(`稳定停留 ${hold}（任务要求 ≥ ${amount(holdRequiredMs)} ms）`)

  const withdrawn = metric(attempt, 'withdrawn_ms', 'ms')
  if (withdrawn) lines.push(`撤离后持续 ${withdrawn}`)

  const support = metric(attempt, 'support_error_mm', 'mm')
  if (support) lines.push(`支撑高度误差 ${support}`)

  const release = metric(attempt, 'release_error_mm', 'mm')
  if (release) lines.push(`松开高度误差 ${release}`)

  const clearance = metric(attempt, 'min_rim_clearance_mm', 'mm')
  if (clearance) lines.push(`越沿净空 ${clearance}`)

  const drift = metric(attempt, 'drift_mm', 'mm')
  const extent = metric(attempt, 'extent_drift_mm', 'mm')
  if (drift || extent) {
    const parts = [drift && `方块漂移 ${drift}`, extent && `外形漂移 ${extent}`].filter(Boolean)
    lines.push(parts.join('；'))
  }

  const missing = metricValue(attempt, 'missing_index')
  if (missing !== undefined) lines.push(`缺失采样索引 ${amount(missing)}`)

  const issue = attempt.metrics.evidence_issue
  if (typeof issue === 'string') lines.push(`证据问题：${ISSUES.get(issue) ?? issue}`)

  lines.push(`终点 ${vector(attempt.final_mm)} mm`)
  return lines
}

function attemptDiagnosis(result: ChainResult, attempt: ChainAttempt, index: number): ChainDiagnosis {
  const wording = attemptWording(attempt)
  const evidence = [...(index < 0 ? [] : measured(result)), ...attemptFacts(attempt, index, result.task.hold_ms)]
  const position = index >= 0 ? `第 ${index + 1} 次尝试` : '本次尝试'

  if (attempt.verdict === 'pass') {
    return {
      title: index >= 0 ? `${position}通过` : '本次尝试通过',
      detail: index >= 0 && attempt.id === result.selected_id
        ? '本次尝试已由独立采样的观测判定通过并入选。'
        : '本次尝试已由独立采样的观测判定通过。',
      evidence,
    }
  }

  const state = attempt.verdict === 'unknown' ? '无法判定' : '未通过'
  let detail = `本次尝试${state}：${wording.detail}`
  const last = result.attempts.at(-1)?.id === attempt.id
  if (index < 0) return { title: `${position}：${wording.title}`, detail, evidence }
  if (result.verdict === 'pass' && result.selected_id !== attempt.id) {
    detail += ' 后续尝试已通过，这次失败仍保留为证据。'
  } else if (result.verdict === 'fail' && result.reason === 'exhausted' && last) {
    detail += ' 其后库存耗尽；库存耗尽只说明没有更多候选，本次失败是独立的实测结论。'
  } else if (result.verdict === 'unknown') {
    detail += ' 整体搜索未完成，但这次尝试的观测仍可单独复查。'
  }

  return {
    title: `${position}：${wording.title}`,
    detail,
    evidence,
    ...(wording.hint ? { hint: wording.hint } : {}),
  }
}

function resultDiagnosis(result: ChainResult): ChainDiagnosis {
  const evidence = measured(result)

  if (result.verdict === 'pass') {
    const index = result.attempts.findIndex(item => item.id === result.selected_id)
    const selected = index >= 0 ? result.attempts[index] : undefined
    if (selected) evidence.push(...attemptFacts(selected, index, result.task.hold_ms))
    return {
      title: '搬运通过',
      detail: selected
        ? `第 ${index + 1} 次尝试通过并入选；共执行 ${result.attempts.length} 次。`
        : '结果标记为通过，但没有可定位的入选尝试。',
      evidence,
      ...(selected ? {} : { hint: '结果缺少入选尝试，需要重新运行以取得可复查证据。' }),
    }
  }

  if (result.reason === 'exhausted') {
    const last = result.attempts.at(-1)
    if (last) {
      evidence.push(...attemptFacts(last, result.attempts.length - 1, result.task.hold_ms))
      const state = last.verdict === 'unknown' ? '实测无法判定' : '实测失败'
      return {
        title: '库存已耗尽',
        detail: `库存中已没有更多可执行候选。最后一次尝试的结论为${state}，原因为${attemptWording(last).title}（${last.reason}）。`,
        evidence,
        hint: '同一库存重跑会重复同一候选；需要新增库存或改变任务后再试。',
      }
    }
    evidence.push('原因码：exhausted')
    return {
      title: '库存已耗尽',
      detail: '库存中已没有更多可执行候选，但结果没有留下可复查的尝试。',
      evidence,
      hint: '重新运行以取得尝试记录。',
    }
  }

  const wording = reasonWording(result.reason)
  evidence.push(`原因码：${result.reason}`)
  let detail = wording.detail
  if (!result.attempts.length) {
    evidence.push('尝试：0 次')
    detail += ' 没有产生可复查的尝试。'
  } else {
    const index = result.attempts.length - 1
    evidence.push(...attemptFacts(result.attempts[index]!, index, result.task.hold_ms))
    detail += ' 搜索中止，以下保留中止前最后一次尝试的记录。'
  }
  return {
    title: wording.title,
    detail,
    evidence,
    ...(wording.hint ? { hint: wording.hint } : {}),
  }
}

export function chainDiagnosis(result: ChainResult, attempt?: ChainAttempt): ChainDiagnosis {
  // Overall pass and exhaustion keep their result-level title. An explicitly
  // selected attempt still explains that attempt, so a failure remains visible
  // after a later success or after the stock runs out.
  if (attempt) {
    const index = result.attempts.findIndex(item => item.id === attempt.id)
    return attemptDiagnosis(result, result.attempts[index] ?? attempt, index)
  }
  const last = result.attempts.at(-1)
  if (result.verdict === 'unknown' && last?.verdict === 'unknown' && last.reason === result.reason) {
    return attemptDiagnosis(result, last, result.attempts.length - 1)
  }
  return resultDiagnosis(result)
}
