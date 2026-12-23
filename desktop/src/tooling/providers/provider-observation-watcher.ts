// Observes the existing classified MCP result stream. Providers consume
// scoped call/result pairs and retain only structural verification evidence.
import type { LoopEvent, ToolResultEvent, ToolUseEvent } from '../../host-adapter/loop-events'
import type { AppIdentity, ProviderObservation, ProviderVerificationEvidence } from './provider-contract'
import { cadIdentityForTool } from './cad-provider'
import { officeActionFromInput } from './office-provider'
import { createProviderRegistry, type ProviderRegistry } from './provider-registry'

export const CDP_MCP_PREFIX = 'mcp__trylo-chrome__'
const PENDING_LIMIT = 64
const EVIDENCE_LIMIT = 64
const OBSERVATION_LIMIT = 16

export interface ProviderRoutingFact {
  readonly providerId: string
  readonly mcpToolName: string
  readonly actionId: string
}

export function routingFactForMcpTool(
  registry: ProviderRegistry, mcpToolName: string, input?: Readonly<Record<string, unknown>>,
): ProviderRoutingFact | null {
  if (mcpToolName === CDP_MCP_PREFIX + 'navigate_page' && input && Object.hasOwn(input, 'initScript')) return null
  for (const provider of registry.list()) {
    const matching = provider.capabilities().filter(action => action.mcpToolName === mcpToolName)
    const capability = matching.length === 1 ? matching[0] :
      matching.find(action => input && action.actionId === officeActionFromInput(input))
    if (capability) return { providerId: provider.id, mcpToolName, actionId: capability.actionId }
  }
  return null
}

let routingLookup: ProviderRegistry | undefined
export function providerRoutingLabelForTool(tool: string, input?: Readonly<Record<string, unknown>>): string | null {
  routingLookup ??= createProviderRegistry()
  return routingFactForMcpTool(routingLookup, tool, input)?.providerId ?? null
}

export interface ProviderVerifyRecord {
  readonly toolCallId: string
  readonly conversationId: string
  readonly mcpToolName: string
  readonly routedTo: string | null
  readonly actionId: string
  readonly ok: boolean
  readonly evidence: ProviderVerificationEvidence
}

export interface ProviderWatchOutcome {
  readonly observation: ProviderObservation | null
  readonly verifications: readonly ProviderVerifyRecord[]
  readonly routings: readonly ProviderRoutingFact[]
}

export function identityFromCdpResult(): AppIdentity {
  return { appClass: 'browser', browser: { vendor: 'unknown' } }
}

function identityFor(fact: ProviderRoutingFact): AppIdentity | undefined {
  if (fact.providerId === 'office') return { appClass: 'office' }
  if (fact.providerId === 'cad') return cadIdentityForTool(fact.mcpToolName)
  if (fact.mcpToolName.startsWith(CDP_MCP_PREFIX)) return identityFromCdpResult()
  return undefined
}

function captureImageOf(result: ToolResultEvent): boolean {
  return (result.content ?? []).some(block => {
    if (block.type !== 'image') return false
    if ('ref' in block) {
      return block.ref.size > 0 && /^image\/(png|jpeg|webp)$/.test(block.ref.mimeType) &&
        /^[a-f\d]{64}$/i.test(block.ref.sha256)
    }
    if (block.data.length < 16) return false
    return (block.mimeType === 'image/png' && block.data.startsWith('iVBORw0KGgo')) ||
      (block.mimeType === 'image/jpeg' && block.data.startsWith('/9j/')) ||
      (block.mimeType === 'image/webp' && block.data.startsWith('UklGR'))
  })
}

function postStateOf(result: ToolResultEvent): Readonly<Record<string, unknown>> {
  const structured = result.content?.find(block => block.type === 'structured')
  const facts = structured?.type === 'structured' ? structured.value : undefined
  const text = (result.content ?? []).flatMap(block => block.type === 'text' ? [block.text] : [])
  return {
    ...(facts && typeof facts === 'object' && !Array.isArray(facts) ? facts : {}),
    ok: result.ok && !result.truncated,
    text: text.length ? text.join('\n') : result.output,
    imageReturned: captureImageOf(result),
  }
}

export interface ProviderObservationWatcherOptions {
  readonly onVerifyRecord?: (record: ProviderVerifyRecord) => void
}

export interface ProviderObservationWatcher {
  ingest(events: readonly LoopEvent[], conversationId: string): Promise<ProviderWatchOutcome>
  recentEvidence(): readonly ProviderVerifyRecord[]
  recentObservations(): readonly ProviderObservation[]
}

export function createProviderObservationWatcher(
  registry: ProviderRegistry, options: ProviderObservationWatcherOptions = {},
): ProviderObservationWatcher {
  const pending = new Map<string, { use: ToolUseEvent; fact: ProviderRoutingFact; identity: AppIdentity }>()
  const evidence: ProviderVerifyRecord[] = []
  const observations: ProviderObservation[] = []

  async function ingest(events: readonly LoopEvent[], conversationId: string): Promise<ProviderWatchOutcome> {
    const completed = []
    for (const event of events) {
      if (event.type !== 'tool_use' && event.type !== 'tool_result') continue
      const key = JSON.stringify([conversationId, event.turn, event.id])
      if (event.type === 'tool_use') {
        const fact = routingFactForMcpTool(registry, event.tool, event.input)
        const identity = fact && identityFor(fact)
        if (fact && identity) pending.set(key, { use: event, fact, identity })
        if (pending.size > PENDING_LIMIT) {
          const oldest = pending.keys().next().value
          if (oldest !== undefined) pending.delete(oldest)
        }
        continue
      }
      const entry = pending.get(key)
      if (!entry || (event.tool && event.tool !== entry.use.tool)) continue
      pending.delete(key)
      completed.push({ ...entry, result: event })
    }

    let observation: ProviderObservation | null = null
    const verifications: ProviderVerifyRecord[] = []
    const routings: ProviderRoutingFact[] = []
    for (const { use, fact, identity, result } of completed) {
      if (registry.route(identity)?.provider.id !== fact.providerId) continue
      routings.push(fact)

      if (result.ok && !observation) {
        try {
          observation = await registry.observe({ identity, actionId: fact.actionId })
          if (observation) {
            observations.push(observation)
            if (observations.length > OBSERVATION_LIMIT) observations.shift()
          }
        } catch {
          // Observation failure does not suppress the paired action evidence.
        }
      }

      try {
        const record: ProviderVerifyRecord = {
          toolCallId: result.id, conversationId, mcpToolName: fact.mcpToolName,
          routedTo: fact.providerId, actionId: fact.actionId, ok: result.ok,
          evidence: await registry.verify(identity, {
            actionId: fact.actionId, mcpToolName: fact.mcpToolName,
            input: use.input, postState: postStateOf(result),
          }),
        }
        evidence.push(record)
        if (evidence.length > EVIDENCE_LIMIT) evidence.shift()
        verifications.push(record)
        try { options.onVerifyRecord?.(record) } catch { /* Evidence sinks cannot stop a run. */ }
      } catch {
        // A provider failure leaves this result without verification evidence.
      }
    }
    return { observation, verifications, routings }
  }

  return { ingest, recentEvidence: () => [...evidence], recentObservations: () => [...observations] }
}
