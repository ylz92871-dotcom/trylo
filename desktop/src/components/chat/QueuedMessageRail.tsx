import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react'
import { createPortal } from 'react-dom'
import { ArrowUp, Paperclip, Pause, Play, Trash2 } from 'lucide-react'

/** One message waiting behind the live turn. Mirrors the Codex queued-message rail. */
export interface QueuedMessageView {
  readonly id: string
  readonly text: string
  readonly attachmentCount?: number
}

export interface QueuedMessageRailProps {
  readonly items: readonly QueuedMessageView[]
  /** True after an interrupt stopped the live turn while messages were still queued. */
  readonly paused?: boolean
  readonly onSendNow?: (id: string) => void
  readonly onDelete?: (id: string) => void
  readonly onResume?: () => void
}

interface PreviewState {
  readonly id: string
  readonly left: number
  readonly bottom: number
  readonly width: number
  readonly maxHeight: number
}

const HOVER_OPEN_DELAY_MS = 600
const CLOSE_DELAY_MS = 140

/** Queue/steer glyph: a list whose top row turns into an arrow. */
function QueuedSteerIcon(): ReactElement {
  return (
    <svg width="16" height="16" viewBox="0 0 20 20" fill="none" aria-hidden="true">
      <path
        d="M2.66797 11V3.33301C2.66797 2.96574 2.96574 2.66797 3.33301 2.66797C3.70028 2.66797 3.99805 2.96574 3.99805 3.33301V11C3.99805 11.7109 3.99894 12.2044 4.03027 12.5879C4.06098 12.9634 4.11776 13.175 4.19824 13.333L4.26856 13.459C4.44487 13.7465 4.69781 13.9808 5 14.1348L5.12988 14.1904C5.27366 14.2419 5.46311 14.2797 5.74512 14.3027C6.12864 14.3341 6.62197 14.335 7.33301 14.335H15L15.0674 14.3418L14.1123 13.3867L14.0273 13.2822C13.8571 13.0242 13.8854 12.6735 14.1123 12.4463C14.3397 12.2189 14.6911 12.1906 14.9492 12.3613L15.0537 12.4463L17.1367 14.5293C17.3964 14.7889 17.3963 15.21 17.1367 15.4697L15.0537 17.5537C14.794 17.8134 14.372 17.8134 14.1123 17.5537C13.8526 17.294 13.8526 16.872 14.1123 16.6123L15.0664 15.6582L15 15.665H7.33301C6.64392 15.665 6.08696 15.6647 5.63672 15.6279C5.23614 15.5952 4.87531 15.5309 4.53906 15.3867L4.39649 15.3193C3.87528 15.0538 3.43887 14.6502 3.13477 14.1543L3.0127 13.9365C2.82084 13.5599 2.74153 13.1541 2.7041 12.6963C2.66732 12.2461 2.66797 11.6889 2.66797 11ZM15.665 15C15.665 15.0226 15.6594 15.0444 15.6572 15.0664L15.7256 14.999L15.6572 14.9316C15.6595 14.9541 15.665 14.9769 15.665 15ZM11.666 8.91797L11.8008 8.93164C12.1036 8.99381 12.3311 9.2618 12.3311 9.58301C12.3311 9.90422 12.1036 10.1722 11.8008 10.2344L11.666 10.248H7.5C7.13273 10.248 6.83496 9.95028 6.83496 9.58301C6.83496 9.21574 7.13273 8.91797 7.5 8.91797H11.666ZM14.166 4.33496L14.3008 4.34863C14.6036 4.41083 14.8311 4.67881 14.8311 5C14.8309 5.32109 14.6035 5.58924 14.3008 5.65137L14.166 5.66504H7.5C7.13284 5.66504 6.83514 5.36712 6.83496 5C6.83496 4.63273 7.13273 4.33496 7.5 4.33496H14.166Z"
        fill="currentColor"
      />
    </svg>
  )
}

/** The queue attached above the composer: one row per message, click-to-steer and delete,
 *  plus the paused-for-interrupt header. Shared by Code and Work through InputBar. */
export function QueuedMessageRail(props: QueuedMessageRailProps): ReactElement | null {
  const { items, paused = false, onSendNow, onDelete, onResume } = props
  const [preview, setPreview] = useState<PreviewState | null>(null)
  const openTimerRef = useRef<number | null>(null)
  const closeTimerRef = useRef<number | null>(null)

  const clearOpenTimer = useCallback((): void => {
    if (openTimerRef.current === null) return
    window.clearTimeout(openTimerRef.current)
    openTimerRef.current = null
  }, [])

  const clearCloseTimer = useCallback((): void => {
    if (closeTimerRef.current === null) return
    window.clearTimeout(closeTimerRef.current)
    closeTimerRef.current = null
  }, [])

  const clearTimers = useCallback((): void => {
    clearOpenTimer()
    clearCloseTimer()
  }, [clearOpenTimer, clearCloseTimer])

  useEffect(() => clearTimers, [clearTimers])

  const openPreview = useCallback(
    (element: HTMLElement, id: string): void => {
      if (!element.isConnected) return
      clearCloseTimer()
      const rect = element.getBoundingClientRect()
      const width = Math.min(432, Math.max(200, window.innerWidth - 24))
      const left = Math.max(12, Math.min(rect.left, window.innerWidth - width - 12))
      const bottom = window.innerHeight - rect.top + 8
      const maxHeight = Math.max(120, Math.min(384, rect.top - 24))
      setPreview({ id, left, bottom, width, maxHeight })
    },
    [clearCloseTimer],
  )

  const scheduleOpen = useCallback(
    (element: HTMLElement, id: string): void => {
      clearTimers()
      openTimerRef.current = window.setTimeout(() => {
        openTimerRef.current = null
        openPreview(element, id)
      }, HOVER_OPEN_DELAY_MS)
    },
    [clearTimers, openPreview],
  )

  const scheduleClose = useCallback((): void => {
    clearOpenTimer()
    clearCloseTimer()
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null
      setPreview(null)
    }, CLOSE_DELAY_MS)
  }, [clearOpenTimer, clearCloseTimer])

  const dismissPreview = useCallback((): void => {
    clearTimers()
    setPreview(null)
  }, [clearTimers])

  if (items.length === 0) return null

  const previewItem = preview ? items.find((item) => item.id === preview.id) : undefined
  return (
    <>
      <div className="composer-rail" role="region" aria-label="排队消息">
        <div className="composer-rail__scroll" onScroll={dismissPreview}>
          {paused && (
            <>
              <div className="composer-rail__row composer-rail__row--paused" role="status">
                <div className="composer-rail__heading">
                  <span className="composer-rail__icon">
                    <Pause size={16} aria-hidden="true" />
                  </span>
                  <span className="composer-rail__paused-text">
                    队列已暂停，因为你刚才打断了任务
                  </span>
                </div>
                {onResume && (
                  <div className="composer-rail__actions">
                    <button type="button" className="composer-rail__action" onClick={onResume}>
                      <Play size={12} aria-hidden="true" />
                      <span>继续</span>
                    </button>
                  </div>
                )}
              </div>
              <div className="composer-rail__separator" aria-hidden="true" />
            </>
          )}
          <ul className="composer-rail__list">
            {items.map((item, index) => (
              <li key={item.id} className="composer-rail__row">
                <div className="composer-rail__heading">
                  <span className="composer-rail__icon">
                    <QueuedSteerIcon />
                  </span>
                  <div
                    className="composer-rail__preview"
                    role="group"
                    tabIndex={0}
                    aria-label={`预览第 ${index + 1} 条排队消息: ${item.text}`}
                    onMouseEnter={(event) => scheduleOpen(event.currentTarget, item.id)}
                    onMouseLeave={scheduleClose}
                    onFocus={(event) => openPreview(event.currentTarget, item.id)}
                    onBlur={scheduleClose}
                  >
                    <span className="composer-rail__preview-text">{item.text}</span>
                  </div>
                  {(item.attachmentCount ?? 0) > 0 && (
                    <span
                      className="composer-rail__attachments"
                      aria-label={`${item.attachmentCount} 个附件`}
                    >
                      <Paperclip size={11} aria-hidden="true" />
                      {item.attachmentCount}
                    </span>
                  )}
                </div>
                <div className="composer-rail__actions">
                  {onSendNow && (
                    <button
                      type="button"
                      className="composer-rail__action"
                      title="不打断当前任务，直接提交这条排队消息"
                      aria-label={`立即发送第 ${index + 1} 条排队消息`}
                      onClick={() => {
                        dismissPreview()
                        onSendNow(item.id)
                      }}
                    >
                      <ArrowUp size={12} strokeWidth={2.2} aria-hidden="true" />
                      <span>立即发送</span>
                    </button>
                  )}
                  {onDelete && (
                    <button
                      type="button"
                      className="composer-rail__icon-button"
                      title="删除排队消息"
                      aria-label={`删除第 ${index + 1} 条排队消息`}
                      onClick={() => {
                        dismissPreview()
                        onDelete(item.id)
                      }}
                    >
                      <Trash2 size={14} aria-hidden="true" />
                    </button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </div>
      </div>
      {preview &&
        previewItem &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            className="composer-rail__popover"
            role="dialog"
            aria-label="排队消息预览"
            style={{
              left: preview.left,
              bottom: preview.bottom,
              width: preview.width,
              maxHeight: preview.maxHeight,
            }}
            onMouseEnter={clearTimers}
            onMouseLeave={scheduleClose}
          >
            <div className="composer-rail__popover-body">{previewItem.text}</div>
          </div>,
          document.body,
        )}
    </>
  )
}
