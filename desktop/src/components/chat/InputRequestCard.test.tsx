// Trylo Desktop — InputRequestCard (M4-E).
//
// Inline structured user-input question set. Pins:
//   - pending renders one radio group per question;
//   - Submit is disabled until every question is answered;
//   - Submit calls the responder with the selected options;
//   - Dismiss calls the responder with status=dismissed;
//   - submitted renders the given answers read-only.

import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { InputRequestCard } from './InputRequestCard';
import type { InputRequestMessage } from './types';

afterEach(() => cleanup());

const QUESTIONS = [
  {
    id: 'outcome',
    header: 'Outcome',
    question: 'What should the task deliver?',
    options: [
      { label: 'Report', description: 'Written report' },
      { label: 'No file', description: 'Answer only' },
    ],
  },
];

function requestMessage(over: Partial<InputRequestMessage> = {}): InputRequestMessage {
  return {
    id: 'input_request:run:task-1:ir-1',
    kind: 'input_request',
    role: 'system',
    createdAt: 1000,
    requestId: 'ir-1',
    questions: QUESTIONS,
    status: 'pending',
    ...over,
  };
}

describe('InputRequestCard (M4-E)', () => {
  it('pending renders every question with its options', () => {
    render(<InputRequestCard message={requestMessage()} />);
    expect(screen.getByText('What should the task deliver?')).toBeTruthy();
    expect(screen.getByText('Report')).toBeTruthy();
    expect(screen.getByText('No file')).toBeTruthy();
  });

  it('Submit is disabled until every question is answered', () => {
    render(<InputRequestCard message={requestMessage()} onRespond={vi.fn()} />);
    const submit = screen.getByText('提交回答') as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    fireEvent.click(screen.getByLabelText(/Report/));
    expect(submit.disabled).toBe(false);
  });

  it('Submit responds with the selected answers', () => {
    const onRespond = vi.fn();
    render(<InputRequestCard message={requestMessage()} onRespond={onRespond} />);
    fireEvent.click(screen.getByLabelText(/No file/));
    fireEvent.click(screen.getByText('提交回答'));
    expect(onRespond).toHaveBeenCalledWith('ir-1', 'submitted', {
      outcome: { optionLabel: 'No file' },
    });
  });

  it('Dismiss responds with status=dismissed', () => {
    const onRespond = vi.fn();
    render(<InputRequestCard message={requestMessage()} onRespond={onRespond} />);
    fireEvent.click(screen.getByText('跳过'));
    expect(onRespond).toHaveBeenCalledWith('ir-1', 'dismissed', undefined);
  });

  it('submitted renders the answers read-only with no inputs', () => {
    render(
      <InputRequestCard
        message={requestMessage({
          status: 'submitted',
          answers: { outcome: { optionLabel: 'Report' } },
        })}
      />,
    );
    expect(screen.getByText('已回答')).toBeTruthy();
    expect(screen.getByText('Report')).toBeTruthy();
    expect(screen.queryByText('提交回答')).toBeNull();
    expect(screen.queryByText('跳过')).toBeNull();
  });

  it('dismissed renders a read-only state', () => {
    render(<InputRequestCard message={requestMessage({ status: 'dismissed' })} />);
    expect(screen.getByText('已跳过')).toBeTruthy();
    expect(screen.queryByText('提交回答')).toBeNull();
  });

  it('"Other" reveals a free-text box and is not submittable until text is entered', () => {
    const onRespond = vi.fn();
    render(<InputRequestCard message={requestMessage()} onRespond={onRespond} />);
    const submit = screen.getByText('提交回答') as HTMLButtonElement;
    // Without any selection Submit is disabled.
    expect(submit.disabled).toBe(true);
    // Picking "Other" alone does NOT yet count as an answer.
    fireEvent.click(screen.getByLabelText(/其他/));
    expect(submit.disabled).toBe(true);
    // Typing custom text satisfies the question.
    fireEvent.change(screen.getByLabelText(/What should the task deliver\? — 自定义回答/), {
      target: { value: 'A short email' },
    });
    expect(submit.disabled).toBe(false);
    fireEvent.click(submit);
    expect(onRespond).toHaveBeenCalledWith('ir-1', 'submitted', {
      outcome: { otherText: 'A short email' },
    });
  });

  it('shows a single question header once and labels each question when several are asked', () => {
    const view = render(<InputRequestCard message={requestMessage()} onRespond={vi.fn()} />);
    expect(screen.getAllByText('Outcome')).toHaveLength(1);
    view.unmount();

    render(
      <InputRequestCard
        message={requestMessage({
          questions: [
            { id: 'scope', header: '范围', question: '先做哪几页？', options: [{ label: '封面', description: '' }] },
            { id: 'style', header: '风格', question: '用什么风格？', options: [{ label: '克制', description: '' }] },
          ],
        })}
        onRespond={vi.fn()}
      />,
    );
    expect(screen.getByText('2 个问题')).toBeTruthy();
    expect(screen.getByText('范围')).toBeTruthy();
    expect(screen.getByText('风格')).toBeTruthy();
  });
});
