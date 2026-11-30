import { runCliCommand, type CliCommandInput } from '../host-adapter/cli-command'
import type { ProductSurface } from './types'

type Context = { readonly conversationId: string; readonly surface: ProductSurface }
export type EditBaseline = { readonly originId: string; readonly generation: string; readonly before: string }
export type SentPolicy = { readonly receiptId: string; readonly generation: string; readonly instructions: readonly string[];
  readonly turnId: string; readonly attemptId: string }
export type PolicyAction =
  | { readonly action: 'begin'; readonly path: string }
  | ({ readonly action: 'commit'; readonly path: string } & EditBaseline)
  | { readonly action: 'receipt' }
  | { readonly action: 'retract'; readonly receiptId: string; readonly generation: string }

type Result =
  | ({ readonly status: 'ready' } & EditBaseline)
  | ({ readonly status: 'sent' } & SentPolicy)
  | { readonly status: 'none' | 'recorded' | 'retracted' }
  | { readonly status: 'unavailable'; readonly reason: string }

export type CliPolicyClient = (action: PolicyAction, signal?: AbortSignal) => Promise<Result>

export function createCliPolicyClient(runtime: Pick<CliCommandInput, 'process' | 'cliPath' | 'cwd' | 'nodeProgram'>, context: Context): CliPolicyClient {
  return async (action, signal) => {
    const result = await runCliCommand({ ...runtime, signal, args: ['memory', 'artifact-edit', '--json'], stdin: JSON.stringify({ ...context, ...action }) })
    if (!result.ok) return { status: 'unavailable', reason: result.reason }

    try {
      const value: unknown = JSON.parse(result.stdout)
      if (value === null || typeof value !== 'object' || !('status' in value)) return { status: 'unavailable', reason: 'invalid_receipt' }
      const row = Object.fromEntries(Object.entries(value))
      switch (row.status) {
        case 'ready':
          if (typeof row.originId === 'string' && typeof row.generation === 'string' && typeof row.before === 'string') return {
            status: 'ready', originId: row.originId, generation: row.generation, before: row.before,
          }
          break
        case 'sent':
          if (typeof row.receiptId === 'string' && typeof row.generation === 'string' && typeof row.turnId === 'string'
            && typeof row.attemptId === 'string' && Array.isArray(row.instructions)
            && row.instructions.every((item: unknown) => typeof item === 'string')) return {
            status: 'sent', receiptId: row.receiptId, generation: row.generation, instructions: row.instructions,
            turnId: row.turnId, attemptId: row.attemptId,
          }
          break
        case 'unavailable':
          if (typeof row.reason === 'string') return { status: 'unavailable', reason: row.reason }
          break
        case 'none':
        case 'recorded':
        case 'retracted':
          return { status: row.status }
      }
    } catch {
      return { status: 'unavailable', reason: 'invalid_receipt' }
    }
    return { status: 'unavailable', reason: 'invalid_receipt' }
  }
}
