import { useId, useRef } from 'react'
import { ListChecks } from 'lucide-react'
import type { ProductSurface } from '../../user-learning/types'
import type { PolicyReceiptView } from '../../user-learning/use-policy-receipt'
import { POLICY_RETRACTED_MESSAGE, SentPolicyDetails } from './SentPolicyReceipt'

export type ConversationPolicy = {
  readonly surface: ProductSurface
  readonly view: PolicyReceiptView
}

const STATUS = {
  idle: '打开会话并连接 Trylo CLI 后即可查看应用记录。',
  loading: '正在读取会话回执…',
  waiting: '任务结束后会检查这次的发送回执。',
  none: '当前会话暂无偏好发送记录。',
  unavailable: '暂时无法读取会话回执。',
  retracted: POLICY_RETRACTED_MESSAGE,
  sent: '最近一次已发送的协作偏好',
}

export function ConversationPolicyPanel({ surface, view, enabled }: ConversationPolicy & { readonly enabled: boolean }) {
  const headingId = useId()
  const heading = useRef<HTMLHeadingElement>(null)
  const { state } = view

  return (
    <section className="conversation-policy" aria-labelledby={headingId}>
      <header className="conversation-policy__header">
        <ListChecks size={19} aria-hidden="true" />
        <h3 ref={heading} id={headingId} tabIndex={-1}>当前会话的偏好应用</h3>
        <span>{surface === 'code' ? 'Code' : 'Work'}</span>
      </header>
      <p className="conversation-policy__status" role="status">
        {enabled ? STATUS[state.status] : '用户学习已停用。'}
      </p>
      {enabled && state.status === 'sent' && <SentPolicyDetails view={view} focusAfterRetract={heading} />}
      {enabled && state.status === 'unavailable' && (
        <button type="button" className="learning-text-button" onClick={() => {
          heading.current?.focus()
          view.onRetry()
        }}>重试读取回执</button>
      )}
      {enabled && <details className="conversation-policy__guide">
        <summary>怎样从产物编辑学习</summary>
        <p>
          {surface === 'code'
            ? 'Trylo 可以学习 TypeScript 工具模块中导出类型与函数的顺序。'
            : 'Trylo 可以学习 Markdown 周报中结论与背景的顺序。'}
          在预览里选择「编辑产物并记录修改」，保存后点「记录我的修改」。试用范围是当前项目同目录的同类任务，14 天后到期。
        </p>
      </details>}
    </section>
  )
}
