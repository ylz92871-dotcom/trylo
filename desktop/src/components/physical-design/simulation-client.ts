import { createSimulationClient } from '../../host-adapter/physical-simulation'
import { ServiceRequestError } from '../../services-host/services-client'
import type { ServiceMethodMap } from '../../services-host/methods'
import type { Experiment, Frame, SimulationRun } from './types'
import { isSolidAudit, isRobustness } from './simulation-review'
import { isBody, isResilience } from './resilience'

export type BodySimulationRequest = ServiceMethodMap['tooling.simulateBody']['params']

// Every body run shares the same transport envelope. The caller still proves
// that the returned run has the shape it asked for.
export function rejectIncompleteSimulation(): never {
  throw new Error('仿真结果不完整，请重新运行。')
}

// Keep the service failure vocabulary in one place. Each caller supplies the
// input prefix its own request format uses; transport failures keep their
// ServiceRequestError code.
export function translateSimulationFailure(
  error: unknown,
  inputPrefix: 'invalid_design_input' | 'invalid_chain_input',
  extra: Readonly<Record<string, string>> = {},
): never {
  if (error instanceof ServiceRequestError) {
    if (error.code === 'SIMULATION_UNAVAILABLE') throw new Error('runtime_unavailable ' + error.message)
    if (error.code === 'SIMULATION_INPUT') throw new Error(inputPrefix + ' ' + error.message)
    const prefix = extra[error.code]
    if (prefix) throw new Error(prefix + ' ' + error.message)
  }
  throw error
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function vector(value: unknown, length: number) {
  return Array.isArray(value) && value.length === length && value.every(Number.isFinite)
}

function frame(value: unknown, index: number): value is Frame {
  return record(value) && value.t_ms === index * 10 && typeof value.phase === 'string' && value.phase.length > 0
    && vector(value.tcp_mm, 3) && vector(value.block_mm, 3) && vector(value.quat_wxyz, 4)
    && (value.encoder_mm === undefined || vector(value.encoder_mm, 3))
    && (value.finger_offsets_mm === undefined || vector(value.finger_offsets_mm, 2))
    && vector(value.finger_n, 2) && Number.isFinite(value.gap_mm) && typeof value.touch === 'boolean'
}

function outcome(value: Record<string, unknown>) {
  return typeof value.reason === 'string' && (value.verdict === 'pass'
    ? value.reason === 'verified'
    : (value.verdict === 'fail' || value.verdict === 'unknown') && value.reason !== 'verified')
}

function matchesAttempt(attempt: unknown, trace: unknown) {
  if (!record(trace) || !record(attempt) || !outcome(attempt) || !record(attempt.metrics)
      || typeof trace.id !== 'string' || trace.id !== attempt.id || !Array.isArray(trace.frames)
      || !trace.frames.length || !trace.frames.every(frame)) return false
  const { body, electrical, metrics } = attempt
  if (!isBody(body)) return false
  // A valid prefix can still be truncated. Compare independent worker totals.
  if (metrics.samples !== undefined && metrics.samples !== trace.frames.length) return false
  if (trace.solid !== undefined && !isSolidAudit(trace.solid)) return false
  return electrical === undefined || (record(electrical)
    && electrical.duration_ms === trace.frames.at(-1)?.t_ms)
}

function isRun(value: unknown, experiment: Experiment): value is SimulationRun {
  if (!record(value) || !record(value.result) || !Array.isArray(value.traces)
      || !outcome(value.result) || 'last_model' in value.result) return false
  const { attempts, verdict, task } = value.result
  if (!record(task) || !Object.entries(experiment.task).every(([key, expected]) =>
    JSON.stringify(task[key]) === JSON.stringify(expected))) return false
  if (!Array.isArray(attempts) || attempts.length !== value.traces.length
      || (verdict === 'pass' && attempts.at(-1)?.verdict !== 'pass')) return false
  const seen = new Set<string>()
  return value.traces.every((trace, i) => {
    if (!matchesAttempt(attempts[i], trace) || seen.has(trace.id)) return false
    seen.add(trace.id)
    return attempts[i].verdict === 'fail' || (i === attempts.length - 1 && attempts[i].verdict === verdict)
  })
}

/**
 * Send one `tooling.simulateBody` request and assemble its reply. The scoped
 * client, the request-id part subscription and cancellation belong to this
 * request alone; a second run cannot stop or feed the first one. Result
 * validation stays with each caller because the slide table and a
 * synthesized chain answer different questions.
 */
export async function requestBodyRun(
  params: BodySimulationRequest,
  signal: AbortSignal,
): Promise<unknown> {
  signal.throwIfAborted()
  const requestId = params.requestId
  const client = createSimulationClient()
  const parts: string[] = []
  let broken = false
  const off = client.onEvent('tooling.bodySimulationPart', part => {
    if (part.requestId !== requestId) return
    if (part.index !== parts.length || typeof part.text !== 'string') broken = true
    else parts.push(part.text)
  })

  function cancel() {
    // Drop this request's part subscription at once; a late chunk must not
    // feed an abandoned run. The service may already have completed or
    // disconnected, so stopping our scoped client is the only local duty.
    off()
    void client.request('tooling.cancelBodySimulation', { requestId }).then(
      () => client.stop(), () => client.stop(),
    )
  }

  try {
    await client.start()
    signal.throwIfAborted()
    signal.addEventListener('abort', cancel, { once: true })
    const reply = await client.request('tooling.simulateBody', params, { timeoutMs: null })
    signal.throwIfAborted()
    if (!record(reply) || broken) rejectIncompleteSimulation()
    if ('parts' in reply) {
      if (!parts.length || parts.length !== reply.parts) rejectIncompleteSimulation()
      try {
        return JSON.parse(parts.join(''))
      } catch {
        rejectIncompleteSimulation()
      }
    } else if (parts.length) rejectIncompleteSimulation()
    return reply
  } finally {
    signal.removeEventListener('abort', cancel)
    off()
    await client.stop()
  }
}

export async function runSimulation(experiment: Experiment, signal: AbortSignal, verify: boolean | 'optimize' = false): Promise<SimulationRun> {
  signal.throwIfAborted()
  const options = verify === 'optimize' ? { optimize: true } : verify ? { verify: true } : {}
  try {
    const run = await requestBodyRun({ requestId: crypto.randomUUID(), experiment, ...options }, signal)
    if (!isRun(run, experiment)) rejectIncompleteSimulation()
    const last = run.result.attempts.at(-1)
    if ((verify && run.result.verdict === 'pass') || run.robustness !== undefined) {
      if (run.result.verdict !== 'pass' || !isRobustness(run.robustness, last?.body)) rejectIncompleteSimulation()
    }
    if (verify === 'optimize' && run.result.verdict === 'pass') {
      if (!isResilience(run.resilience, last, run.robustness, experiment)) rejectIncompleteSimulation()
    } else if (run.resilience !== undefined || last?.choice === 'robust_recovery') rejectIncompleteSimulation()
    return run
  } catch (error) {
    signal.throwIfAborted()
    translateSimulationFailure(error, 'invalid_design_input')
  }
}
