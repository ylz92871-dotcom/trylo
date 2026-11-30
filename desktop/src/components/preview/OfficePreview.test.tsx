import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mock = vi.hoisted(() => ({ load: vi.fn(), invalidate: vi.fn(), readWord: vi.fn() }));
vi.mock('../../host-adapter/preview/office-pages', () => ({ loadOfficePages: mock.load, invalidateOfficePages: mock.invalidate }));
vi.mock('./DocxPreview', () => ({ DocxPreview: ({ path }: { path: string }) => {
  mock.readWord(path);
  return <div>Reading {path}</div>;
} }));
vi.mock('./PdfPreview', () => ({ PdfPreview: ({ toolbarStart }: { toolbarStart: ReactNode }) => <>{toolbarStart}<div>Paginated document</div></> }));
vi.mock('./PptxPreview', () => ({ PptxPreview: () => null }));
vi.mock('./XlsxPreview', () => ({ XlsxPreview: () => null }));

import { OfficePreview } from './OfficePreview';

const word = <OfficePreview path="report.docx" allowedRoot="D:/project" kind="docx" />;
const pdf = new Uint8Array([37, 80, 68, 70]);
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.resetAllMocks(); });

it('shows Word content while conversion is pending, then displays the ready pages', async () => {
  let complete!: (bytes: Uint8Array) => void;
  mock.load.mockReturnValue(new Promise<Uint8Array>((resolve) => { complete = resolve; }));
  render(word);
  await act(() => vi.advanceTimersByTimeAsync(200));
  expect(screen.getByText('Reading report.docx')).toBeTruthy();
  expect(screen.getByRole('status').textContent).toContain('可以先阅读文档');
  await act(async () => { complete(pdf); });
  expect(screen.getByText('Paginated document')).toBeTruthy();
  expect(screen.queryByText('Reading report.docx')).toBeNull();
});

it('uses cached pages directly without preparing the Word reader', async () => {
  mock.load.mockResolvedValue(pdf);
  render(word);
  await act(() => vi.advanceTimersByTimeAsync(200));
  expect(screen.getByText('Paginated document')).toBeTruthy();
  expect(mock.readWord).not.toHaveBeenCalled();
});

it('keeps the readable content after conversion fails and while retrying', async () => {
  mock.load.mockRejectedValueOnce(new Error('分页超时')).mockReturnValue(new Promise(() => {}));
  render(word);
  await act(async () => {});
  const document = screen.getByText('Reading report.docx');
  expect(screen.getByRole('status').textContent).toBe('分页超时');
  fireEvent.click(screen.getByRole('button', { name: '重试页面预览' }));
  expect(mock.invalidate).toHaveBeenCalledWith('report.docx', 'D:/project');
  expect(mock.load).toHaveBeenCalledTimes(2);
  expect(screen.getByText('Reading report.docx')).toBe(document);
});

it('cancels the pending pages when the user chooses reading and ignores a late result', async () => {
  let complete!: (bytes: Uint8Array) => void;
  mock.load.mockReturnValue(new Promise<Uint8Array>((resolve) => { complete = resolve; }));
  render(word);
  fireEvent.click(screen.getByRole('button', { name: '阅读' }));
  expect(mock.load.mock.calls[0]![2].aborted).toBe(true);
  await act(async () => { complete(pdf); });
  expect(screen.getByText('Reading report.docx')).toBeTruthy();
  expect(screen.queryByText('Paginated document')).toBeNull();
});
