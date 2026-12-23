import type { Body, Experiment, Robustness, SolidAudit } from './types'

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function isSolidAudit(value: unknown): value is SolidAudit {
  if (!record(value) || typeof value.engine !== 'string' || !value.engine
    || typeof value.samples !== 'number' || !Number.isSafeInteger(value.samples) || value.samples < 0
    || typeof value.peak_mm3 !== 'number' || !Number.isFinite(value.peak_mm3) || value.peak_mm3 < 0
    || !(value.pair === null || typeof value.pair === 'string')
    || !(value.at_ms === null || typeof value.at_ms === 'number' && Number.isSafeInteger(value.at_ms) && value.at_ms >= 0)) return false
  if (value.status === 'unavailable') return true
  return value.samples > 0 && (value.status === 'clear'
    || value.status === 'interference' && value.peak_mm3 > 0 && value.at_ms !== null)
}

export function isRobustness(value: unknown, body?: Body): value is Robustness {
  if (!body || !record(value) || !Array.isArray(value.trials) || value.trials.length !== 3) return false
  const design = value.body
  if (!record(design) || Object.entries(body).some(([k, v]) => v !== design[k])) return false
  const kinds = new Set(['mass_g', 'friction_scale', 'reverse_x'])
  let passed = 0
  let failed = false
  for (const trial of value.trials) {
    if (!record(trial) || typeof trial.kind !== 'string' || !kinds.delete(trial.kind)
      || typeof trial.reason !== 'string' || !trial.reason) return false
    const valid = (v: unknown) => trial.kind === 'reverse_x' ? typeof v === 'boolean' : Number.isFinite(v)
    if (!valid(trial.before) || !(valid(trial.after) || trial.after === null && trial.verdict === 'unknown')) return false
    if (trial.verdict === 'pass' && trial.reason === 'verified') passed++
    else if (trial.verdict === 'fail' && trial.reason !== 'verified') failed = true
    else if (trial.verdict !== 'unknown' || trial.reason === 'verified') return false
  }
  return passed === value.passed && value.verdict === (failed ? 'fail' : passed === 3 ? 'pass' : 'unknown')
}

// History is untrusted. Only replay a measured failure if the source value
// still belongs to this experiment. Never take a new inventory from a result.
export function experimentAfterFailure(input: Experiment, trial: Robustness['trials'][number]): Experiment | null {
  const { before, after, kind } = trial
  if (trial.verdict !== 'fail' || after === null || before === after) return null
  if (kind === 'reverse_x') {
    return input.world.reverse_x === before && typeof after === 'boolean'
      ? { ...input, world: { ...input.world, reverse_x: after } } : null
  }
  if (typeof after !== 'number' || !Number.isFinite(after)) return null
  if (kind === 'mass_g' && input.task.mass_g === before && after >= 20 && after <= 200) {
    return { ...input, task: { ...input.task, mass_g: after } }
  }
  if (kind === 'friction_scale' && input.world.friction_scale === before && after >= .01 && after <= 2) {
    return { ...input, world: { ...input.world, friction_scale: after } }
  }
  return null
}
