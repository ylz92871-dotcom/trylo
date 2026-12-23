// Desktop entry for one synthesized chain run. The manual form hands over a
// whole ChainInput; the service judges the run, while this client only proves
// that the request is legal and that the capture matches that request.
import { rejectIncompleteSimulation, requestBodyRun, translateSimulationFailure } from '../simulation-client'
import { readChainInput } from './input'
import { readChainRun } from './run'
import type { ChainInput, ChainRun } from './types'

/** The manual form asked for a run that readChainInput refused. */
export class ChainInputError extends Error {
  readonly field: string
  readonly reason: string

  constructor(field: string, reason: string) {
    super(`invalid_chain_input ${field}:${reason}`)
    this.name = 'ChainInputError'
    this.field = field
    this.reason = reason
  }
}

/**
 * Run one `tooling.simulateBody` synthesis request. Cancellation reaches the
 * host as `tooling.cancelBodySimulation` for this request id and the scoped
 * client is stopped either way, so a late reply cannot revive the run.
 */
export async function runChain(input: ChainInput, signal: AbortSignal): Promise<ChainRun> {
  signal.throwIfAborted()
  // Normalize before the host sees the request: defaults become explicit and
  // arrays are detached from the caller's form state.
  const read = readChainInput(input, 'manual')
  if (!read.ok) throw new ChainInputError(read.field, read.reason)
  signal.throwIfAborted()

  try {
    const reply = await requestBodyRun(
      { mode: 'synthesis', requestId: crypto.randomUUID(), experiment: read.value },
      signal,
    )
    const run = readChainRun(reply, read.value)
    if (!run) rejectIncompleteSimulation()
    return run
  } catch (error) {
    signal.throwIfAborted()
    translateSimulationFailure(error, 'invalid_chain_input', {
      SIMULATION_BUSY: 'simulation_busy',
      SIMULATION_CANCELLED: 'simulation_cancelled',
    })
  }
}
