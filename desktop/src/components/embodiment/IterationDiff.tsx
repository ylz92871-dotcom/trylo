/**
 * Iteration lineage for a Trylo closed-loop run.
 *
 * The manifest supplies the run order, each round's hypothesis, change,
 * verdict and key metric. Failure/warning events come from the recorded replay
 * (`sparseEvents`) rather than from a second scoring system: a round without
 * recorded events says so instead of inventing evidence.
 *
 * Selecting a round changes `activeRunId`; the secondary action changes
 * `compareRunId`. Evidence buttons only ask the session owner to switch and
 * seek, so the single clock remains owned outside this view.
 */
import { useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import type {
  EmbodimentVerdict,
  IterationDiffView,
  IterationSummaryRow,
  ReplayEventV1,
} from './types'

const NARROW_WIDTH = 560

const VERDICT_LABEL: Record<EmbodimentVerdict, string> = {
  pass: '通过',
  fail: '未通过',
  unknown: '无法判定',
}

const SEVERITY_LABEL: Record<ReplayEventV1['severity'], string> = {
  info: '信息',
  warn: '警告',
  fail: '失败',
  pass: '通过',
}

export interface IterationDiffProps {
  view: IterationDiffView
  activeRunId: string
  compareRunId?: string
  /** Select the round whose frames the single clock should follow. */
  onSelectRun: (runId: string) => void
  /** Set or clear the ghost/compare round; omit to hide the compare action. */
  onCompareRun?: (runId: string | undefined) => void
  /** Sparse replay events per run, used as the only evidence bookmarks. */
  eventsByRun?: Readonly<Record<string, readonly ReplayEventV1[]>>
  /** Switch run and seek in one session-owner call; falls back to selection. */
  onOpenEvidence?: (runId: string, frameIndex: number, tS: number) => void
  width?: number
  className?: string
}

interface Metric {
  value: number
  unit: string
}

function metricOf(text: string | undefined): Metric | undefined {
  if (text === undefined) return undefined
  const match = /[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/.exec(text)
  if (match === null || match.index === undefined) return undefined
  const value = Number(match[0])
  if (!Number.isFinite(value)) return undefined
  const unit = text.slice(match.index + match[0].length).trim()
  return unit.length <= 12 ? { value, unit } : undefined
}

function deltaText(current: string | undefined, previous: string | undefined): string | undefined {
  const now = metricOf(current)
  const before = metricOf(previous)
  if (now === undefined || before === undefined || now.unit !== before.unit) return undefined
  const delta = now.value - before.value
  if (!Number.isFinite(delta)) return undefined
  const magnitude = Math.abs(delta)
  const digits = magnitude >= 100 ? 1 : magnitude >= 1 ? 2 : 3
  const text = delta.toFixed(digits)
  const normalized = text === '-0.00' ? '0.00' : text
  return `Δ ${delta > 0 ? '+' : ''}${normalized}${now.unit === '' ? '' : ` ${now.unit}`}`
}

function useElementWidth(ref: RefObject<HTMLElement>): number {
  const [width, setWidth] = useState(0)
  useEffect(() => {
    const element = ref.current
    if (element === null) return
    const measure = (): void => {
      const next = element.getBoundingClientRect().width
      setWidth((current) => (Math.abs(current - next) > 0.5 ? next : current))
    }
    measure()
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure)
      return () => window.removeEventListener('resize', measure)
    }
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0]
      if (entry !== undefined) setWidth(entry.contentRect.width)
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [ref])
  return width
}

function evidenceFor(
  events: readonly ReplayEventV1[] | undefined,
): readonly ReplayEventV1[] {
  if (events === undefined) return []
  return events.filter(
    (event) => event.severity === 'fail' || event.severity === 'warn',
  )
}

function rowMap(view: IterationDiffView): ReadonlyMap<string, IterationSummaryRow> {
  return new Map(view.summaryRows.map((row) => [row.runId, row]))
}

export const EMBODIMENT_ITERATION_CSS = `
.embodiment-iteration{container-type:inline-size;container-name:embodiment-iteration;display:flex;flex-direction:column;gap:var(--space-3);min-width:0;color:var(--fg);font-family:var(--font-body)}
.embodiment-iteration__head{display:flex;flex-wrap:wrap;align-items:baseline;justify-content:space-between;gap:var(--space-1) var(--space-2);min-width:0}
.embodiment-iteration__title{margin:0;overflow:hidden;color:var(--fg);font-size:var(--text-md);font-weight:600;text-overflow:ellipsis;white-space:nowrap}
.embodiment-iteration__meta{color:var(--fg-muted);font-size:var(--text-xs);white-space:nowrap}
.embodiment-iteration__list{display:flex;flex-direction:column;gap:var(--space-2);margin:0;padding:0;list-style:none;min-width:0}
.embodiment-iteration__item{display:flex;flex-direction:column;gap:var(--space-1);min-width:0}
.embodiment-iteration__connector{display:flex;align-items:center;gap:var(--space-1);color:var(--fg-muted);font-size:10px;white-space:nowrap}
.embodiment-iteration__connector::before{content:'';width:1px;height:12px;margin-inline-start:var(--space-3);background:var(--border-strong)}
.embodiment-iteration__card{display:grid;grid-template-columns:minmax(0,1fr) auto;grid-template-areas:'main actions' 'evidence evidence';gap:var(--space-1) var(--space-2);min-width:0;padding:var(--space-3);border:1px solid var(--border);border-radius:var(--radius-md);background:var(--surface-card)}
.embodiment-iteration__card[data-active='true']{border-color:var(--brand-edge);box-shadow:inset 3px 0 0 var(--brand)}
.embodiment-iteration__card[data-compare='true']{border-style:dashed;border-color:var(--link-edge)}
.embodiment-iteration__select{grid-area:main;display:flex;flex-direction:column;align-items:flex-start;gap:2px;min-width:0;padding:0;border:0;background:transparent;color:var(--fg);font:inherit;text-align:start;cursor:pointer}
.embodiment-iteration__select:focus-visible,.embodiment-iteration__action:focus-visible,.embodiment-iteration__evidence:focus-visible{outline:2px solid var(--focus-ring);outline-offset:2px}
.embodiment-iteration__select:disabled{cursor:default}
.embodiment-iteration__top{display:flex;flex-wrap:wrap;align-items:center;gap:var(--space-1);min-width:0}
.embodiment-iteration__round{color:var(--fg-muted);font-family:var(--font-mono);font-size:10px;white-space:nowrap}
.embodiment-iteration__flag{padding:0 var(--space-1);border:1px solid var(--border-strong);border-radius:var(--radius-xs);color:var(--fg-muted);font-size:10px;white-space:nowrap}
.embodiment-iteration__flag[data-role='active']{border-color:var(--brand-edge);color:var(--brand)}
.embodiment-iteration__flag[data-role='compare']{border-color:var(--link-edge);color:var(--link)}
.embodiment-iteration__verdict{padding:0 var(--space-1);border-radius:var(--radius-xs);font-size:10px;white-space:nowrap}
.embodiment-iteration__verdict[data-verdict='pass']{background:var(--success-soft);color:var(--success)}
.embodiment-iteration__verdict[data-verdict='fail']{background:var(--danger-soft);color:var(--danger)}
.embodiment-iteration__verdict[data-verdict='unknown']{background:var(--warning-soft);color:var(--warning)}
.embodiment-iteration__hypothesis{overflow:hidden;font-size:var(--text-sm);font-weight:600;text-overflow:ellipsis;white-space:nowrap;max-width:100%}
.embodiment-iteration__change{overflow:hidden;color:var(--fg-muted);font-size:var(--text-xs);text-overflow:ellipsis;white-space:nowrap;max-width:100%}
.embodiment-iteration__metric{display:flex;flex-wrap:wrap;align-items:baseline;gap:var(--space-1);min-width:0;color:var(--fg);font-family:var(--font-mono);font-size:10px;white-space:nowrap}
.embodiment-iteration__delta{color:var(--success);font-style:normal}
.embodiment-iteration__actions{grid-area:actions;display:flex;flex-wrap:wrap;align-items:flex-start;gap:var(--space-1);min-width:0}
.embodiment-iteration__action{min-height:24px;padding:0 var(--space-2);border:1px solid var(--border);border-radius:var(--radius-sm);background:var(--bg-elevated);color:var(--fg);font:inherit;font-size:10px;white-space:nowrap;cursor:pointer}
.embodiment-iteration__action[aria-pressed='true']{border-color:var(--link-edge);color:var(--link)}
.embodiment-iteration__evidence-list{grid-area:evidence;display:flex;flex-wrap:wrap;gap:2px var(--space-1);margin:0;padding:0;list-style:none;min-width:0}
.embodiment-iteration__evidence{display:inline-flex;align-items:center;gap:var(--space-1);max-width:100%;min-height:24px;padding:0 var(--space-2);border:1px solid var(--border);border-radius:var(--radius-sm);background:var(--bg-elevated);color:var(--fg);font:inherit;font-size:10px;white-space:nowrap;cursor:pointer;overflow:hidden;text-overflow:ellipsis}
.embodiment-iteration__evidence[data-severity='fail']{border-color:var(--danger);color:var(--danger)}
.embodiment-iteration__evidence[data-severity='warn']{border-color:var(--warning);color:var(--warning)}
.embodiment-iteration__evidence-label{overflow:hidden;text-overflow:ellipsis}
.embodiment-iteration__evidence-time{color:var(--fg-muted);font-family:var(--font-mono)}
.embodiment-iteration__none{color:var(--fg-muted);font-size:10px;white-space:nowrap}
.embodiment-iteration__hint{margin:0;color:var(--fg-muted);font-size:var(--text-xs);line-height:var(--leading-snug)}
.embodiment-iteration[data-narrow='true'] .embodiment-iteration__card{grid-template-columns:minmax(0,1fr);grid-template-areas:'main' 'actions' 'evidence';padding:var(--space-2);gap:var(--space-1)}
.embodiment-iteration[data-narrow='true'] .embodiment-iteration__hypothesis,.embodiment-iteration[data-narrow='true'] .embodiment-iteration__change{font-size:var(--text-xs)}
@container embodiment-iteration (max-width:560px){.embodiment-iteration__card{grid-template-columns:minmax(0,1fr);grid-template-areas:'main' 'actions' 'evidence';padding:var(--space-2);gap:var(--space-1)}.embodiment-iteration__hypothesis,.embodiment-iteration__change{font-size:var(--text-xs)}}
@media (prefers-reduced-motion:reduce){.embodiment-iteration *{transition:none;animation:none}}
`

export function IterationDiff({
  view,
  activeRunId,
  compareRunId,
  onSelectRun,
  onCompareRun,
  eventsByRun,
  onOpenEvidence,
  width,
  className,
}: IterationDiffProps) {
  const rootRef = useRef<HTMLElement>(null)
  const measured = useElementWidth(rootRef)
  const available = width !== undefined ? width : measured
  const narrow = available > 0 && available < NARROW_WIDTH
  const rows = useMemo(() => rowMap(view), [view])
  const evidence = useMemo(
    () =>
      Object.fromEntries(
        view.runIds.map((runId) => [runId, evidenceFor(eventsByRun?.[runId])]),
      ) as Record<string, readonly ReplayEventV1[]>,
    [view.runIds, eventsByRun],
  )

  return (
    <section
      ref={rootRef}
      className={`embodiment-iteration${className ? ` ${className}` : ''}`}
      data-view-id={view.id}
      data-narrow={narrow ? 'true' : 'false'}
      aria-label={`${view.title} 迭代谱系`}
    >
      <style data-embodiment-iteration="">{EMBODIMENT_ITERATION_CSS}</style>
      <header className="embodiment-iteration__head">
        <h2 className="embodiment-iteration__title" title={view.title}>{view.title}</h2>
        <span className="embodiment-iteration__meta">{view.runIds.length} 轮 · 当前 {activeRunId}{compareRunId ? ` · 对比 ${compareRunId}` : ''}</span>
      </header>
      <ol className="embodiment-iteration__list" aria-label="迭代谱系">
        {view.runIds.map((runId, order) => {
          const row = rows.get(runId)
          const active = runId === activeRunId
          const compared = runId === compareRunId
          const previousRow = order > 0 ? rows.get(view.runIds[order - 1] ?? '') : undefined
          const delta = deltaText(row?.keyMetric, previousRow?.keyMetric)
          const events = evidence[runId] ?? []
          return (
            <li className="embodiment-iteration__item" data-run-id={runId} data-active={active ? 'true' : 'false'} data-compare={compared ? 'true' : 'false'} key={runId}>
              {order > 0 && <span className="embodiment-iteration__connector" aria-hidden>第 {order + 1} 轮</span>}
              <article className="embodiment-iteration__card" data-active={active ? 'true' : 'false'} data-compare={compared ? 'true' : 'false'}>
                <button
                  type="button"
                  className="embodiment-iteration__select"
                  aria-pressed={active}
                  aria-label={`设为当前轮次 ${runId}`}
                  onClick={() => onSelectRun(runId)}
                  data-testid={`iteration-select-${order}`}
                >
                  <span className="embodiment-iteration__top">
                    <span className="embodiment-iteration__round">第 {order + 1} 轮 · {runId}</span>
                    {active && <span className="embodiment-iteration__flag" data-role="active">当前</span>}
                    {compared && <span className="embodiment-iteration__flag" data-role="compare">对比</span>}
                    {row !== undefined && (
                      <span className="embodiment-iteration__verdict" data-verdict={row.verdict}>
                        {VERDICT_LABEL[row.verdict]}
                      </span>
                    )}
                  </span>
                  <strong className="embodiment-iteration__hypothesis" title={row?.hypothesis}>
                    {row === undefined ? '清单未提供本轮假设' : row.hypothesis}
                  </strong>
                  <span className="embodiment-iteration__change" title={row?.change}>
                    改版：{row === undefined ? '清单未提供本轮改版' : row.change}
                  </span>
                  <span className="embodiment-iteration__metric">
                    {row === undefined ? '指标：—' : `指标：${row.keyMetric}`}
                    {delta !== undefined && <em className="embodiment-iteration__delta" data-testid={`iteration-delta-${order}`}>{delta}</em>}
                  </span>
                </button>
                <div className="embodiment-iteration__actions">
                  {onCompareRun !== undefined && view.runIds.length > 1 && (
                    <button
                      type="button"
                      className="embodiment-iteration__action"
                      aria-pressed={compared}
                      onClick={() => onCompareRun(compared ? undefined : runId)}
                      data-testid={`iteration-compare-${order}`}
                    >
                      {compared ? '取消对比' : '设为对比'}
                    </button>
                  )}
                </div>
                <ul className="embodiment-iteration__evidence-list" aria-label={`第 ${order + 1} 轮证据书签`}>
                  {events.length > 0
                    ? events.map((event, index) => (
                        <li key={`${event.frame}-${index}`}>
                          <button
                            type="button"
                            className="embodiment-iteration__evidence"
                            data-severity={event.severity}
                            title={event.label}
                            data-testid={`iteration-evidence-${order}-${index}`}
                            onClick={() => {
                              if (onOpenEvidence !== undefined) onOpenEvidence(runId, event.frame, event.tS)
                              else onSelectRun(runId)
                            }}
                          >
                            <span>{SEVERITY_LABEL[event.severity]}</span>
                            <span className="embodiment-iteration__evidence-label">{event.label}</span>
                            <span className="embodiment-iteration__evidence-time">{event.tS.toFixed(3)} s</span>
                          </button>
                        </li>
                      ))
                    : (
                        <li className="embodiment-iteration__none">
                          {eventsByRun === undefined
                            ? '事件回放尚未载入，无法列出证据书签'
                            : '本轮记录中没有失败或警告事件'}
                        </li>
                      )}
                </ul>
              </article>
            </li>
          )
        })}
      </ol>
      <p className="embodiment-iteration__hint">
        当前轮次决定单时钟读取的回放；对比轮次用于曲线与三维幽灵叠加。证据书签只来自该轮真实记录的失败/警告事件。
      </p>
    </section>
  )
}
