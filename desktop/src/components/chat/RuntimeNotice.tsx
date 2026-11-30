import type { ReactElement } from 'react';
import { CircleAlert, Info } from 'lucide-react';
import type { NoticeMessage } from './types';

/** Legacy diagnostic prose stays intact; only its presentation is localized. */
export function RuntimeNotice({ text, sendFailure }: Pick<NoticeMessage, 'text' | 'sendFailure'>): ReactElement {
  if (sendFailure) {
    const notSent = sendFailure === 'not_sent';
    return <div className="runtime-notice" role="alert">
      <CircleAlert className="runtime-notice__icon" size={16} strokeWidth={1.7} aria-hidden="true" />
      <div className="runtime-notice__content">
        <strong>{notSent ? '消息未发送' : '发送未确认'}</strong>
        <p>{notSent ? '会话历史已保留。可以处理原因后重新发送。' : '会话历史已保留。再次发送前，请先查看本轮是否已有输出。'}</p>
        <details><summary>诊断信息</summary><pre>{text}</pre></details>
      </div>
    </div>;
  }
  const network = /^(?:SYSTEM\s*·\s*)?network\s*-\s*mid_stream:network\b/i.test(text.trim());
  const Icon = network ? CircleAlert : Info;
  return <div className="runtime-notice" data-tone={network ? 'error' : 'neutral'} role={network ? 'alert' : 'note'}>
    <Icon className="runtime-notice__icon" size={16} strokeWidth={1.7} aria-hidden="true" />
    <div className="runtime-notice__content">
      <strong>{network ? '模型连接中断' : '运行提示'}</strong>
      <p>{network ? '本轮输出未能完成。已经显示的内容会保留。' : text}</p>
      {network && <><p>如果本次运行已保存，可在原会话继续；继续前请核对未完成的操作。</p>
        <details><summary>诊断信息</summary><pre>{text}</pre></details></>}
    </div>
  </div>;
}
