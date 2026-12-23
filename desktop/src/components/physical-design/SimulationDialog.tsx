import { useEffect, useRef, useState, type FormEvent } from 'react'
import { createPortal } from 'react-dom'
import { ArrowLeft, Box, LoaderCircle, Play, RotateCcw, SlidersHorizontal, Square, TriangleAlert, X } from 'lucide-react'
import { BodyReport } from './BodyReport'
import { ExperimentFields } from './ExperimentFields'
import { SimulationPlayback } from './SimulationPlayback'
import { SimulationSignals } from './SimulationSignals'
import { SimulationChecks } from './SimulationChecks'
import { MotionIndex } from './MotionIndex'
import { sameBody } from './resilience'
import type { Comparison, LocalExperiment } from './SimulationLauncher'
import { runSimulation } from './simulation-client'
import { DEFAULT_EXPERIMENT, type Attempt, type Experiment, type EpisodeResult, type SimulationRun } from './types'

interface Props {
  mode?: string
  embedded?: boolean
  session?: LocalExperiment
  recorded?: EpisodeResult
  onClose?: (session: LocalExperiment) => void
  onRemember?: (session: LocalExperiment) => void
  unavailable: string | null
  checking?: boolean
  onCheck?: () => Promise<void>
}

function failureMessage(error: unknown) {
  const message = error instanceof Error ? error.message : ''
  if (/dependency|simulation_venv|simulation_version|python_missing|runtime_unavailable/.test(message)) {
    return '仿真环境不可用，请检查 MuJoCo 虚拟环境后重新检测。'
  }
  if (/invalid_|missing_design_field/.test(message)) return '参数超出仿真范围，请检查尺寸和库存。'
  return '未能完成仿真。请检查工具服务后重试。'
}

type View = '结果' | '曲线' | '复核'

// Only compare samples from this run or its identified, unchanged baseline.
function priorTrial(run?: SimulationRun, attempt?: Attempt, before?: SimulationRun) {
  if (!run || !attempt) return
  const i = run.result.attempts.indexOf(attempt)
  if (i > 0) {
    const prior = run.result.attempts[i - 1]!
    return { frames: run.traces[i - 1]?.frames, label: '第 ' + i + ' 次 · ' + prior.body.grip_force_n + ' N' }
  }
  const report = run.resilience
  const prior = before?.result.attempts.at(-1)
  if (i === 0 && prior && report?.status === 'recovered' && prior.id === report.baseline_id &&
    sameBody(prior.body, report.baseline.body)) {
    return { frames: before?.traces.find(t => t.id === prior.id)?.frames, label: '原构型 · ' + prior.body.grip_force_n + ' N' }
  }
  return undefined
}

export default function SimulationDialog({ mode, embedded, session, recorded, onClose, onRemember, unavailable, checking, onCheck }: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  const owner = useRef<AbortController>()
  const [input, setInput] = useState(session?.input ?? DEFAULT_EXPERIMENT)
  const [run, setRun] = useState<SimulationRun | undefined>(session?.run)
  const [history, setHistory] = useState(recorded)
  const [selected, select] = useState<string>()
  const [pending, setPending] = useState<'simulation' | 'review' | 'redesign' | 'optimize'>()
  const [previous, remember] = useState<Comparison | undefined>(session?.previous)
  const [notice, setNotice] = useState('')
  const [revision, setRevision] = useState(0)
  const [formRevision, resetForm] = useState(0)
  const [editing, edit] = useState(!embedded && !session?.run)
  const [view, inspect] = useState<View>('结果')
  const running = !!pending
  const result = run?.result ?? history
  const last = result?.attempts.at(-1)
  const attempt = result?.attempts.find(item => item.id === selected) ?? last
  const trace = run?.traces.find(item => item.id === attempt?.id)
  const frames = trace?.frames
  const prior = priorTrial(run, attempt, previous?.run)
  const task = result?.task ?? input.task

  useEffect(() => { onRemember?.({ input, run, previous }) }, [input, run, previous, onRemember])

  useEffect(() => {
    const panel = dialog.current
    const prior = document.activeElement
    if (panel) {
      if (typeof panel.showModal === 'function') panel.showModal()
      else panel.open = true
    }
    return () => {
      owner.current?.abort()
      owner.current = undefined
      panel?.close?.()
      if (panel && prior instanceof HTMLElement && prior.isConnected) prior.focus({ preventScroll: true })
    }
  }, [])

  function change(next: Experiment) {
    remember(undefined)
    setInput(next)
    setRun(undefined)
    setHistory(undefined)
    inspect('结果')
    select(undefined)
    setNotice('')
  }

  function cancel() {
    const request = owner.current
    owner.current = undefined
    request?.abort()
    setPending(undefined)
    setNotice('已停止本次仿真。')
  }

  function restore() {
    if (!previous || owner.current) return
    setInput(previous.input)
    setRun(previous.run)
    setHistory(previous.history)
    resetForm(n => n + 1)
    setRevision(n => n + 1)
    setNotice('')
    edit(false)
    inspect('复核')
    select(undefined)
    remember(undefined)
  }

  async function start(verify: boolean | 'optimize' = false, variant?: { experiment: Experiment; description: string }) {
    if (owner.current || unavailable) return
    const request = new AbortController()
    owner.current = request
    setPending(verify === 'optimize' ? 'optimize' : verify ? 'review' : variant ? 'redesign' : 'simulation')
    setNotice('')
    edit(false)
    try {
      const response = verify
        ? await runSimulation(input, request.signal, verify)
        : await runSimulation(variant?.experiment ?? input, request.signal)
      if (request !== owner.current) return
      if (variant) {
        // Keep one reversible comparison. Cancellation leaves the old run intact.
        remember({ input, run, history, description: variant.description })
        setInput(variant.experiment)
        resetForm(n => n + 1)
      } else if (verify === 'optimize' && response.resilience?.status === 'recovered') {
        if (last?.id === response.resilience.baseline_id) {
          remember({ input, run, history, description: '三种工况' })
        } else if (previous?.run?.result.attempts.at(-1)?.id !== response.resilience.baseline_id) {
          remember(undefined)
        }
      } else if (!verify) {
        remember(undefined)
      }
      setRun(response)
      setHistory(undefined)
      select(undefined)
      inspect(verify && response.robustness ? '复核' : '结果')
      setRevision(value => value + 1)
    } catch (error) {
      if (request === owner.current) setNotice(failureMessage(error))
    } finally {
      if (request === owner.current) {
        owner.current = undefined
        setPending(undefined)
      }
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault()
    void start((history?.resilience || run?.resilience) ? 'optimize' : false)
  }

  function close() {
    onClose?.({ input, run, previous })
  }

  const contents = (
    <form className="physical-shell" onSubmit={submit} data-editing={editing} onInvalidCapture={() => edit(true)}>
      <header className="physical-shell__head">
        <span className="physical-shell__mark" aria-hidden><Box size={15} /></span>
        <h2>搬运仿真</h2>
        <span>MuJoCo</span>
        <button className="physical-action physical-action--edit" type="button" disabled={running}
          aria-pressed={editing} onClick={event => {
            if (!editing || event.currentTarget.form?.reportValidity()) edit(!editing)
          }}>
          <SlidersHorizontal size={14} aria-hidden />参数
        </button>
        {running ? <button key="stop" className="physical-action" type="button" onClick={cancel}>
          <Square size={12} aria-hidden />停止仿真
        </button> : <button key="start" className="physical-action physical-action--primary" type="submit" disabled={!!unavailable}
          title={unavailable ?? undefined}>
          <Play size={11} fill="currentColor" aria-hidden />运行仿真
        </button>}
        {!embedded && <button type="button" aria-label="关闭搬运仿真" className="physical-icon" onClick={close}>
          <X size={16} />
        </button>}
      </header>
      {(unavailable || notice || running) && <div role="status" className="physical-shell__notice"
        data-tone={running ? 'progress' : unavailable ? 'warning' : 'info'}>
        {running && <LoaderCircle size={14} className="physical-shell__spinner" aria-hidden />}
        {!running && unavailable && <TriangleAlert size={14} className="physical-shell__notice-icon" aria-hidden />}
        <span className="physical-shell__notice-text">
          {unavailable || notice || (pending === 'optimize' ? '正在从库存选型，逐个试抓并复测三种工况…'
            : pending === 'review' ? '正在复算原任务并逐项复测…'
            : pending === 'redesign' ? '正在按失败工况重新选型…' : '正在选型、标定并试抓…')}
        </span>
        {unavailable && onCheck && <button type="button" disabled={checking} onClick={() => void onCheck()}>
          {checking ? '检测中…' : '重新检测'}
        </button>}
      </div>}
      {previous && <div className="physical-compare">
        <button type="button" onClick={restore} disabled={running}><ArrowLeft size={13} />返回原复测</button>
        <span>重选依据 · {previous.description}</span>
      </div>}
      <div className="physical-shell__body">
        <SimulationPlayback key={revision + '-' + (attempt?.id ?? 'layout')} task={task}
          attempt={attempt} frames={frames} running={running}
          inspector={(index, seek) => !editing && (
            <div className="physical-inspector">
              {!result ? <div className="physical-layout">
                <div><strong>搬运任务</strong><span>方块 {task.size_mm} mm · {task.mass_g} g</span></div>
                <p>从 ({task.start_mm.join(', ')}) 搬到 ({task.target_mm.join(', ')}) mm，松开后在盘内稳定 {task.hold_ms} ms。</p>
                <small>按库存自动选型，仅在本地仿真。</small>
              </div> : <>
                <div className="physical-inspector__nav" role="group" aria-label="仿真分析">
                  {(['结果', '曲线', '复核'] as const).map(tab => (
                    <button type="button" key={tab} onClick={() => inspect(tab)} aria-pressed={view === tab}
                      disabled={tab === '曲线' && !frames || tab === '复核' && !attempt}>{tab}</button>
                  ))}
                  <span>{!frames || !attempt ? (history ? '历史记录' : '无轨迹') : '第 ' + (result.attempts.indexOf(attempt) + 1) + ' 次 · ' + frames.length + ' 帧'}</span>
                </div>
                <div className="physical-inspector__detail" key={view}>
                  {view === '结果' && <>
                    {history && attempt && <p className="physical-history">当前为装配预览，运行后可回放运动轨迹。</p>}
                    <BodyReport result={result} selectedId={attempt?.id} onSelect={select} />
                  </>}
                  {view === '曲线' && frames && <SimulationSignals frames={frames} index={index} onSeek={seek}
                    compareFrames={prior?.frames} compareLabel={prior?.label} />}
                  {view === '复核' && attempt && <SimulationChecks
                    input={input} redesign={(experiment, description) => void start(false, { experiment, description })}
                    solid={trace?.solid ?? (attempt === last ? history?.solid : undefined)}
                    robust={attempt === last ? run?.robustness ?? history?.robustness : undefined}
                    resilience={attempt === last ? run?.resilience ?? history?.resilience : undefined}
                    onVerify={attempt === last && attempt.verdict === 'pass' ? () => void start(true) : undefined}
                    onOptimize={() => void start('optimize')}
                    disabled={running || !!unavailable}
                    onSeek={frames ? ms => seek(frames.findIndex(f => f.t_ms >= ms)) : undefined} />}
                  {frames && <MotionIndex frames={frames} index={index} seek={seek} />}
                </div>
              </>}
            </div>
          )} />
        <div className="physical-editor" hidden={!editing}>
          <div className="physical-editor__heading">
            <strong>仿真参数</strong>
            <button type="button" disabled={running} onClick={() => { change(DEFAULT_EXPERIMENT); resetForm(n => n + 1) }}>
              <RotateCcw size={13} aria-hidden />恢复默认参数
            </button>
          </div>
          <ExperimentFields key={formRevision} value={input} onChange={change} disabled={running} />
        </div>
      </div>
    </form>
  )
  if (embedded) return <section className="physical-dock" aria-label="搬运仿真">{contents}</section>
  return createPortal(
    <dialog className="physical-dialog" aria-label="搬运仿真" ref={dialog} data-mode={mode}
      onKeyDown={event => event.stopPropagation()} onCancel={event => { event.preventDefault(); close() }}>
      {contents}
    </dialog>, document.body,
  )
}
