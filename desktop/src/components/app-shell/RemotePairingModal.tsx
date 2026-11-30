import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react'
import {
  ChevronDown,
  ChevronRight,
  CircleAlert,
  Cloud,
  Link,
  ListChecks,
  MessageSquareText,
  Monitor,
  RadioTower,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  X,
} from 'lucide-react'
import { remoteSettingsDefaults, type RemoteSettings } from '../../settings/settings-store'
import type {
  RemotePairingInfoResult,
  RemoteStatusResult,
  RelayAccountStatus,
} from '../../services-host/methods'
import type { RelayAccountActions } from './SettingsModal'
import { usePresenceTransition } from '../../utils/use-presence-transition'

export interface RemotePairingModalProps {
  readonly open: boolean
  readonly onClose: () => void
  readonly remoteStatus?: RemoteStatusResult | null
  readonly remoteController?:
    | ({
        pairing(): Promise<RemotePairingInfoResult>
        status?(): RemoteStatusResult
      } & Partial<RelayAccountActions>)
    | null
  readonly remoteEnabled?: boolean
  readonly onRemoteToggle?: () => void
  readonly remoteSettings?: RemoteSettings
  readonly onConfigure?: (settings: RemoteSettings) => Promise<void>
  readonly account?: RelayAccountStatus | null
  readonly accountLoading?: boolean
  readonly onOpenAccount?: () => void
}

export function RemotePairingModal(props: RemotePairingModalProps): ReactElement | null {
  const [draft, setDraft] = useState(props.remoteSettings ?? remoteSettingsDefaults())
  const account = props.account ?? null
  const [busy, setBusy] = useState(false)
  const [qr, setQr] = useState<string | null>(null)
  const [pairing, setPairing] = useState<RemotePairingInfoResult['pairing']>()
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [confirm, setConfirm] = useState<{
    title: string
    detail: string
    action: () => Promise<void>
  } | null>(null)
  const request = useRef(0),
    pending = useRef(false),
    recoveryQrNeeded = useRef(false)
  const liveStatus = useRef(props.remoteStatus)
  liveStatus.current = props.remoteStatus
  const enabled = props.remoteEnabled ?? false,
    status = props.remoteStatus
  const running = status?.running ?? false,
    reconnecting = status?.reasonCode === 'relay_reconnecting'
  const mode = draft.connectionMode ?? status?.connectionMode ?? 'server'
  const wasRunning = useRef(running)
  const invalidatePairing = useCallback(() => {
    ++request.current
    pending.current = false
  }, [])

  useEffect(() => {
    if (props.open) setDraft(props.remoteSettings ?? remoteSettingsDefaults())
  }, [props.open, props.remoteSettings])
  useEffect(() => {
    if (!props.open) setConfirm(null)
  }, [props.open])

  const generate = useCallback((): void => {
    if (!props.open || !enabled || !props.remoteController) return
    const id = ++request.current
    pending.current = true
    setQr(null)
    setError(null)
    setLoading(true)
    void props.remoteController
      .pairing()
      .then((info) => {
        if (!info.qrDataUrl) throw new Error('配对二维码生成失败，请重试。')
        // React can still have the previous stopped props after a successful
        // startup promise. Read the controller's current authority instead.
        const current = props.remoteController?.status?.() ?? liveStatus.current
        if (current?.running === false)
          throw new Error(
            current.reasonCode === 'relay_reconnecting'
              ? '服务器连接暂时中断，正在自动重连。请稍后重试生成二维码。'
              : '远程服务已断开，请重试启动。',
          )
        if (id === request.current) {
          setQr(info.qrDataUrl)
          setPairing(info.pairing)
        }
      })
      .catch((failure: unknown) => {
        if (id === request.current)
          setError(failure instanceof Error ? failure.message : String(failure))
      })
      .finally(() => {
        if (id === request.current) {
          pending.current = false
          setLoading(false)
        }
      })
  }, [props.open, enabled, props.remoteController])
  useEffect(() => {
    setQr(null)
    setError(null)
    setLoading(false)
    pending.current = false
    generate()
    return invalidatePairing
  }, [generate, invalidatePairing])
  useEffect(() => {
    if (!running) {
      setQr(null)
      recoveryQrNeeded.current = true
    }
    if (wasRunning.current && !running && !pending.current) {
      ++request.current
      setLoading(false)
      if (props.open && enabled)
        setError(
          reconnecting ? '服务器连接暂时中断，正在自动重连。' : '远程服务已断开，请重试启动。',
        )
    }
    if (!wasRunning.current && running && props.open && enabled && !pending.current) {
      recoveryQrNeeded.current = false
      generate()
    }
    wasRunning.current = running
  }, [running, reconnecting, props.open, enabled, generate])
  useEffect(() => {
    if (!running || loading || !props.open || !enabled || !recoveryQrNeeded.current) return
    recoveryQrNeeded.current = false
    if (!qr && !pending.current) generate()
  }, [running, loading, qr, props.open, enabled, generate])
  useEffect(() => {
    if (!pairing?.expiresAt || !qr || !props.open || !enabled || !running) return
    const timer = setTimeout(generate, Math.max(1000, pairing.expiresAt - Date.now() - 5000))
    return () => clearTimeout(timer)
  }, [pairing, qr, props.open, enabled, running, generate])

  async function perform(action: () => Promise<void>) {
    setBusy(true)
    setError(null)
    try {
      await action()
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '连接失败，请重试。')
    } finally {
      setBusy(false)
    }
  }
  async function configure(next: RemoteSettings) {
    if (!props.onConfigure) throw new Error('请在 Desktop 中配置远程连接。')
    await props.onConfigure(next)
    setDraft(next)
  }
  function switchMode(next: 'server' | 'tunnel') {
    if (next === mode) return
    const action = async () => {
      ++request.current
      setQr(null)
      await configure({ ...draft, connectionMode: next, enabled: false })
    }
    if (enabled)
      setConfirm({
        title: '切换连接方式？',
        detail: '当前手机连接会断开。新连接就绪后，请重新扫码。',
        action,
      })
    else void perform(action)
  }

  const presence = usePresenceTransition(props.open, 130)
  if (!presence.mounted) return null
  const isExiting = presence.state === 'exiting'
  const needsLogin =
    mode === 'server' &&
    (account?.loggedIn === false || (!account?.loggedIn && Boolean(props.onOpenAccount)))
  const headline = needsLogin
    ? '尚未登录 Trylo 账号'
    : !enabled
      ? '远程访问已暂停'
      : running
        ? mode === 'server'
          ? '已连接到官方服务器'
          : '独立隧道已连接'
        : reconnecting
          ? '服务器连接中断，正在重连'
          : loading
            ? '正在连接这台电脑'
            : '远程连接尚未就绪'
  const statusDetail = needsLogin
    ? '登录后即可连接这台电脑'
    : running && enabled
      ? '这台电脑已就绪，可以从手机继续工作'
      : reconnecting
        ? '连接恢复后，二维码会自动更新'
        : loading
          ? '正在准备安全的手机连接'
          : enabled
            ? '远程服务已开启，正在等待连接就绪'
            : '开启后将生成仅用于这台电脑的配对二维码'
  const statusState =
    running && enabled ? 'is-online' : reconnecting || loading ? 'is-pending' : 'is-idle'
  const statusAction = needsLogin ? null : !enabled ? '恢复连接' : running ? '暂停连接' : '立即重试'
  const retryLabel = running
    ? '刷新二维码'
    : reconnecting
      ? '重连并生成二维码'
      : '重试启动并生成二维码'
  const qrPlaceholder = loading
    ? '正在生成二维码'
    : !enabled
      ? '开启远程后显示二维码'
      : reconnecting
        ? '正在恢复服务器连接'
        : '连接就绪后显示二维码'

  const statusPillLabel = needsLogin
    ? '未登录'
    : !enabled
      ? '已暂停'
      : running
        ? '已连接'
        : reconnecting
          ? '重连中'
          : loading
            ? '连接中'
            : '未就绪'

  return (
    <div
      className="remote-pairing-modal__overlay"
      data-motion-state={presence.state}
      role="presentation"
      aria-hidden={isExiting ? true : undefined}
      onClick={(event) => {
        if (!isExiting && event.target === event.currentTarget) props.onClose()
      }}
    >
      <section
        className="remote-pairing-modal"
        role={isExiting ? undefined : 'dialog'}
        aria-modal={isExiting ? undefined : true}
        aria-labelledby={isExiting ? undefined : 'remote-pairing-modal__title'}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            if (confirm) setConfirm(null)
            else props.onClose()
          }
          if (event.key !== 'Tab') return
          const nodes = Array.from(
            event.currentTarget.querySelectorAll<HTMLElement>(
              'button:not(:disabled),input:not(:disabled),summary,select',
            ),
          ).filter((node) => node.getClientRects().length)
          const first = nodes[0],
            last = nodes.at(-1)
          if (event.shiftKey && document.activeElement === first) {
            event.preventDefault()
            last?.focus()
          } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault()
            first?.focus()
          }
        }}
      >
        <header className="remote-pairing-modal__header">
          <div className="remote-connect__title">
            <h2 id="remote-pairing-modal__title">远程连接</h2>
            <span
              className={`remote-connect__status-pill ${statusState}`}
              role="status"
              aria-live="polite"
            >
              <span className="remote-connect__status-dot" aria-hidden="true" />
              {statusPillLabel}
            </span>
          </div>

          <div className="remote-connect__header-actions">
            <div className="remote-connect__tabs" role="tablist" aria-label="连接方式">
              <button
                type="button"
                id="remote-tab-server"
                role="tab"
                aria-selected={mode === 'server'}
                aria-controls="remote-panel"
                disabled={busy}
                onClick={() => switchMode('server')}
              >
                <Cloud size={14} strokeWidth={1.8} aria-hidden="true" />
                官方服务器
              </button>
              <button
                type="button"
                id="remote-tab-tunnel"
                role="tab"
                aria-selected={mode === 'tunnel'}
                aria-controls="remote-panel"
                disabled={busy}
                onClick={() => switchMode('tunnel')}
              >
                <Link size={14} strokeWidth={1.8} aria-hidden="true" />
                独立隧道
              </button>
            </div>
            <button
              type="button"
              className="remote-pairing-modal__close"
              onClick={props.onClose}
              aria-label="关闭远程与连接"
              autoFocus
            >
              <X size={16} aria-hidden="true" />
            </button>
          </div>
        </header>

        <div
          className="remote-connect__content"
          id="remote-panel"
          role="tabpanel"
          aria-labelledby={`remote-tab-${mode}`}
        >
          {needsLogin ? (
            <div className="remote-connect__signin">
              <div className="remote-connect__bridge" aria-hidden="true">
                <span className="remote-connect__bridge-node">
                  <Monitor size={18} strokeWidth={1.6} />
                </span>
                <span className="remote-connect__bridge-line" />
                <span className="remote-connect__bridge-node is-accent">
                  <RadioTower size={16} strokeWidth={1.7} />
                </span>
                <span className="remote-connect__bridge-line" />
                <span className="remote-connect__bridge-node">
                  <Smartphone size={18} strokeWidth={1.6} />
                </span>
              </div>

              <h3>{props.accountLoading ? '正在读取账号…' : '登录 Trylo 账号以开启远程连接'}</h3>
              <p>
                与桌面端左下角头像共用同一账号。登录后即可生成本机专属二维码，用手机随时查看会话、发送任务并处理审批。
              </p>

              <button
                type="button"
                className="remote-pairing-modal__btn remote-pairing-modal__btn--primary"
                disabled={props.accountLoading}
                onClick={props.onOpenAccount}
              >
                打开账号登录
                <ChevronRight size={15} aria-hidden="true" />
              </button>

              <ul className="remote-connect__capabilities" aria-label="连接后可用功能">
                <li>
                  <MessageSquareText size={14} strokeWidth={1.7} aria-hidden="true" />
                  <span>同步当前会话</span>
                </li>
                <li>
                  <ListChecks size={14} strokeWidth={1.7} aria-hidden="true" />
                  <span>远程发送与审批</span>
                </li>
                <li>
                  <ShieldCheck size={14} strokeWidth={1.7} aria-hidden="true" />
                  <span>任务仅在本机执行</span>
                </li>
              </ul>
            </div>
          ) : (
            <div className="remote-connect__stage">
              <section className="remote-connect__pairing" aria-labelledby="remote-pairing-heading">
                <div className={`remote-connect__qr${qr && enabled ? '' : ' is-placeholder'}`}>
                  {qr && enabled ? (
                    <img src={qr} alt="配对二维码 — 用手机扫码连接" />
                  ) : (
                    <div>
                      {loading ? (
                        <RefreshCw
                          className="remote-pairing-modal__spin"
                          size={22}
                          aria-hidden="true"
                        />
                      ) : (
                        <Smartphone size={22} strokeWidth={1.5} aria-hidden="true" />
                      )}
                      <span>{qrPlaceholder}</span>
                    </div>
                  )}
                </div>
                <h3 id="remote-pairing-heading" className="remote-connect__pairing-title">
                  使用 Trylo 手机 App 扫码
                </h3>
                <p className="remote-connect__pairing-note">仅配对这台电脑，同步会话与审批</p>
                <button
                  type="button"
                  className="remote-connect__text"
                  onClick={generate}
                  disabled={loading || !enabled || busy}
                >
                  <RefreshCw
                    size={13}
                    className={loading ? 'remote-pairing-modal__spin' : undefined}
                    aria-hidden="true"
                  />
                  {loading ? '正在生成…' : retryLabel}
                </button>
              </section>

              <div className="remote-connect__details">
                <section className="remote-connect__row remote-connect__row--status">
                  <div>
                    <strong>{headline}</strong>
                    <p>{statusDetail}</p>
                  </div>
                  {statusAction && (
                    <button
                      type="button"
                      className="remote-connect__status-action"
                      disabled={busy}
                      onClick={() => {
                        if (!enabled)
                          void perform(async () => {
                            if (props.onConfigure)
                              await configure({ ...draft, connectionMode: mode, enabled: true })
                            else props.onRemoteToggle?.()
                          })
                        else if (!running) generate()
                        else
                          setConfirm({
                            title: '暂停远程访问？',
                            detail: '手机将暂时无法操作这台电脑，之后可在这里恢复。',
                            action: async () => {
                              if (props.onConfigure) await configure({ ...draft, enabled: false })
                              else props.onRemoteToggle?.()
                            },
                          })
                      }}
                    >
                      {statusAction}
                    </button>
                  )}
                </section>

                <section className="remote-connect__row">
                  <span className="remote-connect__label">当前电脑</span>
                  <div className="remote-connect__device">
                    <strong>{pairing?.deviceName || '我的 Desktop'}</strong>
                    <span>{pairing?.workspaceName || '当前工作空间'}</span>
                  </div>
                </section>

                {mode === 'server' && (
                  <section className="remote-connect__row">
                    <span className="remote-connect__label">账号与节点</span>
                    <div className="remote-connect__account-info">
                      <div className="remote-connect__account-row">
                        <strong>{account?.username || '读取账号中…'}</strong>
                        {account?.loggedIn && (
                          <button
                            type="button"
                            disabled={busy}
                            aria-label="管理账号"
                            onClick={() => props.onOpenAccount?.()}
                          >
                            管理
                          </button>
                        )}
                      </div>
                      <p className="remote-connect__server-url">
                        {account?.serverUrl || draft.relayUrl}
                      </p>
                    </div>
                  </section>
                )}

                {mode === 'tunnel' && (
                  <section className="remote-connect__tunnel">
                    <span className="remote-connect__label">隧道模式</span>
                    <div className="remote-connect__tunnels" role="group" aria-label="隧道类型">
                      {(['quick', 'named', 'manual'] as const).map((type) => (
                        <button
                          type="button"
                          key={type}
                          aria-pressed={draft.tunnelMode === type}
                          onClick={() => setDraft({ ...draft, tunnelMode: type })}
                        >
                          {type === 'quick'
                            ? '自动创建'
                            : type === 'named'
                              ? '固定隧道'
                              : '已有地址'}
                        </button>
                      ))}
                    </div>
                    <p className="remote-connect__tunnel-hint">
                      {draft.tunnelMode === 'quick'
                        ? '自动创建临时隧道，重启后需重新扫码。'
                        : '使用已配置好的固定隧道或 HTTPS 公网地址。'}
                    </p>
                    {draft.tunnelMode !== 'quick' && (
                      <label className="remote-connect__field">
                        <span>公网地址</span>
                        <input
                          type="url"
                          value={draft.publicUrl}
                          onChange={(event) =>
                            setDraft({ ...draft, publicUrl: event.target.value })
                          }
                        />
                      </label>
                    )}
                    <button
                      type="button"
                      className="remote-pairing-modal__btn remote-pairing-modal__btn--secondary"
                      disabled={busy}
                      onClick={() =>
                        void perform(() =>
                          configure({ ...draft, connectionMode: 'tunnel', enabled: true }),
                        )
                      }
                    >
                      应用隧道并连接
                    </button>
                  </section>
                )}
              </div>
            </div>
          )}

          {(error || (!needsLogin && status?.error)) && (
            <div className="remote-connect__error" role="alert">
              <CircleAlert size={15} aria-hidden="true" />
              <span>{error || status?.error}</span>
            </div>
          )}

          <details className="remote-connect__advanced">
            <summary>
              高级选项
              <ChevronDown size={13} aria-hidden="true" />
            </summary>
            <div className="remote-connect__advanced-body">
              <div className="remote-connect__advanced-fields">
                {mode === 'server' && (
                  <label>
                    服务器地址
                    <input
                      type="url"
                      value={draft.relayUrl || ''}
                      onChange={(event) => setDraft({ ...draft, relayUrl: event.target.value })}
                    />
                  </label>
                )}
                <label>
                  本机端口
                  <input
                    type="number"
                    min={1024}
                    max={65535}
                    value={draft.port}
                    onChange={(event) => setDraft({ ...draft, port: Number(event.target.value) })}
                  />
                </label>
                {mode === 'tunnel' && (
                  <label>
                    cloudflared 路径
                    <input
                      value={draft.cloudflaredPath}
                      placeholder="留空使用内置客户端"
                      onChange={(event) =>
                        setDraft({ ...draft, cloudflaredPath: event.target.value })
                      }
                    />
                  </label>
                )}
              </div>
              <button
                type="button"
                className="remote-connect__text"
                disabled={busy}
                onClick={() =>
                  void perform(() => configure({ ...draft, connectionMode: mode, enabled }))
                }
              >
                应用更改
              </button>
            </div>
          </details>
        </div>

        <footer className="remote-pairing-modal__footer">
          <span>
            <ShieldCheck size={14} strokeWidth={1.7} aria-hidden="true" />
            操作与审批由这台电脑执行 · 需保持 Desktop 运行
          </span>
          <button
            type="button"
            className="remote-pairing-modal__btn remote-pairing-modal__btn--ghost"
            onClick={props.onClose}
          >
            完成
          </button>
        </footer>

        {confirm && (
          <div className="remote-connect__confirm">
            <div role="alertdialog" aria-modal="true" aria-labelledby="remote-confirm-title">
              <h3 id="remote-confirm-title">{confirm.title}</h3>
              <p>{confirm.detail}</p>
              <div>
                <button
                  type="button"
                  className="remote-pairing-modal__btn remote-pairing-modal__btn--ghost"
                  autoFocus
                  onClick={() => setConfirm(null)}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="remote-pairing-modal__btn remote-pairing-modal__btn--primary"
                  onClick={() => {
                    const action = confirm.action
                    setConfirm(null)
                    void perform(action)
                  }}
                >
                  确认
                </button>
              </div>
            </div>
          </div>
        )}
      </section>
    </div>
  )
}
