import { useCallback, useEffect, useRef, useState } from 'react'
import { ArrowLeft, BookOpen, Pencil, Sparkles } from 'lucide-react'
import type {
  ExpertRequest,
  ExpertVersion,
} from '../../../new trylo cli/src/internal/subagent/experts/contracts'
import type { ExpertLibraryClient } from './client'
import { isExpertLibrarySnapshotFresh, readExpertLibrarySnapshot } from './client'
import { ExpertConfigurationEditor } from './ExpertConfigurationEditor'
import { ExpertCatalog } from './ExpertCatalog'
import {
  EXPERT_REQUEST_LABELS as STATE_LABELS,
  EXPERT_ROLE_LABELS,
  expertTone,
} from './presentation'
import { ExpertConfigurationSummary } from './ExpertConfigurationSummary'
import './experts.css'
import { LibraryDocumentReader } from '../components/tool-library/LibraryDocumentReader'
import { expertConfigurationMarkdown } from '../components/tool-library/library-documents'
import { ExpertObjectIcon } from '../components/tool-library/LibraryObjectIcon'

type Selection =
  | { readonly kind: 'browse' }
  | { readonly kind: 'new' }
  | { readonly kind: 'expert'; readonly expert: ExpertVersion }
  | { readonly kind: 'request'; readonly request: ExpertRequest }

const CREATE_SUGGESTIONS = [
  '前端无障碍专家，依据 WAI 文档检查键盘导航与焦点恢复，与验收成员交接问题',
  '周报汇总专家，按项目维度整理进展、风险和下周计划',
  '合同条款审查专家，标注风险条款、依据和修改建议',
]

/** Independent settings content. The caller supplies the real protocol client and surrounding shell. */
export function ExpertLibraryPanel({
  client,
  initialRequestId,
  onUseExpert,
}: {
  readonly client: ExpertLibraryClient
  readonly initialRequestId?: string
  /** Hands a built-in or saved expert to the caller's composer as an expert-backed request. */
  readonly onUseExpert?: (expert: ExpertVersion) => void
}) {
  const cached = readExpertLibrarySnapshot(client)
  const [experts, setExperts] = useState<readonly ExpertVersion[]>(() => cached?.experts ?? [])
  const [requests, setRequests] = useState<readonly ExpertRequest[]>(() => cached?.requests ?? [])
  const [selection, setSelection] = useState<Selection>({ kind: 'browse' })
  const [documentOpen, setDocumentOpen] = useState(false)
  const catalogEntry = useRef<HTMLButtonElement | null>(null)
  const catalogBack = useRef<HTMLButtonElement | null>(null)
  const panel = useRef<HTMLElement | null>(null)
  const enterDetail = () => {
    catalogEntry.current =
      document.activeElement instanceof HTMLButtonElement ? document.activeElement : null
  }
  const returnToCatalog = () => {
    setSelection({ kind: 'browse' })
    requestAnimationFrame(() => {
      const entry = catalogEntry.current?.isConnected
        ? catalogEntry.current
        : panel.current?.querySelector<HTMLButtonElement>('[data-expert-id]')
      entry?.focus()
    })
  }
  const [search, setSearch] = useState('')
  const [queriedText, setQueriedText] = useState('')
  const [instruction, setInstruction] = useState('')
  const [feedback, setFeedback] = useState('')
  const [phase, setPhase] = useState<'loading' | 'ready' | 'error'>(() =>
    cached?.experts !== undefined ? 'ready' : 'loading',
  )
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [pendingEdits, setPendingEdits] = useState(false)
  const lifecycle = useRef<AbortController | null>(null)
  const operationPending = useRef(false)

  const reload = useCallback(
    async (text: string, signal: AbortSignal) => {
      const [nextExperts, nextRequests] = await Promise.all([
        client.query(text, signal),
        client.requests(signal),
      ])
      if (signal.aborted) return
      setExperts(nextExperts)
      setQueriedText(text)
      setRequests(nextRequests)
      if (
        initialRequestId &&
        !nextRequests.some((request) => request.requestId === initialRequestId)
      ) {
        setError('没有在当前工作区读到指定的专家申请，请刷新或检查来源。')
      }
      setSelection((previous) => {
        if (previous.kind !== 'browse') return previous
        const requested = initialRequestId
          ? nextRequests.find((request) => request.requestId === initialRequestId)
          : undefined
        return requested ? { kind: 'request', request: requested } : previous
      })
      setPhase('ready')
    },
    [client, initialRequestId],
  )
  useEffect(() => {
    const controller = new AbortController()
    lifecycle.current = controller
    const snapshot = readExpertLibrarySnapshot(client)
    const hasData = snapshot?.experts !== undefined
    const fresh = initialRequestId === undefined && isExpertLibrarySnapshotFresh(snapshot)
    if (hasData) {
      setExperts(snapshot?.experts ?? [])
      setRequests(snapshot?.requests ?? [])
    }
    setPhase(hasData ? 'ready' : 'loading')
    setSelection({ kind: 'browse' })
    setError(null)
    setBusy(false)
    operationPending.current = false
    if (fresh) {
      return () => {
        controller.abort()
        lifecycle.current = null
      }
    }
    void reload('', controller.signal).catch((cause) => {
      if (controller.signal.aborted) return
      setError(messageOf(cause))
      if (!hasData) setPhase('error')
    })
    return () => {
      controller.abort()
      lifecycle.current = null
    }
  }, [client, initialRequestId, reload])

  const perform = async (action: (signal: AbortSignal) => Promise<void>) => {
    const signal = lifecycle.current?.signal
    if (signal === undefined || signal.aborted || operationPending.current) return
    operationPending.current = true
    setBusy(true)
    setError(null)
    try {
      await action(signal)
    } catch (cause) {
      if (!signal.aborted) setError(messageOf(cause))
    } finally {
      if (!signal.aborted) {
        operationPending.current = false
        setBusy(false)
      }
    }
  }
  const showRequest = (request: ExpertRequest) => {
    setSelection({ kind: 'request', request })
    setPendingEdits(false)
  }
  const openCreate = (initialInstruction = '') => {
    enterDetail()
    setSelection({ kind: 'new' })
    setInstruction(initialInstruction)
    setFeedback('')
  }
  const currentRequest = selection.kind === 'request' ? selection.request : undefined
  const configuration =
    selection.kind === 'expert' ? selection.expert.configuration : currentRequest?.configuration
  const reviewable =
    currentRequest !== undefined &&
    ['awaiting_retention', 'temporary'].includes(currentRequest.state)
  const create = () =>
    perform(async (signal) => {
      let request = await client.submit(
        instruction,
        selection.kind === 'expert' ? selection.expert.expertId : undefined,
        signal,
        selection.kind === 'expert' ? selection.expert : undefined,
      )
      if (signal.aborted) return
      showRequest(request)
      if (request.state === 'authorized') {
        request = await client.build(request.requestId, signal)
        if (signal.aborted) return
        showRequest(request)
      }
      await reload(search, signal)
    })
  const retain = (kind: 'save' | 'temporary') => {
    if (currentRequest === undefined) return
    return perform(async (signal) => {
      const request = await client.retain(
        currentRequest.requestId,
        { kind },
        signal,
        currentRequest,
      )
      if (signal.aborted) return
      showRequest(request)
      await reload(search, signal)
    })
  }
  return (
    <section
      ref={panel}
      className="expert-library library-reader-boundary learning-center"
      data-mobile-detail={selection.kind === 'browse' ? 'false' : 'true'}
      aria-label="Trylo 专家库"
      aria-busy={busy || phase === 'loading'}
      data-ui
    >
      {error !== null && (
        <div className="expert-library__error" role="alert">
          <span>{error}</span>
          <button
            type="button"
            className="expert-button"
            disabled={busy}
            onClick={() => {
              void perform((signal) => reload(search, signal))
            }}
          >
            刷新
          </button>
        </div>
      )}
      <div className="expert-library__workspace">
        <ExpertCatalog
          experts={experts}
          requests={requests}
          busy={busy}
          phase={phase}
          text={search}
          queriedText={queriedText}
          onText={setSearch}
          onQuery={() => {
            void perform((signal) => reload(search, signal))
          }}
          onExpert={(expert) => {
            enterDetail()
            setSelection({ kind: 'expert', expert })
            setInstruction('')
            setFeedback('')
          }}
          onRequest={(request) => {
            enterDetail()
            showRequest(request)
            setFeedback(request.feedback ?? '')
          }}
          onCreate={() => openCreate()}
        />
        <div className="expert-library__detail">
          <button
            type="button"
            ref={catalogBack}
            className="expert-button expert-library__back"
            onClick={returnToCatalog}
          >
            <ArrowLeft size={16} aria-hidden="true" />
            返回专家库
          </button>
          {selection.kind === 'expert' && (
            <>
              <header
                className="expert-profile"
                data-tone={expertTone(selection.expert.builtin?.category)}
              >
                <div className="expert-profile__top">
                  <ExpertObjectIcon
                    configuration={selection.expert.configuration}
                    builtin={selection.expert.builtin}
                    detail
                  />
                  <div className="expert-profile__identity">
                    <p className="expert-profile__eyebrow">
                      {selection.expert.builtin
                        ? `内置专家 · ${selection.expert.builtin.category}`
                        : '我的专家 · 已保存版本'}
                    </p>
                    <div className="expert-profile__name-row">
                      <h3>{selection.expert.configuration.displayName}</h3>
                      {selection.expert.builtin?.featured && (
                        <span className="expert-mark expert-mark--featured">编辑精选</span>
                      )}
                    </div>
                    <p className="expert-profile__meta">
                      {EXPERT_ROLE_LABELS[selection.expert.configuration.baseRole]}席位 · v
                      {selection.expert.version} ·{' '}
                      {selection.expert.builtin
                        ? '随应用提供，只读保存'
                        : `保存于 ${new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium' }).format(selection.expert.createdAt)}`}
                    </p>
                    <p className="expert-profile__specialty">
                      {selection.expert.configuration.specialty}
                    </p>
                  </div>
                </div>
                {selection.expert.builtin && selection.expert.builtin.tags.length > 0 && (
                  <p className="expert-profile__tags" aria-label="擅长领域">
                    {selection.expert.builtin.tags.join(' / ')}
                  </p>
                )}
                {selection.expert.builtin && selection.expert.builtin.examples.length > 0 && (
                  <div className="expert-examples">
                    <h4>可以这样用它</h4>
                    <ul>
                      {selection.expert.builtin.examples.map((example, index) => (
                        <li key={example}>
                          <span className="expert-examples__index" aria-hidden="true">
                            {String(index + 1).padStart(2, '0')}
                          </span>
                          <span>{example}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                <div className="expert-profile__actions">
                  {selection.expert.builtin ? (
                    <>
                      {onUseExpert && (
                        <button
                          type="button"
                          className="expert-button expert-button--primary"
                          disabled={busy}
                          onClick={() => onUseExpert(selection.expert)}
                        >
                          <Sparkles size={16} aria-hidden="true" />让 Personal Agent 使用
                        </button>
                      )}
                      <button
                        type="button"
                        className="expert-button"
                        disabled={busy}
                        onClick={() => openCreate(prefillFrom(selection.expert))}
                      >
                        <Pencil size={16} aria-hidden="true" />
                        基于此专家新建
                      </button>
                      <button
                        type="button"
                        className="expert-button"
                        onClick={() => setDocumentOpen(true)}
                      >
                        <BookOpen size={16} aria-hidden="true" />
                        阅读完整专家说明
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="expert-button expert-button--primary"
                      onClick={() => setDocumentOpen(true)}
                    >
                      <BookOpen size={16} aria-hidden="true" />
                      阅读完整专家说明
                    </button>
                  )}
                </div>
                {selection.expert.builtin && (
                  <p className="expert-profile__usage">
                    内置专家随应用提供、只读保存。可以在团队编写器中为成员「选用已有专家」，也可以让
                    Personal Agent 读取它的方法与约束来推进当前任务。
                  </p>
                )}
              </header>
              {!selection.expert.builtin && (
                <div className="expert-library__manual-edit">
                  <button
                    type="button"
                    className="expert-button"
                    disabled={busy}
                    onClick={() => {
                      void perform(async (signal) => {
                        const request = await client.draftRevision(
                          selection.expert.expertId,
                          signal,
                          selection.expert,
                        )
                        if (signal.aborted) return
                        showRequest(request)
                        await reload(search, signal)
                      })
                    }}
                  >
                    <Pencil size={16} aria-hidden="true" />
                    编辑配置
                  </button>
                  <p className="expert-library__hint">
                    直接调整职责、工具、技能或方法，无需重新构建。完成后重新审核长期保存。
                  </p>
                  <details className="expert-library__natural-revision">
                    <summary>用要求生成修订</summary>
                    <form
                      onSubmit={(event) => {
                        event.preventDefault()
                        void create()
                      }}
                    >
                      <label>
                        <span>修改要求</span>
                        <textarea
                          rows={3}
                          value={instruction}
                          disabled={busy}
                          onChange={(event) => setInstruction(event.target.value)}
                          placeholder="说明需要调整的能力、方法或交接方式"
                        />
                      </label>
                      <button
                        type="submit"
                        className="expert-button"
                        disabled={busy || !instruction.trim()}
                      >
                        同意生成修订
                      </button>
                    </form>
                  </details>
                </div>
              )}
            </>
          )}
          {selection.kind === 'new' && (
            <form
              className="expert-library__create"
              onSubmit={(event) => {
                event.preventDefault()
                void create()
              }}
            >
              <h3>创建专项专家</h3>
              <p className="expert-library__hint">
                先查询已有专家，合适时直接复用。 创建获授权后会检索专项资源并构建配置。
              </p>
              <label>
                <span>用自然语言描述专家</span>
                <textarea
                  required
                  rows={5}
                  maxLength={8000}
                  disabled={busy}
                  value={instruction}
                  onChange={(event) => setInstruction(event.target.value)}
                  placeholder="例如：创建前端无障碍专家，依据 WAI 文档检查键盘导航，与验收成员交接问题"
                />
              </label>
              <div className="expert-library__suggestions">
                <span>试试这些方向</span>
                <div>
                  {CREATE_SUGGESTIONS.map((suggestion) => (
                    <button
                      key={suggestion}
                      type="button"
                      className="expert-suggestion"
                      disabled={busy}
                      onClick={() => setInstruction(suggestion)}
                    >
                      {suggestion}
                    </button>
                  ))}
                </div>
              </div>
              <button
                type="submit"
                className="expert-button expert-button--primary"
                disabled={busy || !instruction.trim() || phase !== 'ready'}
              >
                {busy ? '正在处理…' : '同意创建并构建'}
              </button>
            </form>
          )}
          {currentRequest !== undefined && (
            <div className="expert-library__review">
              <div className="expert-library__section-title">
                <h3 className="expert-library__request-identity">
                  {currentRequest.configuration && (
                    <ExpertObjectIcon configuration={currentRequest.configuration} />
                  )}
                  {currentRequest.configuration?.displayName ?? '专家创建请求'}
                </h3>
                <span role="status">{STATE_LABELS[currentRequest.state]}</span>
              </div>
              <p className="expert-library__hint">{currentRequest.instruction}</p>
              {currentRequest.configuration && (
                <button
                  type="button"
                  className="expert-button"
                  onClick={() => setDocumentOpen(true)}
                >
                  <BookOpen size={16} aria-hidden="true" />
                  阅读完整候选说明
                </button>
              )}
              {['awaiting_creation', 'authorized', 'revision_requested'].includes(
                currentRequest.state,
              ) && (
                <button
                  type="button"
                  className="expert-button expert-button--primary"
                  disabled={busy}
                  onClick={() => {
                    void perform(async (signal) => {
                      let request =
                        currentRequest.state === 'awaiting_creation'
                          ? await client.authorizeCreation(
                              currentRequest.requestId,
                              signal,
                              currentRequest,
                            )
                          : currentRequest
                      if (signal.aborted) return
                      showRequest(request)
                      if (request.state === 'authorized' || request.state === 'revision_requested')
                        request = await client.build(request.requestId, signal)
                      if (signal.aborted) return
                      showRequest(request)
                      await reload(search, signal)
                    })
                  }}
                >
                  {currentRequest.state === 'awaiting_creation' ? '同意创建' : '继续构建配置'}
                </button>
              )}
              {reviewable && (
                <>
                  <p>审核专项能力、方法依据和工具引用后，决定是否长期保存。</p>
                  {pendingEdits && (
                    <p className="expert-library__hint" role="status">
                      先应用下方配置修改，再决定是否长期保存。
                    </p>
                  )}
                  <div className="expert-library__actions">
                    <button
                      type="button"
                      className="expert-button expert-button--primary"
                      disabled={busy || pendingEdits}
                      onClick={() => {
                        void retain('save')
                      }}
                    >
                      长期保存
                    </button>
                    <button
                      type="button"
                      className="expert-button"
                      disabled={busy || pendingEdits}
                      onClick={() => {
                        void retain('temporary')
                      }}
                    >
                      不长期保存
                    </button>
                  </div>
                  <p className="expert-library__hint">
                    临时专家只可用于创建申请已授权的任务，不会加入长期专家库。
                  </p>
                  <details className="expert-library__revision">
                    <summary>提出修改意见</summary>
                    <label>
                      <span>修改意见</span>
                      <textarea
                        rows={3}
                        value={feedback}
                        disabled={busy}
                        onChange={(event) => setFeedback(event.target.value)}
                      />
                    </label>
                    <button
                      type="button"
                      className="expert-button"
                      disabled={busy || pendingEdits || !feedback.trim()}
                      onClick={() => {
                        void perform(async (signal) => {
                          const request = await client.retain(
                            currentRequest.requestId,
                            { kind: 'revise', feedback },
                            signal,
                            currentRequest,
                          )
                          if (signal.aborted) return
                          showRequest(request)
                          const rebuilt = await client.build(request.requestId, signal)
                          if (signal.aborted) return
                          showRequest(rebuilt)
                          await reload(search, signal)
                        })
                      }}
                    >
                      修改后重新提交
                    </button>
                  </details>
                </>
              )}
              {currentRequest.state === 'temporary' && (
                <p className="expert-library__hint">
                  该专家未长期入库，可在本次创建授权允许的范围内使用。
                </p>
              )}
            </div>
          )}
          {configuration !== undefined &&
            (reviewable && currentRequest !== undefined ? (
              <ExpertConfigurationEditor
                key={`${currentRequest.requestId}:${currentRequest.revision}`}
                configuration={configuration}
                disabled={busy}
                onDirty={() => setPendingEdits(true)}
                onApply={(edits) =>
                  perform(async (signal) => {
                    const request = await client.edit(
                      currentRequest.requestId,
                      edits,
                      signal,
                      currentRequest,
                    )
                    if (signal.aborted) return
                    showRequest(request)
                    await reload(search, signal)
                  })
                }
              />
            ) : (
              <ExpertConfigurationSummary configuration={configuration} />
            ))}
        </div>
      </div>
      {documentOpen && configuration && (
        <LibraryDocumentReader
          backLabel="返回专家库"
          title={`${configuration.displayName} · ${selection.kind === 'expert' ? `v${selection.expert.version}` : `申请修订 r${currentRequest?.revision}`}`}
          document={{
            name: 'EXPERT.md',
            content: expertConfigurationMarkdown(configuration),
            source: JSON.stringify(
              selection.kind === 'expert' ? selection.expert : currentRequest,
              null,
              2,
            ),
          }}
          onClose={() => setDocumentOpen(false)}
        />
      )}
    </section>
  )
}

function prefillFrom(expert: ExpertVersion): string {
  const configuration = expert.configuration
  return `基于内置专家「${configuration.displayName}」创建一位适合我当前场景的专项专家：${configuration.specialty} 沿用其${configuration.methods.map((method) => `“${method.title}”`).join('、')}等方法，按我的实际任务范围、约束和依据重新整理配置。`
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : '专家库操作未完成，请刷新后重试。'
}
