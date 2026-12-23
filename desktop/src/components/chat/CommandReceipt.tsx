import type { ReactElement } from 'react';
import { CircleAlert } from 'lucide-react';
import type { CommandReceiptMessage } from './types';
import { formatTokenCount } from './composer-commands';

function clampPercent(percent: number): number {
  if (!Number.isFinite(percent)) return 0;
  return Math.max(0, Math.min(100, percent));
}

function usageText(used: number, total: number, percent: number): string {
  return `${formatTokenCount(used)} / ${formatTokenCount(total)} tokens（${percent}%）`;
}

/** Codex-style transcript receipt: command echo followed by either a single
 *  confirmation line or a compact bordered output panel for structured data. */
export function CommandReceipt({ message }: { readonly message: CommandReceiptMessage }): ReactElement {
  const commandLine = message.argument ? `${message.command} ${message.argument}` : message.command;
  const details = message.details ?? [];
  const usage = message.usage;
  const isError = message.status === 'error';
  const structured = details.length > 0 || usage !== undefined || isError;
  const title = message.label || message.command;
  const summary = message.summary.trim();
  const percent = usage ? Math.round(clampPercent(usage.percent)) : 0;
  const computedUsage = usage ? usageText(usage.used, usage.total, percent) : '';

  const echo = (
    <div className="command-receipt__echo">
      <span className="command-receipt__prompt" aria-hidden="true">›</span>
      <code className="command-receipt__command" title={title}>{commandLine}</code>
    </div>
  );

  if (!structured) {
    return (
      <div className="command-receipt" data-status={message.status} role="listitem">
        {echo}
        <div className="command-receipt__result">
          <span className="command-receipt__bullet" aria-hidden="true">•</span>
          <div className="command-receipt__result-text">
            <span className="command-receipt__summary">{summary || title}</span>
            {message.hint && <span className="command-receipt__hint">{message.hint}</span>}
          </div>
        </div>
      </div>
    );
  }

  const note = summary && summary !== computedUsage ? summary : '';

  return (
    <div className="command-receipt command-receipt--panel" data-status={message.status} role="listitem">
      {echo}
      <section className="command-receipt__panel" aria-label={`${title} 执行结果`}>
        <header className="command-receipt__panel-head">
          <span className="command-receipt__sigil" aria-hidden="true">&gt;_</span>
          <span className="command-receipt__title">{title}</span>
          {isError && (
            <CircleAlert className="command-receipt__icon" size={14} strokeWidth={1.8} aria-hidden="true" />
          )}
        </header>
        {isError ? (
          <div className="command-receipt__error">
            <p className="command-receipt__error-summary">{summary || '命令执行失败'}</p>
            {message.hint && <p className="command-receipt__note">{message.hint}</p>}
          </div>
        ) : (
          <>
            {details.length > 0 && (
              <dl className="command-receipt__fields">
                {details.map((detail, index) => (
                  <div className="command-receipt__field" key={`${detail.label}:${index}`}>
                    <dt>{detail.label}</dt>
                    <dd>{detail.value}</dd>
                  </div>
                ))}
              </dl>
            )}
            {usage && (
              <div className={`command-receipt__usage${details.length === 0 ? ' command-receipt__usage--solo' : ''}`}>
                <span className="command-receipt__usage-label">已用</span>
                <div
                  className="command-receipt__meter"
                  role="progressbar"
                  aria-label="上下文用量"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={percent}
                >
                  <span
                    className="command-receipt__meter-fill"
                    data-level={percent >= 90 ? 'critical' : percent >= 75 ? 'warn' : undefined}
                    style={{ width: `${percent}%` }}
                  />
                </div>
                <span className="command-receipt__usage-text">{computedUsage}</span>
              </div>
            )}
            {(note || message.hint) && (
              <p className="command-receipt__note">
                {note}
                {note && message.hint ? ' · ' : ''}
                {message.hint ?? ''}
              </p>
            )}
          </>
        )}
      </section>
    </div>
  );
}