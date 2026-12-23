// Compact transcript evidence for one synthesized-body receipt. The card only
// projects a finished row that already passed readChainMessage; it never runs
// the request itself and never touches the recorded MJCF payload.
import { useMemo } from 'react'
import { PanelRightOpen } from 'lucide-react'
import type { ChatMessage, ToolMessage } from '../../chat/types'
import { attemptWording, chainDiagnosis } from './diagnostics'
import { chainCall } from './call'
import { readChainMessage } from './message'
import type { ChainAttempt, ChainInput, ChainResult, ChainSeed } from './types'

export interface ChainCard {
  input: ChainInput
  result: ChainResult
  verdict: string
  attempts: string
  structure: string
  failure: string
}

interface ChainMessageProps {
  message: ToolMessage
  // Supplied by the shared preview wiring once the context accepts a
  // synthesis seed. Without a host the evidence stays readable but inert.
  open?: ((seed: ChainSeed) => void) | null
}

function amount(value: number): string {
  const rounded = Number(value.toPrecision(4))
  return String(Object.is(rounded, -0) ? 0 : rounded)
}

function assemblyText(assembly: ChainAttempt['assembly']): string {
  const parts = [
    assembly.links_mm.length
      ? `${assembly.links_mm.length} 杆 ${assembly.links_mm.map(amount).join(' + ')} mm`
      : '无杆',
  ]
  if (assembly.stroke_mm > 0) parts.push(`伸缩 ${amount(assembly.stroke_mm)} mm`)
  return parts.join(' · ')
}

// Only selected_id may call an attempt "selected". A failed search keeps its
// last attempt as evidence but is never described as the chosen structure.
function chosen(result: ChainResult): ChainAttempt | undefined {
  if (!result.selected_id) return
  return result.attempts.find(attempt => attempt.id === result.selected_id)
}

function structureText(result: ChainResult): string {
  const selected = chosen(result)
  if (selected) return `选用 ${assemblyText(selected.assembly)}`
  const last = result.attempts[result.attempts.length - 1]
  return last ? `未选出 · 最后尝试 ${assemblyText(last.assembly)}` : '未选出 · 无尝试'
}

// The last non-passing attempt is the concrete failure behind a later success
// or an exhausted search. Without one, the result-level reason is the basis.
function failureText(result: ChainResult): string {
  for (let index = result.attempts.length - 1; index >= 0; index -= 1) {
    const attempt = result.attempts[index]
    if (!attempt || attempt.verdict === 'pass') continue
    return `失败依据：第 ${index + 1} 次 ${attemptWording(attempt).title}（${attempt.reason}）`
  }
  if (result.verdict === 'pass') return '无失败尝试'
  return `失败依据：${chainDiagnosis(result).title}（${result.reason}）`
}

function verdictText(result: ChainResult): string {
  if (result.verdict === 'pass') return '通过'
  return result.verdict === 'unknown' ? '无法判定' : '未通过'
}

/** Pure projection used by the card and by the recorded-case crosscheck. */
export function readChainCard(message: ToolMessage): ChainCard | undefined {
  const read = readChainMessage(message)
  if (!read) return
  return {
    input: read.input,
    result: read.result,
    verdict: verdictText(read.result),
    attempts: read.result.attempts.length
      ? `${read.result.attempts.length} 次尝试`
      : '未产生尝试',
    structure: structureText(read.result),
    failure: failureText(read.result),
  }
}

/**
 * Select the rows this card owns. Only the exact synthesis tool identity
 * qualifies, and a repeated row id keeps its latest copy so a streamed update
 * or a collapsed-history replay cannot stack two cards.
 */
export function chainMessages(entries: readonly ChatMessage[]): ToolMessage[] {
  const found: ToolMessage[] = []
  const indexById = new Map<string, number>()
  for (const entry of entries) {
    if (entry.kind !== 'tool' || !chainCall(entry.tool, entry.input)) continue
    const existing = indexById.get(entry.id)
    if (existing === undefined) {
      indexById.set(entry.id, found.length)
      found.push(entry)
    } else {
      found[existing] = entry
    }
  }
  return found
}

export function ChainMessage({ message, open }: ChainMessageProps) {
  const card = useMemo(() => readChainCard(message), [message])
  // Keep one seed object per card so a repeated click on the same result keeps
  // the live panel instead of remounting it through a new synthesis target.
  const seed = useMemo(() => card && {
    input: card.input,
    recorded: card.result,
  }, [card])
  if (!card || !seed) return null

  return (
    <section className="physical-chat" aria-label="身体合成结果">
      <div className="physical-chat__title">
        <strong>身体合成</strong>
        <span>
          {card.verdict} · {card.attempts}
        </span>
      </div>
      <div className="physical-chat__actions">
        <span>{card.structure}</span>
        <span>{card.failure}</span>
      </div>
      {open && (
        <div className="physical-chat__actions">
          <button
            className="physical-launch"
            type="button"
            onClick={() => open(seed)}
          >
            <PanelRightOpen size={15} aria-hidden />
            打开合成预览
          </button>
        </div>
      )}
    </section>
  )
}
