// The single synthesis side screen. The hook is the only owner of the request,
// the selected attempt and the frame cursor; this panel composes the measured
// scene with its adjacent timeline, then keeps materials, signals and the
// request form behind explicit disclosures. A blind or unreachable run keeps
// its diagnosis visible but never draws a substitute scene.
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ChevronRight, RotateCcw, SlidersHorizontal, Square } from 'lucide-react'
import type { ToolPlatformState } from '../../../tooling/use-tool-platform-state'
import { ChainFields } from './ChainFields'
import { ChainPlayback } from './ChainPlayback'
import { ChainReview } from './ChainReview'
import { ChainScene } from './ChainScene'
import { ChainSignals } from './ChainSignals'
import { chainAvailability } from './availability'
import { chainDiagnosis } from './diagnostics'
import { useChain, type ChainError } from './use-chain'
import type { ChainResult, ChainSeed } from './types'

export interface ChainPanelProps {
  seed: ChainSeed
  platform?: ToolPlatformState | null
}

type PanelState = 'idle' | 'history' | 'running' | 'error' | 'empty' | 'missing-trace' | 'result'

const STATUS: Record<PanelState, string> = {
  idle: '待运行',
  history: '历史记录',
  running: '运行中',
  error: '未完成',
  empty: '无结果',
  'missing-trace': '缺少轨迹',
  result: '已完成',
}

const ERROR_TITLE: Record<ChainError['kind'], string> = {
  canceled: '已停止本次运行',
  unavailable: '仿真环境不可用',
  input: '参数未通过检查',
  busy: '工具服务正忙',
  failed: '未能完成本次运行',
}

const ERROR_HINT: Record<ChainError['kind'], string> = {
  canceled: '可以按原参数重新运行；历史记录仍只读保留。',
  unavailable: '检查工具服务或仿真环境后重试。',
  input: '修正参数后重新运行。',
  busy: '等待另一项仿真结束后重试。',
  failed: '检查工具服务连接后重试。',
}

function selectionSummary(result: ChainResult): string {
  if (result.selected_id) {
    const index = result.attempts.findIndex(attempt => attempt.id === result.selected_id)
    if (index >= 0) return `入选：第 ${index + 1} 次尝试`
    return '入选标记未指向本次尝试'
  }
  if (result.attempts.length) return `依据：最后一次尝试（第 ${result.attempts.length} 次）`
  return '入选：无'
}

function Notice({
  title,
  detail,
  hint,
  children,
}: {
  title: string
  detail: string
  hint?: string
  children?: ReactNode
}) {
  return (
    <div className="physical-chain__scene physical-chain__empty" role="status" data-scene="empty">
      <div>
        <strong>{title}</strong>
        <div>{detail}</div>
        {hint && <div className="physical-chain__hint">{hint}</div>}
        {children && <div className="physical-chain__actions">{children}</div>}
      </div>
    </div>
  )
}

function TimelineNotice({ text }: { text: string }) {
  return (
    <div className="physical-chain__playback" role="status">
      <div className="physical-chain__empty">{text}</div>
    </div>
  )
}

export default function ChainPanel({ seed, platform = null }: ChainPanelProps) {
  const chain = useChain(seed)
  const parameters = useRef<HTMLDetailsElement>(null)
  const form = useRef<HTMLDivElement>(null)
  const submittedFromForm = useRef(false)
  const [parametersOpen, setParametersOpen] = useState(() => !seed.recorded)

  const unavailable = chainAvailability(platform)
  const run = chain.run
  const result = run?.result
  const recorded = chain.recorded
  const attempts = result?.attempts ?? []
  const active = chain.active
  const attempt = Number.isInteger(active) && active >= 0 ? attempts[active] : undefined
  const trace = attempt ? run?.traces.find(item => item.id === attempt.id) : undefined
  const previousAttempt = attempt && active > 0 ? attempts[active - 1] : undefined
  const previousTrace = previousAttempt
    ? run?.traces.find(item => item.id === previousAttempt.id)
    : undefined
  const overall = result ? chainDiagnosis(result) : undefined
  const historyOverall = recorded ? chainDiagnosis(recorded) : undefined

  let state: PanelState
  if (chain.busy) state = 'running'
  else if (chain.error) state = 'error'
  else if (!result) state = recorded ? 'history' : 'idle'
  else if (!attempts.length) state = 'empty'
  else state = trace ? 'result' : 'missing-trace'

  const historyOnly = state === 'history'

  // A finished request leaves the measured scene in charge. The form remains
  // available behind its summary so a follow-up run is still one click away.
  // Collapsing a disclosure removes its contents from the focus order, so a
  // keyboard user who just pressed "运行仿真" would otherwise land on <body>.
  // Hand focus to the summary that stays visible before the form closes.
  useEffect(() => {
    if (state !== 'result') return

    const details = parameters.current
    const active = document.activeElement
    // A busy submit disables its own button before the result lands, which
    // already drops focus to <body> in the real WebView. Recover that case
    // only when the request came from this form.
    const lost = !active || active === document.body || !active.isConnected
    const inside = active instanceof HTMLElement && Boolean(details?.contains(active))
    if (details?.open && (inside || (lost && submittedFromForm.current))) {
      details.querySelector('summary')?.focus()
    }
    submittedFromForm.current = false
    setParametersOpen(false)
  }, [state])

  function revealParameters() {
    setParametersOpen(true)
    if (parameters.current) parameters.current.open = true
    const field = form.current?.querySelector<HTMLElement>('[data-control="startX"]')
    field?.focus()
  }

  function revealConditions() {
    setParametersOpen(true)
    if (parameters.current) parameters.current.open = true
    const summary = form.current?.querySelector<HTMLElement>('[data-control="conditions"]')
    const conditions = summary?.closest('details')
    if (conditions) conditions.open = true
    summary?.focus()
  }

  function retry() {
    void chain.start(chain.input)
  }

  function errorActions(error: ChainError) {
    if (error.kind === 'input') {
      return <button type="button" onClick={revealParameters}>检查参数</button>
    }
    if (error.kind === 'canceled') {
      return (
        <button type="button" disabled={!!unavailable} onClick={retry}>
          <RotateCcw size={13} aria-hidden />重新运行
        </button>
      )
    }
    return (
      <button type="button" disabled={!!unavailable} onClick={retry}>
        <RotateCcw size={13} aria-hidden />重试
      </button>
    )
  }

  function sceneBody(): ReactNode {
    if (state === 'result') {
      if (attempt && trace && result) {
        return <ChainScene task={result.task} attempt={attempt} trace={trace} index={chain.index} />
      }
      return (
        <Notice
          title="没有正在查看的尝试"
          detail={`结果包含 ${attempts.length} 次尝试，但当前游标没有对应项。`}
          hint="在下方检查器选择一次尝试。"
        />
      )
    }

    if (state === 'running') {
      return (
        <Notice
          title="正在生成实测场景…"
          detail="正在按库存选型、标定并试抓；完成前不显示旧结果。"
          hint="旧记录只读保留，不会当作本次结论。"
        />
      )
    }

    if (state === 'error') {
      const error = chain.error
      if (!error) return <Notice title="未完成" detail="本次运行没有返回结果。" />
      return (
        <Notice title={ERROR_TITLE[error.kind]} detail={error.message} hint={ERROR_HINT[error.kind]}>
          {errorActions(error)}
        </Notice>
      )
    }

    if (state === 'history') {
      return (
        <Notice
          title="历史记录只有摘要"
          detail={`加载时记录的整体结果是“${historyOverall?.title ?? '未提供'}”，没有录制轨迹。`}
          hint="点击“按历史输入重算”生成新的实测场景和回放。"
        >
          <button type="button" disabled={!!unavailable} onClick={retry}>
            <RotateCcw size={13} aria-hidden />按历史输入重算
          </button>
        </Notice>
      )
    }

    if (state === 'empty') {
      return (
        <Notice
          title={overall?.title ?? '没有生成尝试'}
          detail={overall?.detail ?? '本次运行没有产生可检查的尝试。'}
          hint={overall?.hint}
        >
          <button type="button" onClick={revealConditions}>
            <SlidersHorizontal size={13} aria-hidden />调整参数后重跑
          </button>
        </Notice>
      )
    }

    if (state === 'missing-trace') {
      return (
        <Notice
          title="本次没有可回放的轨迹"
          detail={`${attempts.length} 次尝试只有摘要；轨迹缺失时不借用其它尝试。`}
          hint="检查录制后重算，或查看下方检查器。"
        >
          <button type="button" disabled={!!unavailable} onClick={retry}>
            <RotateCcw size={13} aria-hidden />重算生成回放
          </button>
        </Notice>
      )
    }

    return (
      <Notice
        title="尚未运行"
        detail="场景只显示实测姿态；默认参数不会伪造机构。"
        hint="确认下方默认输入后点击“运行仿真”。"
      >
        <button type="button" onClick={revealParameters}>
          <SlidersHorizontal size={13} aria-hidden />查看参数
        </button>
      </Notice>
    )
  }

  function timelineBody(): ReactNode {
    if (state === 'result') {
      if (attempt && trace) {
        return (
          <ChainPlayback attempt={attempt} trace={trace} index={chain.index} onSeek={chain.seek} />
        )
      }
      return <TimelineNotice text="结果没有对应的录制轨迹，无法回放。" />
    }

    const text: Record<Exclude<PanelState, 'result'>, string> = {
      idle: '运行后在这里显示时间线与事件跳转。',
      history: '历史记录没有录制轨迹；重算后可逐帧回放。',
      running: '正在生成新的回放；完成前没有可跳转的帧。',
      error: '本次没有可回放的轨迹。',
      empty: '本次没有生成任何尝试，未生成时间线。',
      'missing-trace': '结果没有对应的录制轨迹，无法回放。',
    }
    return <TimelineNotice text={text[state]} />
  }

  return (
    <section
      className="physical-chain"
      aria-label="身体合成与回放"
      data-state={state}
    >
      <header className="physical-chain__toolbar">
        <h2>身体合成</h2>
        <span className="physical-chain__hint">本地仿真</span>
        <span className="physical-chain__metric" role="status" aria-live="polite">
          {STATUS[state]}
        </span>
        {chain.busy && (
          <button type="button" data-action="cancel" onClick={chain.cancel}>
            <Square size={11} aria-hidden />停止本次运行
          </button>
        )}
      </header>

      <div className="physical-chain__toolbar" role="group" aria-label="结果来源">
        <span className="physical-chain__hint">来源</span>
        {run && overall && (
          <span className="physical-chain__metric" data-source="run">
            本次重算 · {overall.title}
          </span>
        )}
        {recorded && historyOverall && (
          <span className="physical-chain__metric" data-source="recorded">
            历史记录 · {historyOverall.title}
          </span>
        )}
        {!run && !recorded && <span className="physical-chain__hint">尚无结果</span>}
      </div>

      {unavailable && (
        <div className="physical-chain__toolbar" role="status" data-state="unavailable">
          <span className="physical-chain__hint">{unavailable}</span>
          {platform?.needsServiceReload && platform.reloadService && (
            <button type="button" onClick={() => void platform.reloadService?.()}>
              重载工具服务
            </button>
          )}
          {platform?.refresh && (
            <button type="button" onClick={() => void platform.refresh()}>
              重新检测
            </button>
          )}
        </div>
      )}

      {sceneBody()}
      {timelineBody()}

      {state === 'result' && result && (
        <>
          <div className="physical-chain__toolbar" data-section="review">
            <strong>检查器</strong>
            <span className="physical-chain__hint">入选结论与当前查看分离；切换尝试会把游标归零。</span>
          </div>
          <ChainReview
            input={chain.input}
            result={result}
            traces={run?.traces}
            active={chain.active}
            onSelect={chain.select}
          />
        </>
      )}

      {historyOnly && recorded && historyOverall && (
        <>
          <div className="physical-chain__toolbar" data-section="history">
            <strong>历史记录（只读）</strong>
            <span className="physical-chain__hint">加载时的摘要，没有录制轨迹。</span>
          </div>
          <ChainReview
            input={chain.input}
            result={recorded}
            active={chain.active}
            onSelect={chain.select}
          />
        </>
      )}

      {state === 'result' && attempt && trace && (
        <details className="physical-chain__section" data-section="signals">
          <summary>
            <ChevronRight size={13} aria-hidden />
            关节、夹持与失载信号
          </summary>
          <ChainSignals
            trace={trace}
            previous={previousTrace}
            index={chain.index}
            onSeek={chain.seek}
          />
        </details>
      )}

      <details
        className="physical-chain__section"
        data-section="parameters"
        ref={parameters}
        open={parametersOpen}
        onToggle={event => setParametersOpen(event.currentTarget.open)}
      >
        <summary>
          <SlidersHorizontal size={13} aria-hidden />
          任务、杆料与条件
          <span className="physical-chain__metric">
            {state === 'idle' ? '默认输入' : state === 'history' ? '历史输入' : '本次输入'}
          </span>
        </summary>
        <div ref={form}>
          <ChainFields
            initial={chain.input}
            busy={chain.busy}
            unavailable={unavailable}
            onRun={input => {
              submittedFromForm.current = Boolean(form.current?.contains(document.activeElement))
              void chain.start(input)
            }}
          />
        </div>
      </details>

      {recorded && historyOverall && !historyOnly && (
        <details className="physical-chain__section" data-section="history" data-source="recorded">
          <summary>
            <ChevronRight size={13} aria-hidden />
            历史记录（只读）· {historyOverall.title}
          </summary>
          <div>{historyOverall.detail}</div>
          <div className="physical-chain__hint">
            {selectionSummary(recorded)} · 共 {recorded.attempts.length} 次尝试。加载时记录，不代表本次重算。
          </div>
          {historyOverall.hint && <div className="physical-chain__hint">{historyOverall.hint}</div>}
        </details>
      )}
    </section>
  )
}
