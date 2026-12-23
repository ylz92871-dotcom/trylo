import { memo, useEffect, useRef, useState, type ReactNode } from 'react'
import { Monitor } from 'lucide-react'
import { WINDOWS_TOOL_NAMES } from '../../tooling/classifiers/windows-mcp-classifier'
import { computerEvidenceOf } from './computer-workflow-evidence'
import type { ToolMessage } from './types'

/** A target-bound projection supplied by the current execution owner. */
export interface ComputerControlBinding {
  readonly targetDigest: string
  readonly capability: 'screen-read' | 'click'
  readonly expiresAt: number
  readonly remainingActions?: number
  readonly stopAndRevoke: (targetDigest: string) => Promise<{ stopped: boolean; revoked: boolean }>
}

const statusText: Readonly<Record<ToolMessage['status'], string>> = {
  pending: '等待执行', running: '执行中', done: '已返回', error: '执行出错', interrupted: '已中断',
}
const capabilityText = { 'screen-read': '屏幕观察', click: '目标窗口点击' }

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="tool__row-block" style={{
      display: 'grid', gridTemplateColumns: '5.5em minmax(0, 1fr)', columnGap: 8,
      alignItems: 'baseline', margin: '4px 0', fontSize: 13, lineHeight: 1.55,
    }}>
      <dt className="tool__row-key" style={{ padding: 0, fontSize: 'inherit', letterSpacing: 0 }}>{label}</dt>
      <dd className="tool__row-value" style={{ margin: 0, minWidth: 0, overflowWrap: 'anywhere' }}>{children}</dd>
    </div>
  )
}

function ControlLease({ binding }: { binding: ComputerControlBinding }) {
  const [now, setNow] = useState(() => Date.now())
  const [status, setStatus] = useState<'idle' | 'stopping' | 'stopped' | 'error'>('idle')
  const inFlight = useRef(false)
  const remaining = Math.max(0, Math.ceil((binding.expiresAt - now) / 1000))
  useEffect(() => {
    if (remaining <= 0 || status === 'stopped') return
    const timer = window.setTimeout(() => setNow(Date.now()), Math.min(1000, binding.expiresAt - now))
    return () => window.clearTimeout(timer)
  }, [binding.expiresAt, now, remaining, status])

  const stop = async () => {
    if (inFlight.current || status === 'stopped') return
    inFlight.current = true
    setStatus('stopping')
    try {
      const result = await binding.stopAndRevoke(binding.targetDigest)
      setStatus(result.stopped && result.revoked ? 'stopped' : 'error')
    } catch {
      setStatus('error')
    } finally {
      inFlight.current = false
    }
  }

  return (
    <div>
      <dl style={{ margin: 0 }}>
        <Fact label="目标授权">
          {capabilityText[binding.capability]} · {status === 'stopped' ? '已撤销' : remaining ? `剩余 ${remaining} 秒` : '已过期'}
          {status !== 'stopped' && binding.remainingActions !== undefined ? ` · 剩余 ${binding.remainingActions} 次` : null}
        </Fact>
      </dl>
      {status !== 'stopped' && (
        <button type="button" className="tool__promote" disabled={status === 'stopping'} onClick={() => void stop()}>
          {status === 'stopping' ? '正在停止并撤销…' : '停止并撤销授权'}
        </button>
      )}
      {status === 'stopped' && <p role="status" aria-label="停止结果">已停止并撤销授权</p>}
      {status === 'error' && <p role="alert">未能确认停止和撤销。请重试或通过会话停止控制。</p>}
    </div>
  )
}

export const ComputerWorkflowPanel = memo(function ComputerWorkflowPanel({
  message, control,
}: {
  readonly message: ToolMessage
  readonly control?: ComputerControlBinding
}) {
  const evidence = computerEvidenceOf(message)
  const binding = control && evidence.targetDigest === control.targetDigest ? control : undefined
  return (
    <section className="computer-workflow" role="listitem" aria-label="电脑控制证据">
      <div className="work-activities__head" style={{ cursor: 'default', flexWrap: 'wrap' }}>
        <Monitor size={13} aria-hidden="true" />
        <span className="work-activities__head-summary">电脑控制 · {evidence.tool}</span>
        {evidence.channel && <strong className="tool__row-extra">{evidence.channel}</strong>}
        <span className="tool__muted" role="status" aria-label="工具执行状态">{statusText[message.status]}</span>
      </div>
      <div className="computer-workflow__body" style={{
        display: 'flex', flexDirection: 'column', gap: 8, padding: '10px 12px',
        borderTop: '1px solid var(--border)', background: 'var(--tool-output-bg, var(--bg-elevated))',
        fontSize: 13, lineHeight: 1.55, minWidth: 0,
      }}>
        <dl style={{ margin: 0 }}>
          <Fact label="目标应用">{evidence.app ?? '应用未回报'}</Fact>
          {evidence.window
            ? <Fact label="目标窗口">{evidence.window}</Fact>
            : <Fact label="窗口">未收到目标回执</Fact>}
          <Fact label="观察范围">{evidence.scope ?? '范围未回报'}</Fact>
          {!evidence.observation && <>
            <Fact label="投递">{evidence.dispatch ?? '投递状态未回报'}</Fact>
            <Fact label="效果">{evidence.effect ?? '结果未知'}</Fact>
          </>}
          <Fact label="验证">{evidence.verification ?? '验证证据未回报'}</Fact>
          {evidence.takeover && <Fact label="用户接管">{evidence.takeover}</Fact>}
          {!binding && <Fact label="目标授权">当前目标授权状态未回报</Fact>}
        </dl>
        {evidence.warnings.length > 0 && <ul aria-label="控制警示">
          {evidence.warnings.map(warning => <li key={warning}>{warning}</li>)}
        </ul>}
        {binding && <ControlLease key={binding.targetDigest + ':' + binding.expiresAt} binding={binding} />}
        <div className="tool__muted">{WINDOWS_TOOL_NAMES.length} 项受控桌面能力</div>
      </div>
    </section>
  )
})
