import type { SendSubagentInput, SubagentInputMode } from '../../host-adapter/subagent-contract';

interface DraftContent {
  readonly text: string;
  readonly mode: SubagentInputMode;
}

type Draft = DraftContent & (
  | { readonly status: 'editing' | 'sending' }
  | { readonly status: 'failed'; readonly error: string }
);

const empty: Draft = { text: '', mode: 'append', status: 'editing' };

/** One owner per conversation surface. A receipt outlives the open member pane. */
export class SubagentDrafts {
  private readonly entries = new Map<string, Draft>();
  private readonly listeners = new Set<() => void>();

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  get(key: string): Draft {
    return this.entries.get(key) ?? empty;
  }

  edit(key: string, patch: Partial<DraftContent>): void {
    const draft = this.get(key);
    if (draft.status === 'sending') return;
    this.update(key, { text: draft.text, mode: draft.mode, ...patch, status: 'editing' });
  }

  async send(key: string, target: string, deliver: SendSubagentInput): Promise<void> {
    const { text, mode, status } = this.get(key);
    const message = text.trim();
    if (status === 'sending' || !message) return;

    this.update(key, { text, mode, status: 'sending' });
    try {
      if (mode === 'append') await deliver(target, message);
      else await deliver(target, message, mode);
    } catch (failure) {
      const error = failure instanceof Error ? failure.message : '未收到接收确认，草稿已保留。';
      this.update(key, { text, mode, status: 'failed', error });
      return;
    }

    // Restart and queue replacement apply to this instruction only.
    this.update(key, empty);
  }

  private update(key: string, draft: Draft): void {
    if (draft === empty) this.entries.delete(key);
    else this.entries.set(key, draft);
    for (const notify of this.listeners) notify();
  }
}
