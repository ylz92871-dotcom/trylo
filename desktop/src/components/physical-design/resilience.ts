import { record } from './body-result-call'
import { isRobustness } from './simulation-review'
import type { AttemptSummary, Body, Experiment, Resilience, Robustness } from './types'

export function isBody(v: unknown): v is Body {
  return record(v) && (v.axes === 'xz' || v.axes === 'xyz') && Number.isFinite(v.rail_y_mm)
    && [v.span_mm, v.opening_mm, v.grip_force_n, v.pad_friction]
      .every(n => typeof n === 'number' && Number.isFinite(n) && n > 0)
}

export function sameBody(a: Body, b: Body) {
  return a.axes === b.axes && a.span_mm === b.span_mm && a.rail_y_mm === b.rail_y_mm
    && a.opening_mm === b.opening_mm && a.grip_force_n === b.grip_force_n && a.pad_friction === b.pad_friction
}

function available(body: Body, input?: Experiment) {
  if (!input) return true
  const { stock } = input
  return stock.axes.includes(body.axes) && stock.spans_mm.includes(body.span_mm)
    && stock.openings_mm.includes(body.opening_mm) && stock.grip_forces_n.includes(body.grip_force_n)
    && stock.pad_frictions.includes(body.pad_friction)
}

function comparable(a: Robustness, b: Robustness, sameResults = false) {
  return a.trials.every(trial => {
    const ref = b.trials.find(row => row.kind === trial.kind)
    return ref && ref.before === trial.before && ref.after === trial.after
      && (!sameResults || ref.verdict === trial.verdict && ref.reason === trial.reason)
  })
}

function candidate(value: unknown, base: Robustness): value is Resilience['candidates'][number] {
  if (!record(value) || !isBody(value.body) || !record(value.nominal)) return false
  const { verdict, reason } = value.nominal
  if (verdict === 'pass') {
    return reason === 'verified' && isRobustness(value.robustness, value.body) && comparable(base, value.robustness)
  }
  return (verdict === 'fail' || verdict === 'unknown') && typeof reason === 'string'
    && !!reason && reason !== 'verified' && value.robustness === null
}

// A nominal pass is not a successful redesign. Bind the selected candidate,
// its perturbations and the independently replayed design to the same result.
export function isResilience(value: unknown, last: AttemptSummary | undefined,
  final: unknown, input?: Experiment): value is Resilience {
  if (!record(value) || !last || last.verdict !== 'pass' || !isRobustness(final, last.body)
    || typeof value.reason !== 'string' || !value.reason
    || typeof value.baseline_id !== 'string' || !value.baseline_id
    || !Array.isArray(value.candidates)) return false
  const { baseline, status, selected, candidates } = value
  if (!record(baseline) || !isBody(baseline.body) || !isRobustness(baseline, baseline.body)
    || !available(baseline.body, input) || !comparable(baseline, final)) return false
  if (input && baseline.trials.some(t =>
    t.before !== (t.kind === 'mass_g' ? input.task.mass_g : input.world[t.kind]))) return false

  const designs = [baseline.body]
  for (const row of candidates) {
    if (!candidate(row, baseline) || !available(row.body, input)
      || designs.some(body => sameBody(body, row.body))) return false
    designs.push(row.body)
  }
  if (status === 'recovered') {
    const winner = candidates.at(-1)
    return baseline.verdict === 'fail' && last.choice === 'robust_recovery' && last.id !== value.baseline_id
      && isBody(selected) && sameBody(last.body, selected) && final.verdict === 'pass'
      && !!winner?.robustness && sameBody(winner.body, selected) && comparable(winner.robustness, final, true)
  }
  if (last.id !== value.baseline_id || last.choice === 'robust_recovery'
    || !sameBody(last.body, baseline.body) || !comparable(baseline, final, true)) return false
  if (status === 'already_robust') return final.verdict === 'pass' && !candidates.length
    && isBody(selected) && sameBody(selected, last.body)
  if (selected !== null) return false
  return status === 'unknown' || (status === 'unresolved' && baseline.verdict === 'fail' &&
    candidates.every(c => c.nominal.verdict === 'fail' || c.robustness?.verdict === 'fail'))
}
