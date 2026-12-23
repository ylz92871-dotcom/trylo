import { useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { ChevronLeft, ChevronRight, MoreHorizontal } from 'lucide-react'
import { ContextWindowFields } from '../app-shell/ContextWindowFields'
import type { ModelContextPreference } from '../../settings/context-window'
import { amdReasoningLabel } from '../../settings/model-reasoning'
import {
  parseReasoningEffort,
  REASONING_LABELS,
  type ReasoningEffort,
} from '../../settings/reasoning-effort'
import type { ModelRunPreferenceChange } from '../../settings/model-run-preferences'
import type { SubagentMode } from '../../settings/subagent-mode'

export interface ComposerModelOptionsProps {
  readonly model: string
  readonly poolModel?: string
  readonly effort: ReasoningEffort | undefined
  readonly reasoning: { readonly levels: readonly ReasoningEffort[]; readonly hint: string }
  readonly context: ModelContextPreference
  readonly serverCapacity?: number
  readonly capacityEditable: boolean
  readonly subagentMode: SubagentMode
  readonly onChange: (change: ModelRunPreferenceChange) => void
}

type RunLabels = Pick<ComposerModelOptionsProps, 'effort' | 'poolModel' | 'subagentMode'>

// Prefer the three everyday choices. The exact provider list stays in Advanced.
const QUICK_ORDER: readonly ReasoningEffort[] = [
  'low', 'medium', 'high', 'xhigh', 'max', 'minimal', 'none',
]

function effortLabel(effort: ReasoningEffort | undefined, poolModel?: string): string {
  if (effort === undefined) return '默认'
  return poolModel ? amdReasoningLabel(poolModel, effort) : REASONING_LABELS[effort]
}

export function composerRunLabel({ effort, poolModel, subagentMode }: RunLabels): string {
  return subagentMode === 'automatic' ? 'Ultra' : effortLabel(effort, poolModel)
}

interface RunPanelProps extends ComposerModelOptionsProps {
  readonly panelId: string
  readonly anchorRef: RefObject<HTMLButtonElement>
  readonly onClose: () => void
  readonly onChooseModel: () => void
}

export function ComposerModelOptions(props: RunPanelProps): JSX.Element {
  const { anchorRef, onClose } = props
  const panel = useRef<HTMLDivElement>(null)
  const dial = useRef<HTMLInputElement>(null)
  const back = useRef<HTMLButtonElement>(null)
  const [view, setView] = useState<'quick' | 'advanced'>('quick')
  // A less common saved choice gets a stop for this opening, so moving the
  // thumb does not change the scale underneath it.
  const [extraEffort, setExtraEffort] = useState(props.effort)
  const [error, setError] = useState<string | null>(null)
  const ultra = props.subagentMode === 'automatic'
  const label = (level: ReasoningEffort | undefined) => effortLabel(level, props.poolModel)
  const currentLabel = composerRunLabel(props)
  const unsupported = props.effort !== undefined && !props.reasoning.levels.includes(props.effort)
  const featured = QUICK_ORDER.filter(level => props.reasoning.levels.includes(level)).slice(0, 3)
  const ordinaryStops = [
    undefined,
    ...props.reasoning.levels.filter(level => featured.includes(level) || level === extraEffort),
  ]
  const last = ordinaryStops.length
  const selected = ultra ? last : Math.max(0, ordinaryStops.indexOf(props.effort))
  const selectionText = unsupported && !ultra ? '请选择档位' : currentLabel

  useLayoutEffect(() => {
    if (!anchorRef.current || !panel.current) return
    const anchor = anchorRef.current
    const dialog = panel.current
    const place = () => {
      const { top, bottom, right } = anchor.getBoundingClientRect()
      const inset = 12
      const gap = 8
      const above = top - inset - gap
      const below = window.innerHeight - bottom - inset - gap
      const down = below > above
      Object.assign(dialog.style, {
        left: `${Math.max(inset, Math.min(right - dialog.offsetWidth, window.innerWidth - dialog.offsetWidth - inset))}px`,
        top: down ? `${bottom + gap}px` : 'auto',
        bottom: down ? 'auto' : `${window.innerHeight - top + gap}px`,
        maxHeight: `${Math.max(0, down ? below : above)}px`,
      })
    }
    const closeOutside = (event: PointerEvent) => {
      if (event.target instanceof Node && !anchor.contains(event.target) && !dialog.contains(event.target))
        onClose()
    }
    place()
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    document.addEventListener('pointerdown', closeOutside)
    return () => {
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place, true)
      document.removeEventListener('pointerdown', closeOutside)
    }
  }, [anchorRef, onClose])

  useLayoutEffect(() => {
    if (view === 'quick') dial.current?.focus({ preventScroll: true })
    if (view === 'advanced') back.current?.focus({ preventScroll: true })
  }, [view])

  const change = (preference: ModelRunPreferenceChange) => {
    try {
      props.onChange(preference)
      setError(null)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '保存失败，请重试。')
    }
  }

  const returnToScale = () => {
    setExtraEffort(props.effort)
    setView('quick')
  }

  const selectPreset = (index: number) => {
    if (index === last) {
      change({ kind: 'subagent', mode: 'automatic' })
      return
    }
    change({ kind: 'reasoning', effort: ordinaryStops[index], subagentMode: 'on_request' })
  }

  return createPortal(
      <div id={props.panelId} ref={panel} className="composer-model-options" role="dialog"
        data-mode={ultra ? 'ultra' : 'ordinary'}
        aria-label="模型运行选项" onKeyDown={event => {
          if (event.key !== 'Escape') return
          event.stopPropagation()
          if (view === 'advanced') {
            returnToScale()
            return
          }
          onClose()
          anchorRef.current?.focus()
        }}>
        {view === 'quick' ? (
          <>
            <header className="composer-model-options__heading composer-model-options__heading--quick">
              <div className="composer-model-options__identity">
                <strong className="composer-model-options__selection" title={ultra ? '优先委派子智能体' : undefined}>
                  {selectionText}
                </strong>
                <button type="button" className="composer-model-options__model-link"
                  aria-label={'切换模型，' + (props.model || '默认模型')} onClick={props.onChooseModel}>
                  <span title={props.model}>{props.model || '默认模型'}</span>
                  <ChevronRight size={12} aria-hidden="true" />
                </button>
              </div>
              <button type="button" className="composer-model-options__more"
                aria-label="高级设置" title="高级设置" onClick={() => setView('advanced')}>
                <MoreHorizontal size={16} aria-hidden="true" />
              </button>
            </header>
            <div className="composer-model-options__scale" style={{
              '--reasoning-progress': `${selected / last * 100}%`,
            } as CSSProperties}>
              <div className="composer-model-options__rail" aria-hidden="true">
                {Array.from({ length: last + 1 }, (_, index) => (
                  <span className="composer-model-options__tick" key={index} />
                ))}
              </div>
              <input ref={dial} className="composer-model-options__range" type="range"
                title="末档 Ultra 优先委派子智能体"
                min={0} max={last} step={1} value={selected} aria-label="运行档位"
                aria-valuetext={ultra ? 'Ultra，优先委派子智能体' : selectionText}
                onChange={event => selectPreset(event.currentTarget.valueAsNumber)} />
            </div>

          </>
        ) : (
          <>
            <header className="composer-model-options__heading">
              <button ref={back} type="button" className="composer-model-options__nav"
                aria-label="返回运行档位" onClick={returnToScale}>
                <ChevronLeft size={13} aria-hidden="true" /> 返回
              </button>
              <span className="composer-model-options__model" title={props.model}>{props.model}</span>
            </header>
            <label className="settings-modal__field">
              <span className="settings-modal__label">推理强度</span>
              <select className="settings-modal__input" value={props.effort ?? ''}
                title={props.reasoning.hint}
                onChange={event => change({ kind: 'reasoning', effort: parseReasoningEffort(event.target.value) })}>
                <option value="">跟随服务商</option>
                {unsupported && <option value={props.effort} disabled>{label(props.effort)}（不可用）</option>}
                {props.reasoning.levels.map(level => <option key={level} value={level}>{label(level)}</option>)}
              </select>
            </label>
            <ContextWindowFields preference={props.context} capacityEditable={props.capacityEditable}
              serverCapacity={props.serverCapacity}
              onChange={context => change({ kind: 'context', context })} />
            <details className="composer-model-options__roles">
              <summary>自定义子智能体</summary>
              <p>在工作区的 <code>.trylo/agents/</code> 创建 <code>reviewer.md</code>，写入角色职责。可以在对话里说「让 reviewer 子智能体复核」。</p>
            </details>
          </>
        )}
        {error && <p role="alert" className="composer-model-options__error">{error}</p>}
      </div>, document.body)
}
