// @vitest-environment jsdom
import { cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readPreviewBinary } from '../host-adapter/preview/resources';
import {
  extractViewedImageSpec,
  resolveWorkspaceImagePath,
  useWorkspaceImageUrl,
} from './use-workspace-image-url';
import type { ToolMessage } from '../components/chat/types';

vi.mock('../host-adapter/preview/resources', () => ({
  readPreviewBinary: vi.fn(),
}));

const PNG_HEAD = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]);

beforeEach(() => {
  vi.stubGlobal('URL', class extends URL {
    static override createObjectURL = vi.fn(() => 'blob:viewed-image');
    static override revokeObjectURL = vi.fn();
  });
  vi.mocked(readPreviewBinary).mockResolvedValue(PNG_HEAD);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.mocked(readPreviewBinary).mockClear();
});

it('resolves workspace-relative paths against allowedRoot without using process CWD', () => {
  expect(resolveWorkspaceImagePath('.trylo/tmp/exp3/p06.png', 'D:/task')).toBe('D:/task/.trylo/tmp/exp3/p06.png');
  expect(resolveWorkspaceImagePath('./fig_design.png', 'D:\\task\\')).toBe('D:\\task/fig_design.png');
  expect(resolveWorkspaceImagePath('D:/task/out.png', 'D:/task')).toBe('D:/task/out.png');
  expect(resolveWorkspaceImagePath('.trylo/tmp/exp3/p06.png', undefined)).toBeUndefined();
});

it('extracts viewed image spec from input path or outputText fallback', () => {
  const fromInput: ToolMessage = {
    id: 'v1',
    kind: 'tool',
    role: 'assistant',
    createdAt: 1,
    tool: 'view_image',
    status: 'done',
    summary: '',
    input: { path: '.trylo/tmp/p06.png', detail: 'high' },
    outputText: 'PNG 1240x1754 (182 KB) path=".trylo/tmp/p06.png"',
  };
  expect(extractViewedImageSpec(fromInput)).toMatchObject({
    id: 'v1',
    path: '.trylo/tmp/p06.png',
    fileName: 'p06.png',
    detail: 'high',
    meta: 'PNG 1240x1754 (182 KB)',
  });

  const fromOutputOnly: ToolMessage = {
    id: 'v2',
    kind: 'tool',
    role: 'assistant',
    createdAt: 2,
    tool: 'mcp__custom__view_image',
    status: 'done',
    summary: '',
    outputText: 'PNG 800x600 path="shots/fig.png"',
  };
  expect(extractViewedImageSpec(fromOutputOnly)).toMatchObject({
    id: 'v2',
    path: 'shots/fig.png',
    fileName: 'fig.png',
    meta: 'PNG 800x600',
  });
});

it('requires workspace root before reading viewed images and revokes blob URLs on unmount', async () => {
  const missingRoot = renderHook(() => useWorkspaceImageUrl('.trylo/tmp/p06.png', undefined, 'done'));
  expect(missingRoot.result.current.failed).toBe(true);
  expect(readPreviewBinary).not.toHaveBeenCalled();

  const ok = renderHook(() => useWorkspaceImageUrl('.trylo/tmp/p06.png', 'D:/task', 'done'));
  await waitFor(() => expect(ok.result.current.url).toBe('blob:viewed-image'));
  expect(readPreviewBinary).toHaveBeenCalledWith('D:/task/.trylo/tmp/p06.png', 'D:/task');
  ok.unmount();
  expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:viewed-image');
});

it('marks unavailable cleanly when readPreviewBinary fails', async () => {
  vi.mocked(readPreviewBinary).mockRejectedValueOnce(new Error('missing file'));
  const { result } = renderHook(() => useWorkspaceImageUrl('.trylo/tmp/deleted.png', 'D:/task', 'done'));
  await waitFor(() => expect(result.current.failed).toBe(true));
  expect(result.current.url).toBeNull();
});
