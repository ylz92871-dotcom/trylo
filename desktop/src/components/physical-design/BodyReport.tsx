import { useState } from 'react'
import { ChevronRight, CircleCheck, CircleHelp, CircleX } from 'lucide-react'
import { choiceLabel, designLabel, measure, outcome, rejectionLabel } from './report-format'
import { AttemptDetails } from './report-attempt'
import { SeriesReport } from './report-series'
import { RevisionReport } from './RevisionReport'
import type { EpisodeResult, SeriesResult } from './types'

interface TrackSelection {
  selectedId?: string
  onSelect?: (id: string) => void
}

const icons = { pass: CircleCheck, fail: CircleX, unknown: CircleHelp }

function EpisodeReport({ result, selectedId, onSelect }: TrackSelection & { result: EpisodeResult }) {
  const [expanded, setExpanded] = useState<string>()
  const { attempts, search, verdict } = result
  const Icon = icons[verdict]
  const last = attempts.at(-1)
  const hold = measure(last?.metrics.hold_ms, 'ms')
  const margin = measure(last?.metrics.min_margin_mm, 'mm')
  const blocked = search?.feasible_count === 0
    ? Object.keys(search.rejected).map(rejectionLabel)
    : []
  const success = attempts.length > 1 ? `第 ${attempts.length} 次通过` : '搬运完成'
  const status = verdict === 'pass' ? success : verdict === 'unknown' ? '无法判定' : '搬运未完成'
  const detail = verdict === 'pass'
    ? [hold && `稳定停留 ${hold}`, margin && `最小边距 ${margin}`].filter(Boolean).join(' · ')
    : outcome(result)

  return (
    <>
      <div className="physical-report__heading">
        <strong className="physical-report__outcome" data-verdict={verdict}>
          <Icon size={15} aria-hidden />
          {status}
        </strong>
        {detail && detail !== status && <span>{detail}</span>}
      </div>
      {!attempts.length && <div className="physical-report__empty">{blocked.join(' · ') || '本次未执行搬运。'}</div>}
      {result.resilience && !onSelect && <RevisionReport report={result.resilience} />}
      {attempts.map((item, index) => {
        const open = item.id === expanded
        const selected = selectedId === item.id
        const toggle = () => setExpanded(open ? undefined : item.id)
        const chevron = <ChevronRight size={14} aria-hidden />
        return (
          <div className="physical-report__item" key={item.id}>
            <div className="physical-report__track" data-selected={selected}>
              <button
                className="physical-report__row"
                type="button"
                aria-pressed={onSelect ? selected : undefined}
                aria-expanded={onSelect ? undefined : open}
                onClick={onSelect ? () => onSelect(item.id) : toggle}
              >
                <span className="physical-report__index">{String(index + 1).padStart(2, '0')}</span>
                <strong>{designLabel(item, attempts[index - 1]?.body)}</strong>
                <span className="physical-report__choice">{choiceLabel(item.choice)}</span>
                <span className="physical-report__outcome" data-verdict={item.verdict}>{outcome(item)}</span>
                {!onSelect && chevron}
              </button>
              {onSelect && (
                <button
                  type="button"
                  className="physical-report__more"
                  aria-label={`第 ${index + 1} 次尝试详情`}
                  aria-expanded={open}
                  onClick={toggle}
                >
                  {chevron}
                </button>
              )}
            </div>
            {open && <AttemptDetails item={item} />}
          </div>
        )
      })}
    </>
  )
}

export function BodyReport({ result, ...selection }: TrackSelection & { result: EpisodeResult | SeriesResult }) {
  return (
    <div role="group" className="physical-report" aria-label="仿真结果">
      {'episodes' in result
        ? <SeriesReport key={result.episodes.at(-1)?.attempts.at(-1)?.id} result={result} />
        : <EpisodeReport key={result.attempts.at(-1)?.id} result={result} {...selection} />}
    </div>
  )
}
