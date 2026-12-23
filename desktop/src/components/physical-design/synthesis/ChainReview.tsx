// Review panel for one synthesized chain run. The overall conclusion stays
// bound to result.selected_id; the attempt body follows the caller's cursor,
// so inspecting an earlier failure never rewrites the selection.
import { ChevronRight } from 'lucide-react'
import { measure, outcome } from '../report-format'
import { chainChanges, type ChainChanges } from './changes'
import { chainDiagnosis } from './diagnostics'
import { chainMaterials, type ChainMaterials } from './materials'
import type { ChainAssembly, ChainAttempt, ChainInput, ChainResult, ChainTrace } from './types'

interface ChainReviewProps {
  input: ChainInput
  result: ChainResult
  traces?: ChainTrace[]
  active: number
  onSelect: (index: number) => void
}

const CHOICES = new Map<string, string>([
  ['minimum_actuators', '最少执行器'],
  ['change_chain', '改换链型'],
  ['increase_grip', '增大夹持'],
  ['next_untried', '改试未试方案'],
])

const ISSUES = new Map<string, string>([
  ['invalid_cut', '切料长度无效'],
  ['cut_too_short', '切料短于最小长度'],
  ['cut_too_long', '切料超过单杆上限'],
  ['over_bar', '杆料不足'],
  ['over_hinges', '转轴库存不足'],
  ['stroke_unavailable', '行程库存不匹配'],
  ['empty_assembly', '未装任何运动件'],
  ['trace_mismatch', '轨迹轴序与机构不符'],
  ['trace_empty', '轨迹没有帧'],
  ['trace_invalid', '轨迹包含无效关节值'],
])

function plain(value: number): string {
  return measure(value, '') ?? String(value)
}

function vector(values: readonly number[]): string {
  return `[${values.map(plain).join(', ')}]`
}

function choiceName(choice: string): string {
  return CHOICES.get(choice) ?? '选型依据未提供'
}

function attemptState(attempt: ChainAttempt): string {
  return attempt.verdict === 'pass' ? '通过' : outcome(attempt)
}

function attemptLabel(
  attempt: ChainAttempt,
  index: number,
  selected: boolean,
  viewing: boolean,
): string {
  const parts = [`第 ${index + 1} 次尝试`, attemptState(attempt)]
  if (selected) parts.push('入选')
  if (viewing) parts.push('查看中')
  return parts.join('，')
}

function assemblyText({ links_mm, stroke_mm }: ChainAssembly): string {
  const links = links_mm.length ? `${links_mm.length} 杆 ${links_mm.map(plain).join(' + ')} mm` : ''
  const stroke = stroke_mm ? `伸缩 ${plain(stroke_mm)} mm` : ''
  return [links, stroke].filter(Boolean).join(' · ') || '空机构'
}

function cutsText(materials: ChainMaterials): string {
  if (!materials.cuts.length) return '无切料（仅行程）'
  return materials.cuts.map((mm, index) => `第 ${index + 1} 杆 ${plain(mm)} mm`).join('；')
}

// A missing trace is a legal static summary. Only the trace that carries the
// attempt's own id is read; array order is never used as a substitute.
function peakText(materials: ChainMaterials, trace: ChainTrace | undefined): string {
  if (materials.peakReachMm !== null) return `${plain(materials.peakReachMm)} mm`
  return trace ? '无法读取' : '无轨迹，未测'
}

// Pick the most decision-relevant changed line for the compact summary. The
// full grouped difference stays in the disclosure below.
function changeSummary(changes: ChainChanges): string {
  const control = changes.control.find((line) => !line.endsWith('不变'))
  if (control) return control
  const structure = changes.structure.find((line) => line !== '结构未变')
  if (structure) return structure
  return changes.outcome[0] ?? '字段未变'
}

function Lines({
  label,
  lines,
  hint = true,
}: {
  label: string
  lines: readonly string[]
  hint?: boolean
}) {
  return (
    <div className={hint ? 'physical-chain__hint' : undefined} role="list" aria-label={label}>
      {lines.map((line, index) => (
        <div role="listitem" key={index}>
          {line}
        </div>
      ))}
    </div>
  )
}

export function ChainReview({ input, result, traces, active, onSelect }: ChainReviewProps) {
  const attempts = result.attempts
  const current =
    Number.isInteger(active) && active >= 0 && active < attempts.length
      ? attempts[active]
      : undefined
  const previous = current && active > 0 ? attempts[active - 1] : undefined
  const currentTrace = current ? traces?.find((trace) => trace.id === current.id) : undefined
  const materials = current
    ? chainMaterials(current.assembly, input.resources, currentTrace)
    : undefined
  const changes = previous && current ? chainChanges(previous, current) : undefined
  const overall = chainDiagnosis(result)
  const currentDiagnosis = current ? chainDiagnosis(result, current) : undefined
  const selectedIndex = result.selected_id
    ? attempts.findIndex((attempt) => attempt.id === result.selected_id)
    : -1
  const selected = selectedIndex >= 0 ? attempts[selectedIndex] : undefined
  // Without a selected attempt, a failed or unknown search still leaves its
  // last attempt as the overall evidence. Point at it instead of offering an
  // unmarked list the reader cannot trace.
  const evidenceIndex =
    selectedIndex >= 0
      ? selectedIndex
      : result.verdict !== 'pass' && attempts.length
        ? attempts.length - 1
        : -1
  const samples = current?.metrics.samples
  const sampleText =
    typeof samples === 'number' && Number.isFinite(samples) ? `${plain(samples)} 帧` : '未记录'

  const issueLines = materials
    ? materials.issues.map((code) => `${ISSUES.get(code) ?? '未收录问题'}（${code}）`)
    : []
  const probeLines = (result.probes ?? []).map((probe, index) => {
    const delta = probe.observed_mm.map((value, axis) => value - probe.command_mm[axis]!)
    return `探针 ${index + 1}：指令 ${vector(probe.command_mm)} → 观测 ${vector(probe.observed_mm)} mm，差 ${vector(delta)} mm`
  })

  return (
    <div role="group" aria-label="材料、试探和改版依据">
      <section className="physical-chain__section" aria-label="整体结论">
        <div className="physical-chain__row">
          <span>整体结果</span>
          <strong data-verdict={result.verdict}>{overall.title}</strong>
        </div>
        <div>{overall.detail}</div>
        {overall.hint && <div className="physical-chain__hint">{overall.hint}</div>}
        <div className="physical-chain__hint">
          {selected
            ? `入选：第 ${selectedIndex + 1} 次尝试`
            : result.selected_id
              ? '入选标记未指向本次尝试'
              : evidenceIndex >= 0
                ? `依据：最后一次尝试（第 ${evidenceIndex + 1} 次）`
                : '入选：无'}
          {` · 共 ${attempts.length} 次尝试`}
        </div>
        {/* With a live attempt the selected attempt owns the evidence; without
            one this is the only place the overall reason can be inspected. */}
        {!current && !!overall.evidence.length && (
          <Lines label="整体结论依据" lines={overall.evidence} />
        )}
      </section>

      {!!attempts.length && (
        <div className="physical-chain__toolbar" role="group" aria-label="尝试选择">
          <span>尝试</span>
          {attempts.map((attempt, index) => {
            const isSelected = attempt.id === result.selected_id
            const viewing = index === active
            return (
              <button
                key={attempt.id}
                type="button"
                aria-pressed={viewing}
                aria-label={attemptLabel(attempt, index, isSelected, viewing)}
                onClick={() => onSelect(index)}
              >
                <span>{String(index + 1).padStart(2, '0')}</span>
                <span>{attemptState(attempt)}</span>
                {isSelected && <span>入选</span>}
                {viewing && <span>查看中</span>}
              </button>
            )
          })}
        </div>
      )}

      {current && currentDiagnosis ? (
        <section className="physical-chain__section" aria-label="当前尝试">
          <div className="physical-chain__row">
            <span>正在查看</span>
            <span className="physical-chain__metric">{choiceName(current.choice)}</span>
          </div>
          <h3>{currentDiagnosis.title}</h3>
          <div>{currentDiagnosis.detail}</div>
          {currentDiagnosis.hint && (
            <div className="physical-chain__hint">{currentDiagnosis.hint}</div>
          )}
          {changes && (
            <div className="physical-chain__hint">上次改动：{changeSummary(changes)}</div>
          )}
          <div className="physical-chain__row">
            <span>构型</span>
            <span>{assemblyText(current.assembly)}</span>
          </div>
          <div className="physical-chain__row">
            <span>夹具</span>
            <span>
              开口 {plain(current.assembly.opening_mm)} mm · 垫摩擦{' '}
              {plain(current.assembly.pad_friction)}
            </span>
          </div>
          <div className="physical-chain__row">
            <span>每指夹持力</span>
            <span className="physical-chain__metric">{plain(current.assembly.grip_force_n)} N</span>
          </div>
          <div className="physical-chain__row">
            <span>判定</span>
            <span>{attemptState(current)}</span>
          </div>
          <div className="physical-chain__row">
            <span>终点</span>
            <span className="physical-chain__metric">{vector(current.final_mm)} mm</span>
          </div>
          <div className="physical-chain__row">
            <span>采样</span>
            <span className="physical-chain__metric">{sampleText}</span>
          </div>
          <Lines label="当前尝试依据" lines={currentDiagnosis.evidence} />
        </section>
      ) : attempts.length ? (
        <div className="physical-chain__empty" role="status">
          当前查看的尝试不存在，请在上方重新选择。
        </div>
      ) : null}

      {current && materials && (
        <details className="physical-chain__section">
          <summary>
            <ChevronRight size={13} aria-hidden />
            切料与余量
          </summary>
          <div className="physical-chain__row">
            <span>切料</span>
            <span>{cutsText(materials)}</span>
          </div>
          <div className="physical-chain__row">
            <span>已用 / 余料</span>
            <span className="physical-chain__metric">
              {plain(materials.usedMm)} / {plain(materials.leftMm)} mm
            </span>
          </div>
          <div className="physical-chain__row">
            <span>转轴剩余</span>
            <span className="physical-chain__metric">
              {plain(materials.hingesLeft)} / {plain(input.resources.hinges)}
            </span>
          </div>
          <div className="physical-chain__row">
            <span>行程</span>
            <span>{materials.strokeMm ? `${plain(materials.strokeMm)} mm` : '无'}</span>
          </div>
          <div className="physical-chain__row">
            <span>实测最大伸出</span>
            <span className="physical-chain__metric">{peakText(materials, currentTrace)}</span>
          </div>
          {issueLines.length ? (
            <Lines label="切料问题" lines={issueLines} />
          ) : (
            <div className="physical-chain__hint">
              {currentTrace
                ? '未发现切料、库存或轨迹轴序问题。'
                : '未发现切料或库存问题；未提供轨迹，未核对轴序。'}
            </div>
          )}
        </details>
      )}

      <details className="physical-chain__section">
        <summary>
          <ChevronRight size={13} aria-hidden />
          标定与探针
        </summary>
        {result.calibration ? (
          <>
            <div className="physical-chain__row">
              <span>标定偏移</span>
              <span className="physical-chain__metric">
                {vector(result.calibration.offset_mm)} mm
              </span>
            </div>
            <div className="physical-chain__row">
              <span>不确定度</span>
              <span className="physical-chain__metric">
                {plain(result.calibration.uncertainty_mm)} mm
              </span>
            </div>
          </>
        ) : (
          <div className="physical-chain__hint">标定偏移未提供；不能用默认零偏置替代实测。</div>
        )}
        {probeLines.length ? (
          <Lines label="探针记录" lines={probeLines} />
        ) : (
          <div className="physical-chain__hint">没有探针记录。</div>
        )}
      </details>

      {current && previous && changes && (
        <details className="physical-chain__section">
          <summary>
            <ChevronRight size={13} aria-hidden />
            上次差异
          </summary>
          <h4>结构</h4>
          <Lines label="结构差异" lines={changes.structure} hint={false} />
          <h4>控制</h4>
          <Lines label="控制差异" lines={changes.control} hint={false} />
          <h4>结果</h4>
          <Lines label="结果差异" lines={changes.outcome} hint={false} />
          <div className="physical-chain__hint">
            对比第 {active} 次 → 第 {active + 1} 次；只列字段差异，不宣布原因。
          </div>
        </details>
      )}
    </div>
  )
}
