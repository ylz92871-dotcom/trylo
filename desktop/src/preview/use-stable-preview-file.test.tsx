import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useStablePreviewFile } from './use-stable-preview-file';

vi.mock('../host-adapter', () => ({ hostAdapter: { fs: { statFile: vi.fn() } } }));

const complete = { size: 1024, modifiedMs: 1, isFile: true };
const advance = (ms: number): Promise<void> => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

afterEach(() => { vi.useRealTimers(); });

describe('shared multimodal preview stability', () => {
  it('holds partial writes back and releases a new version only after the last write settles', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    let observation = { ...complete, size: 12 };
    const stat = vi.fn(async () => observation);
    const view = renderHook(() => useStablePreviewFile('d:/task/file.xlsx', 'd:/task', true, stat));
    await advance(200);
    observation = { ...complete, size: 64, modifiedMs: 2 };
    await advance(200);
    observation = complete;
    await advance(400);
    expect(view.result.current.status).toBe('waiting');
    await advance(200);
    const first = view.result.current;
    expect(first.status).toBe('ready');

    observation = { ...complete, modifiedMs: 3 };
    await advance(1000);
    expect(view.result.current.status).toBe('waiting');
    await advance(400);
    expect(view.result.current.status).toBe('ready');
    expect(view.result.current).not.toMatchObject(first);
    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('recovers a missing file and drops a read that belongs to a previous workspace', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    let settleOld = (_value: typeof complete): void => {};
    let available = false;
    const stat = vi.fn((path: string) => {
      if (path === 'd:/one/file.glb') return new Promise<typeof complete>(resolve => { settleOld = resolve; });
      return available ? Promise.resolve(complete) : Promise.reject(new Error('文件暂时不存在'));
    });
    const view = renderHook(({ root }) => useStablePreviewFile(root + '/file.glb', root, true, stat),
      { initialProps: { root: 'd:/one' } });
    view.rerender({ root: 'd:/two' });
    await advance(1600);
    expect(view.result.current).toMatchObject({ status: 'error', message: '文件暂时不存在' });
    await act(async () => { settleOld(complete); });
    expect(view.result.current.status).toBe('error');

    available = true;
    act(() => view.result.current.retry());
    expect(view.result.current.status).toBe('waiting');
    await advance(400);
    expect(view.result.current.status).toBe('ready');
    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
