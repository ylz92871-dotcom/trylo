import type { CliPolicyClient } from '../../user-learning/cli-policy';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
const host = vi.hoisted(() => ({ native: false, openFile: vi.fn(async () => undefined) }));
vi.mock('../work/tryloHostAdapter', () => ({ createTryloHostAdapter: () => host }));

vi.mock('../../host-adapter/preview/office-pages', () => ({ invalidateOfficePages: vi.fn() }));
vi.mock('../../host-adapter/tauri-detect', () => ({ isTauri: () => host.native }));
vi.mock('../preview', () => ({
  previewKindFor: () => 'image', previewKindLabel: () => 'Image',
  PreviewRouter: ({ allowedRoot }: { allowedRoot?: string }) => {
    if (allowedRoot === 'D:/broken') throw new Error('previous workspace renderer failed');
    return <p>current workspace image</p>;
  },
}));
import { FilePeek } from './FilePeek';
afterEach(() => { cleanup(); vi.restoreAllMocks(); host.native = false; host.openFile.mockClear(); });
it('recovers from a renderer error when the same relative path opens in another workspace', () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const view = render(<FilePeek path="same.png" content="" allowedRoot="D:/broken" onClose={vi.fn()} />);
  expect(screen.getByText('previous workspace renderer failed')).toBeTruthy();
  view.rerender(<FilePeek path="same.png" content="" allowedRoot="D:/healthy" onClose={vi.fn()} />);
  expect(screen.queryByText('previous workspace renderer failed')).toBeNull();
  expect(screen.getByText('current workspace image')).toBeTruthy();
});

it('keeps the current file name when it is outside the deliverable list and switches to a listed result', () => {
  const select = vi.fn();
  render(<FilePeek path="notes/extra.png" content="" allowedRoot="D:/healthy" onClose={vi.fn()}
    files={[{ path: 'result/one.png' }, { path: 'result/two.png' }]} onSelectFile={select} />);
  const picker = screen.getByRole('combobox', { name: '成果文件' });
  expect((picker as HTMLSelectElement).value).toBe('notes/extra.png');
  expect(screen.getByRole('option', { selected: true }).textContent).toBe('extra.png');
  fireEvent.change(picker, { target: { value: 'result/two.png' } });
  expect(select).toHaveBeenCalledWith('result/two.png');
});

it.each(['src/example.ts', 'reports/example.md'])('records a human edit after reloading the shared artifact preview for %s', async path => {
  host.native = true;
  const client = vi.fn<Parameters<CliPolicyClient>, ReturnType<CliPolicyClient>>(async action => action.action === 'begin'
    ? { status: 'ready', originId: 'origin', generation: 'current', before: 'before' }
    : { status: 'recorded' });
  const props = { path, allowedRoot: 'D:/healthy', learningEdit: { client, path }, onClose: vi.fn(), onReload: vi.fn() };
  const view = render(<FilePeek {...props} content="before" />);

  fireEvent.click(screen.getByRole('button', { name: '编辑产物并记录修改' }));
  await screen.findByRole('button', { name: '记录我的修改' });
  fireEvent.click(screen.getByRole('button', { name: 'Reload preview' }));
  expect(props.onReload).toHaveBeenCalledOnce();
  view.rerender(<FilePeek {...props} content="" loading />);
  expect(screen.queryByRole('button', { name: '记录我的修改' })).toBeNull();
  view.rerender(<FilePeek {...props} content="after" />);
  fireEvent.click(screen.getByRole('button', { name: '记录我的修改' }));
  expect(await screen.findByText('已记录这次结构调整，相关任务可试用。')).toBeTruthy();
  expect(host.openFile).toHaveBeenCalledWith(path);
  expect(client.mock.calls.map(call => call[0])).toEqual([
    { action: 'begin', path },
    { action: 'commit', path, originId: 'origin', generation: 'current', before: 'before' },
  ]);
});

it('clears a pending edit when the same relative path opens in another workspace', async () => {
  host.native = true;
  const path = 'src/example.ts';
  const client = vi.fn<Parameters<CliPolicyClient>, ReturnType<CliPolicyClient>>(async () =>
    ({ status: 'ready', originId: 'origin', generation: 'current', before: 'before' }));
  const props = { path, content: 'before', learningEdit: { client, path }, onClose: vi.fn() };
  const view = render(<FilePeek {...props} allowedRoot="D:/original" />);

  fireEvent.click(screen.getByRole('button', { name: '编辑产物并记录修改' }));
  await screen.findByRole('button', { name: '记录我的修改' });
  view.rerender(<FilePeek {...props} allowedRoot="D:/another" />);

  expect(screen.queryByRole('button', { name: '记录我的修改' })).toBeNull();
  expect(screen.getByRole('button', { name: '编辑产物并记录修改' })).toBeTruthy();
  expect(client).toHaveBeenCalledOnce();
});
