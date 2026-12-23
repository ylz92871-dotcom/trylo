import type {
  ActionDescriptor, AppIdentity, ProviderActionRequest, ProviderActionResult,
  ProviderVerificationEvidence,
} from './provider-contract'
import { validateAgainstSchema, type JsonSchemaLike } from './provider-json-schema'

export function processImage(identity: AppIdentity): string {
  return (identity.processName ?? '').trim().split(/[\\/]/).at(-1)?.toLowerCase().replace(/\.exe$/, '') ?? ''
}

export function describeAction(
  actionId: string, mcpToolName: string, sideEffect: 'read' | 'write',
  properties: NonNullable<JsonSchemaLike['properties']> = {},
): ActionDescriptor {
  return {
    actionId, mcpToolName, sideEffect,
    inputSchema: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false },
    resultSchema: { type: 'object' },
    interactionPolicy: 'background_only',
    retryClass: sideEffect === 'read' ? 'idempotent' : 'never_retry',
    supportsProgress: false, supportsCancellation: false, supportsUndo: false,
  }
}

export function planAction(
  descriptor: ActionDescriptor | undefined,
  request: ProviderActionRequest,
  mapInput?: (input: ProviderActionRequest['input']) => Readonly<Record<string, unknown>> | string,
): ProviderActionResult {
  if (!descriptor) return { effect: 'unsupported', mcpToolName: '', detail: 'Action is not offered by this provider.', warnings: [] }
  const violation = validateAgainstSchema(descriptor.inputSchema, request.input)[0]
  const refusal = violation ? `${violation.path} ${violation.problem}` :
    request.interactionPolicy !== descriptor.interactionPolicy ? 'interaction policy is unsupported' : undefined
  const mcpInput = refusal ? refusal : (mapInput ? mapInput(request.input) : request.input)
  if (typeof mcpInput === 'string') {
    return { effect: 'refused', mcpToolName: descriptor.mcpToolName, detail: `input rejected: ${mcpInput}`, warnings: [] }
  }
  return {
    effect: 'unknown_outcome', mcpToolName: descriptor.mcpToolName, mcpInput,
    detail: 'Pinned MCP call prepared for the existing tool approval path.',
    warnings: [],
  }
}

export function machineEvidence(
  verifier: string, predicate: string, confirmation?: string,
): ProviderVerificationEvidence {
  return { verifier, predicate, observed: confirmation ?? 'Insufficient post-state evidence; effect stays unknown' }
}
