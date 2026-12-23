// Trylo Desktop — the subagent's own call must stay visible.
//
// A live teammate used to leave three traces: the compact roster, the member
// participation row, and nothing else — the spawn call was filtered out of every
// process projection together with routine bookkeeping. The user could see a
// teammate but not that anyone had been delegated to. These checks pin the two
// halves of that contract: the running icon really spins, and the delegation
// call survives the projection while bookkeeping stays collapsed.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { render } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { describe, expect, it } from 'vitest';
import { AgentStatusIcon } from './CollaborationGroup';
import { extractReasoningTurns, groupEntriesIntoSteps } from './ReasoningSidePanel';
import type { ChatMessage, SubagentMessage, ToolMessage } from './types';

const user: ChatMessage = { id: 'u', kind: 'text', role: 'user', createdAt: 1, text: '核实崇义县事实' };
const tool = (id: string, name: string, status: ToolMessage['status'], input?: Record<string, unknown>): ToolMessage => ({
  id, kind: 'tool', role: 'assistant', turnId: 'u', createdAt: 2, tool: name,
  toolCallId: id, status, summary: '', ...(input === undefined ? {} : { input }),
});
const child = (id: string): SubagentMessage => ({
  id, subagentId: id, kind: 'subagent', role: 'system', turnId: 'u', createdAt: 3,
  agentType: 'general-purpose', status: 'running', prompt: '核实事实', source: 'trylo-v1',
});

describe('subagent call visibility', () => {
  it('rotates the running status icon', () => {
    const view = render(<AgentStatusIcon agent={child('a')} />);
    expect(view.container.querySelector('svg')).toHaveClass('collaboration__status-icon--running');
    const css = readFileSync(resolve(process.cwd(), 'src/styles/components/collaboration-group.css'), 'utf8');
    expect(css).toMatch(/\.collaboration__status-icon--running\s*\{\s*animation:[^;}]*infinite/);
  });

  it('keeps the delegation call as its own step and still collapses bookkeeping', () => {
    const messages = [user,
      tool('spawn', 'delegate_subagent', 'done', { taskName: '崇义事实核查' }),
      tool('send', 'send_input', 'done', { taskId: 'a', text: '补充要求' }),
      child('a')];
    const turns = extractReasoningTurns(messages, false);
    expect(turns).toHaveLength(1);
    expect(turns[0]!.entries.map((entry) => entry.id)).toEqual(['spawn']);
    expect(groupEntriesIntoSteps(turns[0]!.entries, false).map((step) => step.title)).toEqual(['委派 崇义事实核查']);
  });

  it('still shows a failed bookkeeping call', () => {
    const messages = [user, tool('send', 'send_input', 'error', { taskId: 'a' }), child('a')];
    expect(extractReasoningTurns(messages, false)[0]!.entries.map((entry) => entry.id)).toEqual(['send']);
  });
});
