import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { FilePeek } from '../components/app-shell/FilePeek';

const boundary = vi.hoisted(() => ({
  stat: vi.fn(), pages: vi.fn(), binary: vi.fn(), media: vi.fn(), attach: vi.fn(),
  pdfError: '',
  viewers: [] as { dispose: ReturnType<typeof vi.fn> }[],
}));
vi.mock('../host-adapter', () => ({ hostAdapter: { fs: { statFile: boundary.stat } } }));
vi.mock('../components/work/tryloHostAdapter', () => ({ createTryloHostAdapter: () => ({}) }));
vi.mock('../host-adapter/tauri-detect', () => ({ isTauri: () => false }));
vi.mock('../host-adapter/preview/office-pages', () => ({ loadOfficePages: boundary.pages, invalidateOfficePages: vi.fn() }));
vi.mock('../host-adapter/preview/resources', () => ({ readPreviewBinary: boundary.binary }));
vi.mock('../host-adapter/preview/media', () => ({ openPreviewMedia: boundary.media, openCompatibleMedia: boundary.media }));
vi.mock('../components/preview/media-playback', () => ({ attachMediaPlayback: boundary.attach }));
vi.mock('../components/preview/PdfPreview', () => ({ PdfPreview: () => {
  if (boundary.pdfError) throw new Error(boundary.pdfError);
  return <div>PDF pages</div>;
} }));
vi.mock('../components/preview/modelViewer', () => ({
  createModelViewer: () => {
    const viewer = { dispose: vi.fn(), clear: vi.fn(), setModel: vi.fn(() => ({})) };
    boundary.viewers.push(viewer);
    return viewer;
  },
}));

class WorkerProbe {
  static instances: WorkerProbe[] = [];
  onmessage?: (event: { data: unknown }) => void;
  onerror?: (event: { message: string }) => void;
  terminate = vi.fn();
  postMessage = vi.fn();
  constructor() { WorkerProbe.instances.push(this); }
}
const complete = { size: 1024, modifiedMs: 1, isFile: true };
const advance = (ms: number): Promise<void> => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

beforeAll(async () => {
  await Promise.all([
    import('../components/preview/OfficePreview'),
    import('../components/preview/ModelPreview'),
    import('../components/preview/MediaPreview'),
  ]);
});
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  boundary.stat.mockResolvedValue(complete);
  boundary.pdfError = '';
  boundary.binary.mockResolvedValue(new Uint8Array([1, 2, 3]));
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  vi.stubGlobal('Worker', WorkerProbe);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks(); vi.clearAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers();
  boundary.viewers.length = 0; WorkerProbe.instances = [];
});

describe('FilePeek production routing shared by Code and Work', () => {
  it('reaches the cut list from a local MP4 and releases its grant on close', async () => {
    const release = vi.fn();
    boundary.media.mockResolvedValue({ url: 'https://media.invalid/clip', release });
    boundary.attach.mockResolvedValue(() => {});
    const view = render(<FilePeek path="D:/task/clip.mp4" content="" allowedRoot="D:/task" onClose={vi.fn()} />);
    await advance(400);
    const video = view.container.querySelector('video')!;
    Object.defineProperty(video, 'duration', { value: 12, configurable: true });
    fireEvent.loadedMetadata(video);
    fireEvent.click(screen.getByRole('button', { name: '选段剪辑' }));
    video.currentTime = 2.25;
    fireEvent.keyDown(video, { key: 'I' });
    fireEvent.click(screen.getByRole('button', { name: '加入剪辑' }));
    expect(screen.getByRole('button', { name: '定位第 1 段' }).textContent).toContain('00:02.250');
    view.unmount();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('recovers a renderer failure when the source is replaced without reopening the panel', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    boundary.pages.mockResolvedValue(new Uint8Array([37, 80, 68, 70]));
    boundary.pdfError = '文件更新期间阅读器初始化失败';
    let modifiedMs = 1;
    boundary.stat.mockImplementation(async () => ({ ...complete, modifiedMs }));
    const view = render(<FilePeek path="D:/task/report.xlsx" content="" allowedRoot="D:/task" onClose={vi.fn()} />);
    await advance(400);
    expect(screen.getByRole('alert').textContent).toContain(boundary.pdfError);

    boundary.pdfError = '';
    modifiedMs = 2;
    await advance(1400);
    expect(screen.getByText('PDF pages')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('retries a failed reader after checking the same source for stability again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    boundary.pages.mockResolvedValue(new Uint8Array([37, 80, 68, 70]));
    boundary.pdfError = '阅读器暂时无法初始化';
    const view = render(<FilePeek path="D:/task/report.pptx" content="" allowedRoot="D:/task" onClose={vi.fn()} />);
    await advance(400);
    expect(screen.getByRole('alert').textContent).toContain(boundary.pdfError);

    boundary.pdfError = '';
    fireEvent.click(screen.getByRole('button', { name: '重试预览' }));
    expect(screen.getByRole('status').textContent).toContain('等待文件写入完成');
    await advance(400);
    expect(screen.getByText('PDF pages')).toBeTruthy();
    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['xlsx', 'pptx'])('cancels an old %s conversion while writes settle and rejects its late result', async ext => {
    const signals: AbortSignal[] = [];
    let finishOld = (_value: Uint8Array): void => {};
    boundary.pages.mockImplementation((_path: string, _root: string, signal: AbortSignal) => {
      signals.push(signal);
      return new Promise<Uint8Array>(resolve => { if (signals.length === 1) finishOld = resolve; });
    });
    let stat = { ...complete, size: 1 };
    boundary.stat.mockImplementation(async () => stat);
    const view = render(<FilePeek path={`D:/task/report.${ext}`} content="" allowedRoot="D:/task" onClose={vi.fn()} />);
    await advance(200);
    stat = complete;
    await advance(400);
    expect(boundary.pages).not.toHaveBeenCalled();
    await advance(200);
    expect(boundary.pages).toHaveBeenCalledTimes(1);
    stat = { ...complete, modifiedMs: 2 };
    await advance(1000);
    expect(signals[0]!.aborted).toBe(true);
    expect(screen.getByRole('status').textContent).toContain('等待文件写入完成');
    await act(async () => { finishOld(new Uint8Array([37, 80, 68, 70])); });
    expect(screen.queryByText('PDF pages')).toBeNull();
    await advance(400);
    expect(boundary.pages).toHaveBeenCalledTimes(2);
    view.unmount();
    expect(signals.every(signal => signal.aborted)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reclaims every CAD worker and renderer across repeated source revisions', async () => {
    let modifiedMs = 1;
    boundary.stat.mockImplementation(async () => ({ ...complete, modifiedMs }));
    const view = render(<FilePeek path="D:/task/part.step" content="" allowedRoot="D:/task" onClose={vi.fn()} />);
    await advance(400);
    expect(WorkerProbe.instances).toHaveLength(1);
    for (let revision = 2; revision <= 12; revision++) {
      modifiedMs = revision;
      await advance(1000);
      expect(WorkerProbe.instances.at(-1)!.terminate).toHaveBeenCalledTimes(1);
      expect(boundary.viewers.at(-1)!.dispose).toHaveBeenCalledTimes(1);
      await advance(400);
      expect(WorkerProbe.instances).toHaveLength(revision);
    }
    view.unmount();
    expect(WorkerProbe.instances.every(worker => worker.terminate.mock.calls.length === 1)).toBe(true);
    expect(boundary.viewers.every(viewer => viewer.dispose.mock.calls.length === 1)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('releases each media resource and playback binding before rendering the next version', async () => {
    const releases: ReturnType<typeof vi.fn>[] = [];
    const detaches: ReturnType<typeof vi.fn>[] = [];
    boundary.media.mockImplementation(async () => {
      const release = vi.fn(); releases.push(release);
      return { url: '/media/fixture', release };
    });
    boundary.attach.mockImplementation(async () => {
      const detach = vi.fn(); detaches.push(detach); return detach;
    });
    let modifiedMs = 1;
    boundary.stat.mockImplementation(async () => ({ ...complete, modifiedMs }));
    const view = render(<FilePeek path="D:/task/clip.mp4" content="" allowedRoot="D:/task" onClose={vi.fn()} />);
    await advance(400);
    expect(releases).toHaveLength(1);
    for (let revision = 2; revision <= 12; revision++) {
      modifiedMs = revision;
      await advance(1000);
      expect(releases.at(-1)).toHaveBeenCalledTimes(1);
      expect(detaches.at(-1)).toHaveBeenCalledTimes(1);
      await advance(400);
    }
    view.unmount();
    expect(releases).toHaveLength(12);
    expect(releases.every(release => release.mock.calls.length === 1)).toBe(true);
    expect(detaches.every(detach => detach.mock.calls.length === 1)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
