import { useRef, type RefObject } from 'react'
import type { PolicyReceiptView } from '../../user-learning/use-policy-receipt'

export const POLICY_RETRACTED_MESSAGE = '已撤回，下次相关任务将跳过这条偏好。'

export function SentPolicyReceipt({ view }: { readonly view: PolicyReceiptView }) {
  const status = useRef<HTMLSpanElement>(null)
  const { state } = view
  if (state.status !== 'sent' && state.status !== 'retracted') return null

  return (
    <div className="user-policy-receipt">
      {state.status === 'sent' && <details>
        <summary>已发送协作偏好</summary>
        <SentPolicyDetails view={view} focusAfterRetract={status} />
      </details>}
      <span ref={status} tabIndex={-1} role="status">
        {state.status === 'retracted' ? POLICY_RETRACTED_MESSAGE : ''}
      </span>
    </div>
  )
}

export function SentPolicyDetails({ view, focusAfterRetract }: {
  readonly view: PolicyReceiptView
  readonly focusAfterRetract: RefObject<HTMLElement>
}) {
  const { state } = view
  if (state.status !== 'sent') return null

  return (
    <>
      {state.receipt.instructions.length > 0 && <ul className="sent-policy__instructions">
        {state.receipt.instructions.map((text, index) => <li key={index}>{text}</li>)}
      </ul>}
      <div className="sent-policy__actions">
        <button type="button" disabled={view.skipPending} onClick={view.onSkip}>
          {view.skipPending ? '下次发送将跳过' : '仅下次发送跳过'}
        </button>
        <button type="button" aria-disabled={state.withdrawal === 'pending'} onClick={event => {
          if (state.withdrawal === 'pending') return
          const button = event.currentTarget
          const hadFocus = document.activeElement === button
          void view.onRetract().then(retracted => {
            const lostFocus = !button.isConnected && document.activeElement === document.body
            if (retracted && hadFocus && (document.activeElement === button || lostFocus)) {
              focusAfterRetract.current?.focus()
            }
          })
        }}>
          {state.withdrawal === 'pending' ? '正在撤回…' : '撤回偏好'}
        </button>
      </div>
      <span role="status">{state.withdrawal === 'failed' ? '暂时无法确认撤回，可以重试。' : ''}</span>
    </>
  )
}
