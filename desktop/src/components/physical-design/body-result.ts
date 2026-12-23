import type { ToolMessage } from '../chat/types'
import { isRobustness, isSolidAudit } from './simulation-review'
import { isBody, isResilience } from './resilience'
import { bodyCall, record } from './body-result-call'
import type {
  Attempt,
  AttemptSummary,
  BodyRule,
  EpisodeResult,
  SeriesResult,
  Task,
} from './types'

type Fields = Record<string, unknown>
type Result = EpisodeResult | SeriesResult
const SCOPE = 'MuJoCo simulation only. Fresh world per trial. No device or persistent learning.'

function text(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0
}

function positive(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0
}

function vector(v: unknown, length = 3) {
  return Array.isArray(v) && v.length === length && v.every(Number.isFinite)
}

function strings(v: unknown): v is string[] {
  return Array.isArray(v) && v.every(text)
}

function numeric(v: unknown) {
  return record(v) && Object.values(v).every(Number.isFinite)
}

function task(v: unknown): v is Task {
  return (
    record(v) &&
    vector(v.start_mm, 2) &&
    vector(v.target_mm, 2) &&
    positive(v.mass_g) &&
    positive(v.size_mm) &&
    positive(v.tray_inner_mm) &&
    positive(v.rim_mm) &&
    positive(v.hold_ms)
  )
}

function probes(v: unknown) {
  return (
    v === undefined ||
    (Array.isArray(v) &&
      v.every(
        (p) =>
          record(p) &&
          vector(p.command_mm) &&
          vector(p.observed_mm) &&
          (p.setpoint_mm === undefined || vector(p.setpoint_mm)),
      ))
  )
}

function verdict(v: Fields) {
  return (
    text(v.reason) &&
    (v.verdict === 'pass'
      ? v.reason === 'verified'
      : (v.verdict === 'fail' || v.verdict === 'unknown') && v.reason !== 'verified')
  )
}

function summary(v: unknown): v is AttemptSummary {
  return (
    record(v) &&
    text(v.id) &&
    isBody(v.body) &&
    text(v.choice) &&
    verdict(v) &&
    (vector(v.final_mm) || (v.final_mm === null && v.verdict !== 'pass'))
  )
}

function attempt(v: unknown): v is Attempt {
  if (!record(v) || !summary(v) || !probes(v.probes)) return false
  const { calibration, metrics, electrical, motion } = v
  if (
    !record(metrics) ||
    !Object.values(metrics).every((n) => n === null || typeof n === 'string' || Number.isFinite(n))
  )
    return false
  if (
    calibration !== undefined &&
    !(
      record(calibration) &&
      vector(calibration.offset_mm) &&
      Number.isFinite(calibration.uncertainty_mm) &&
      (calibration.axis_sign === undefined || numeric(calibration.axis_sign))
    )
  )
    return false
  if (
    motion !== undefined &&
    !(
      record(motion) &&
      numeric(motion.peak_force_n) &&
      numeric(motion.at_limit_ms) &&
      numeric(motion.force_limit_n)
    )
  )
    return false
  return (
    electrical === undefined ||
    (record(electrical) &&
      positive(electrical.duration_ms) &&
      positive(electrical.step_ms) &&
      Number.isFinite(electrical.copper_loss_j) &&
      Number.isFinite(electrical.positive_work_j) &&
      strings(electrical.assumptions) &&
      record(electrical.axes) &&
      Object.values(electrical.axes).every(
        (axis) =>
          record(axis) && Object.values(axis).every((n) => n === null || Number.isFinite(n)),
      ))
  )
}

// The loop stops on the first success or unknown. A later exception may
// leave an unknown result following a run of failures.
function trials<T extends AttemptSummary>(
  v: Fields,
  check: (value: unknown) => value is T,
): v is Fields & { attempts: T[] } {
  const attempts: unknown = v.attempts
  if (!verdict(v) || !Array.isArray(attempts) || !attempts.every(check)) return false
  if (new Set(attempts.map((a) => a.id)).size !== attempts.length) return false
  const last = attempts.at(-1)
  return (
    attempts.slice(0, -1).every((a) => a.verdict === 'fail') &&
    (v.verdict === 'pass'
      ? last?.verdict === 'pass'
      : !last || last.verdict === 'fail' || last.verdict === v.verdict)
  )
}

function episode(v: unknown): v is EpisodeResult {
  if (
    !record(v) ||
    v.scope !== SCOPE ||
    'episodes' in v ||
    !task(v.task) ||
    !trials(v, attempt) ||
    !probes(v.probes)
  )
    return false
  const { search, probe_body, last_model } = v
  const last = v.attempts.at(-1)
  if (v.solid !== undefined && (!last || !isSolidAudit(v.solid))) return false
  if (v.robustness !== undefined && (v.verdict !== 'pass' || !isRobustness(v.robustness, last?.body))) return false
  if (v.resilience !== undefined || last?.choice === 'robust_recovery') {
    if (!isResilience(v.resilience, last, v.robustness)) return false
  }
  if (v.verdict === 'pass') {
    const m = last?.metrics
    if (
      !m ||
      !positive(m.hold_ms) ||
      m.hold_ms < v.task.hold_ms ||
      !positive(m.min_margin_mm) ||
      !positive(m.peak_bottom_mm) ||
      m.peak_bottom_mm <= v.task.rim_mm
    )
      return false
  }
  if (probe_body !== undefined && !isBody(probe_body)) return false
  if (
    last_model !== undefined &&
    !(
      record(last_model) &&
      text(last_model.xml) &&
      Array.isArray(last_model.plan) &&
      last &&
      last_model.attempt_id === last.id
    )
  )
    return false
  return (
    search === undefined ||
    (record(search) &&
      Number.isInteger(search.feasible_count) &&
      numeric(search.rejected) &&
      strings(search.suggestions) &&
      (search.release_evidence === undefined || numeric(search.release_evidence)) &&
      (search.min_span_mm === undefined || numeric(search.min_span_mm)) &&
      (search.required_grip_n === undefined || Number.isFinite(search.required_grip_n)))
  )
}

function rule(v: unknown): v is BodyRule {
  return (
    record(v) &&
    positive(v.size_mm) &&
    positive(v.failed_ratio) &&
    positive(v.recovered_ratio) &&
    text(v.failure) &&
    strings(v.source_ids)
  )
}

function series(v: unknown): v is SeriesResult {
  if (
    !record(v) ||
    v.scope !== SCOPE ||
    !Array.isArray(v.episodes) ||
    !v.episodes.length ||
    !v.episodes.every(
      (e, i) =>
        record(e) &&
        e.episode === i + 1 &&
        trials(e, summary) &&
        Array.isArray(e.withdraw) &&
        e.withdraw.every((n) => Number.isInteger(n) && n > 0 && n <= i),
    )
  )
    return false
  const l = v.learning
  return (
    record(l) &&
    l.advisory_only === true &&
    text(l.scope) &&
    Array.isArray(l.rules) &&
    l.rules.every(rule) &&
    Array.isArray(l.conflicts) &&
    l.conflicts.every((c) => record(c) && rule(c) && strings(c.counterexample_ids)) &&
    Array.isArray(l.revoked_pairs) &&
    l.revoked_pairs.every(strings) &&
    [l.revoked_ids, l.disputed_ids, l.evidence_ids, l.unknown_ids].every(strings)
  )
}

export function readBodyResult(message: ToolMessage): Result | null {
  const call = bodyCall(message.tool, message.input)
  if (!call || message.status !== 'done' || message.outputError || message.truncated) return null

  const validate = call.kind === 'single' ? episode : series
  const outputs: unknown[] = []
  const texts = new Set<string>()
  if (message.outputText !== undefined && typeof message.outputText !== 'string') return null
  if (message.outputContent !== undefined && !Array.isArray(message.outputContent)) return null
  if (text(message.outputText)) texts.add(message.outputText)
  for (const block of message.outputContent ?? []) {
    if (!record(block)) return null
    if (block.type === 'text' && text(block.text)) texts.add(block.text)
    if (block.type === 'structured' && record(block.value) && block.value.scope === SCOPE) {
      outputs.push(block.value)
    }
  }
  for (const raw of texts) {
    try {
      outputs.push(JSON.parse(raw))
    } catch {
      return null
    }
  }
  const first = outputs[0]
  if (!validate(first)) return null
  if (outputs.length > 1 && outputs.some((o) => JSON.stringify(o) !== JSON.stringify(first)))
    return null
  return first
}
