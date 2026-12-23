import { act, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { EventReasoningNote } from './EventReasoningNote';
import type { ThinkingMessage } from './types';

const note = (preview: string, partial = true, id = 'reasoning-1'): ThinkingMessage => ({
  id, kind: 'thinking', role: 'assistant', createdAt: 1, turn: 1,
  preview, summary: '查看布局', fullLength: preview.length, partial,
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
function animateTimers() {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  // jsdom's RAF captures its own clock; bind frames to the controlled clock.
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => window.setTimeout(() => callback(performance.now()), 16));
  vi.stubGlobal('cancelAnimationFrame', (id: number) => window.clearTimeout(id));
}
const body = (container: HTMLElement) => container.querySelector('.code-reasoning__passage-text')!.textContent!;

it('reveals a large received fragment over frames instead of inserting a whole paragraph', () => {
  animateTimers();
  const raw = '正在逐项检查页面布局和输入框尺寸。'.repeat(40);
  const view = render(<EventReasoningNote message={note(raw)} />);
  const first = body(view.container);
  expect(first.length).toBeGreaterThan(0);
  expect(first.length).toBeLessThan(raw.length);
  expect(raw.startsWith(first)).toBe(true);
  act(() => { vi.advanceTimersByTime(48); });
  const middle = body(view.container);
  expect(middle.length).toBeGreaterThan(first.length);
  expect(middle.length).toBeLessThan(raw.length);
  expect(raw.startsWith(middle)).toBe(true);
  act(() => { vi.advanceTimersByTime(600); });
  expect(body(view.container)).toBe(raw);
});

it('shows the latest received reasoning while the WebView is withholding animation frames', () => {
  animateTimers();
  vi.stubGlobal('requestAnimationFrame', () => 1);
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  const first = 'Let me continue. I need to check the next step. '.repeat(30).trim();
  const latest = `${first}\n\n${'收到新的思考片段。'.repeat(2_000)}`;
  const view = render(<EventReasoningNote message={note(first)} />);
  const initial = body(view.container);
  expect(first.startsWith(initial)).toBe(true);
  expect(initial.length).toBeGreaterThan(0);
  expect(initial.length).toBeLessThan(first.length);

  act(() => { vi.advanceTimersByTime(100); });
  view.rerender(<EventReasoningNote message={note(latest)} />);
  act(() => { vi.advanceTimersByTime(65); });
  expect(body(view.container)).toContain('收到新的思考片段。'.repeat(2_000));
  expect(view.container.querySelector('.code-reasoning__passage-label')?.textContent).toBe('正在思考');
});

it('never dumps the whole backlog while animation frames keep painting', () => {
  animateTimers();
  let raw = '初始思考内容。';
  const view = render(<EventReasoningNote message={note(raw)} />);
  act(() => { vi.advanceTimersByTime(16); });
  let previous = body(view.container).length;
  let maxStep = 0;
  for (let frame = 0; frame < 40; frame += 1) {
    raw += '增量文本八个字符';
    view.rerender(<EventReasoningNote message={note(raw)} />);
    act(() => { vi.advanceTimersByTime(16); });
    const shown = body(view.container).length;
    maxStep = Math.max(maxStep, shown - previous);
    previous = shown;
  }
  expect(maxStep).toBeLessThanOrEqual(24);
});

it('keeps live thought prose out of the Markdown renderer until the block settles', () => {
  animateTimers();
  const raw = '先核对 **布局** 和 `输入框`。\n\n再继续。';
  const view = render(<EventReasoningNote message={note(raw)} />);
  const stream = view.container.querySelector('.code-reasoning__stream-text');
  expect(stream).toBeTruthy();
  expect(view.container.querySelector('.code-reasoning__passage-text p')).toBeNull();
  expect(view.container.querySelector('strong')).toBeNull();
  act(() => { vi.advanceTimersByTime(300); });
  expect(stream!.textContent).toBe(raw);

  view.rerender(<EventReasoningNote message={note(raw, false)} />);
  expect(view.container.querySelector('.code-reasoning__stream-text')).toBeNull();
  expect(view.container.querySelector('.code-reasoning__passage-text strong')?.textContent).toBe('布局');
  expect(view.container.querySelector('.code-reasoning__passage-text code')?.textContent).toBe('输入框');
});

it('shows short real deltas immediately and flushes the exact final Markdown', () => {
  animateTimers();
  const view = render(<EventReasoningNote message={note('查')} />);
  expect(body(view.container)).toBe('查');
  view.rerender(<EventReasoningNote message={note('查看布局')} />);
  expect(body(view.container)).toBe('查看布局');
  const final = '查看布局：'.repeat(100) + '\n\n**完成**';
  view.rerender(<EventReasoningNote message={note(final, false)} />);
  expect([...view.container.querySelectorAll('.code-reasoning__passage-text p')].map(p => p.textContent)).toEqual(['查看布局：'.repeat(100), '完成']);
  expect(view.container.querySelector('strong')?.textContent).toBe('完成');
  act(() => { vi.advanceTimersByTime(300); });
  expect([...view.container.querySelectorAll('.code-reasoning__passage-text p')].map(p => p.textContent)).toEqual(['查看布局：'.repeat(100), '完成']);
});

it('keeps the latest snapshot while streaming and clears pending frames on note changes', () => {
  animateTimers();
  const first = '检查组件。'.repeat(90);
  const view = render(<EventReasoningNote message={note(first)} />);
  act(() => { vi.advanceTimersByTime(48); });
  view.rerender(<EventReasoningNote message={note(first + '更新结果。'.repeat(60))} />);
  act(() => { vi.advanceTimersByTime(900); });
  expect(body(view.container)).toBe(first + '更新结果。'.repeat(60));
  view.rerender(<EventReasoningNote message={note('新的思考', true, 'reasoning-2')} />);
  act(() => { vi.advanceTimersByTime(300); });
  expect(body(view.container)).toBe('新的思考');
  view.rerender(<EventReasoningNote message={note(first, true, 'reasoning-3')} />);
  expect(vi.getTimerCount()).toBeGreaterThan(0);
  view.unmount();
  expect(vi.getTimerCount()).toBe(0);
});

it('renders received text immediately when reduced motion is requested', () => {
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  const raw = '检查无动画显示。'.repeat(100);
  const view = render(<EventReasoningNote message={note(raw)} />);
  expect(body(view.container)).toBe(raw);
});

it('replaces incompatible snapshots without leaking prior text or cutting Unicode pairs', () => {
  animateTimers();
  const view = render(<EventReasoningNote message={note('A'.repeat(23) + '😀' + '旧内容'.repeat(80))} />);
  // Exercise every possible initial surrogate boundary without fixing the reveal size.
  for (let prefixLength = 0; prefixLength < 32; prefixLength++) {
    const raw = 'A'.repeat(prefixLength) + '😀' + '旧内容'.repeat(80);
    view.rerender(<EventReasoningNote message={note(raw, true, `unicode-${prefixLength}`)} />);
    const shown = body(view.container);
    expect(raw.startsWith(shown)).toBe(true);
    expect(shown).not.toMatch(/[\uD800-\uDBFF]$/);
  }
  const changed = '新内容🧭'.repeat(80);
  view.rerender(<EventReasoningNote message={note(changed)} />);
  expect(changed.startsWith(body(view.container))).toBe(true);
  act(() => { vi.advanceTimersByTime(800); });
  expect(body(view.container)).toBe(changed);
});
