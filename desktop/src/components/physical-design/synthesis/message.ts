// Project one finished chat row into the request it recorded and the summary
// it returned. The transcript keeps the original row; callers replace nothing
// unless both sides read cleanly, so damaged output stays inspectable as-is.
import type { ToolMessage } from '../../chat/types'
import { record } from '../body-result-call'
import { chainCall } from './call'
import { readChainInput } from './input'
import { readChainResult } from './result'
import type { ChainInput, ChainResult } from './types'

export interface ChainMessage {
  input: ChainInput
  result: ChainResult
}

// Arrays stay ordered: attempts and probes list distinct facts, not sets.
function sameSummary(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length
      && a.every((item, index) => sameSummary(item, b[index]))
  }
  if (!record(a) || !record(b)) return false
  const keys = Object.keys(a)
  return keys.length === Object.keys(b).length
    && keys.every(key => Object.hasOwn(b, key) && sameSummary(a[key], b[key]))
}

// Text and structured copies of one receipt may serialise their keys in a
// different order. Any real disagreement, or an unreadable duplicate, leaves
// the row on the raw path instead of picking a preferred copy.
function outputs(message: ToolMessage): unknown[] | undefined {
  if (message.outputText !== undefined && typeof message.outputText !== 'string') return
  if (message.outputContent !== undefined && !Array.isArray(message.outputContent)) return

  const found: unknown[] = []
  const texts = new Set<string>()
  if (message.outputText?.trim()) texts.add(message.outputText)
  for (const block of message.outputContent ?? []) {
    if (!record(block)) return
    if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) texts.add(block.text)
    // Structured content without the synthesis scope is unrelated metadata;
    // a scope match must still pass the receipt reader below.
    if (block.type === 'structured' && record(block.value) && block.value.scope === 'simulation') {
      found.push(block.value)
    }
  }
  for (const text of texts) {
    try {
      found.push(JSON.parse(text))
    } catch {
      // Partial JSON is not a receipt, even when the row completed.
      return
    }
  }
  return found
}

/**
 * Read one finished synthesis row. `summary` is display copy and is never
 * parsed: only the recorded arguments and output can restore the request.
 */
export function readChainMessage(message: ToolMessage): ChainMessage | undefined {
  if (message.status !== 'done' || message.outputError || message.truncated) return
  const call = chainCall(message.tool, message.input)
  if (!call) return
  const input = readChainInput(call.args, 'chat')
  if (!input.ok) return

  const found = outputs(message)
  if (!found?.length) return
  const [first, ...rest] = found
  const result = readChainResult(first, input.value)
  if (!result) return
  // Agreement is judged on the checked summary. The opaque model payload is
  // never displayed, so a difference there cannot change what the report reads.
  for (const other of rest) {
    const alternate = readChainResult(other, input.value)
    if (!alternate || !sameSummary(result, alternate)) return
  }
  return { input: input.value, result }
}
