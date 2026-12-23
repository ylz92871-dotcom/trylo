import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const mock = vi.hoisted(() => ({ open: vi.fn(), compatible: vi.fn(), attach: vi.fn(), read: vi.fn() }));
vi.mock('../../host-adapter/preview/media', () => ({ openPreviewMedia: mock.open, openCompatibleMedia: mock.compatible }));
vi.mock('../../host-adapter/preview/resources', () => ({ readPreviewBinary: mock.read }));
vi.mock('../preview/media-playback', () => ({ attachMediaPlayback: mock.attach }));
import { RenderedMediaViewer } from './RenderedMediaViewer';
import type { RenderedMediaView } from './types';

const ROOT = 'D:/proj';
const ARTIFACT_ROOT = 'D:/proj/.trylo/out/embodiment';
const PNG = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]);
let blobCount = 0;

beforeEach(() => {
  mock.attach.mockImplementation(async (element: HTMLMediaElement, source: { url: string }) => {
    element.src = source.url;
    return () => { element.removeAttribute('src'); };
  });
  mock.read.mockResolvedValue(PNG);
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(function (this: HTMLMediaElement) {
    Object.defineProperty(this, 'paused', { value: true, configurable: true });
  });
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function (this: HTMLMediaElement) {
    Object.defineProperty(this, 'paused', { value: false, configurable: true });
    return Promise.resolve();
  });
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  blobCount = 0;
  vi.stubGlobal('URL', {
    createObjectURL: vi.fn(() => `blob:frame-${++blobCount}`),
    revokeObjectURL: vi.fn(),
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  mock.open.mockReset();
  mock.compatible.mockReset();
  mock.attach.mockReset();
  mock.read.mockReset();
});

function filmstrip(overrides: Partial<RenderedMediaView> = {}): RenderedMediaView {
  return {
    kind: 'rendered-media',
    id: 'media-film',
    title: '步态关键帧',
    runId: 'run-a',
    mediaKind: 'filmstrip',
    items: [
      { path: '.trylo/out/embodiment/runs/run-a/media/side/key_000.jpg', label: '帧 A', tStartS: 0, tEndS: 0.5, camera: '侧视' },
      { path: '.trylo/out/embodiment/runs/run-a/media/side/key_001.jpg', label: '帧 B', tStartS: 0.5, tEndS: 1, camera: '侧视' },
      { path: '.trylo/out/embodiment/runs/run-a/media/side/key_002.jpg', label: '帧 C', tStartS: 1, tEndS: 1.5, camera: '侧视' },
    ],
    ...overrides,
  };
}

function videoView(): RenderedMediaView {
  return {
    kind: 'rendered-media',
    id: 'media-video',
    title: '四足步态视频',
    runId: 'run-a',
    mediaKind: 'video',
    items: [
      { path: '.trylo/out/embodiment/runs/run-a/media/side.mp4', label: '侧视步态', camera: '侧视', tStartS: 1, tEndS: 5 },
      { path: '.trylo/out/embodiment/runs/run-a/media/top.mp4', label: '俯视步态', camera: '俯视', tStartS: 1, tEndS: 5 },
    ],
  };
}

it('loads the controlled video, follows the parent clock and sends seeks back', async () => {
  mock.open.mockImplementation((path: string) => Promise.resolve({ url: `https://media.invalid/${path.endsWith('top.mp4') ? 'top' : 'side'}`, release: vi.fn() }));
  const onSeekTime = vi.fn();
  const onPlaybackChange = vi.fn();
  const onTimeUpdate = vi.fn();
  const view = render(
    <RenderedMediaViewer
      view={videoView()}
      workspaceRoot={ROOT}
      currentTimeS={2}
      playbackRate={1.5}
      onSeekTime={onSeekTime}
      onTimeUpdate={onTimeUpdate}
      onPlaybackChange={onPlaybackChange}
    />,
  );

  const video = view.container.querySelector('video');
  expect(video).not.toBeNull();
  await waitFor(() => expect(video?.getAttribute('src')).toBe('https://media.invalid/side'));
  expect(mock.open).toHaveBeenCalledWith(`${ARTIFACT_ROOT}/runs/run-a/media/side.mp4`, ARTIFACT_ROOT);
  Object.defineProperty(video, 'duration', { value: 4, configurable: true });
  fireEvent.loadedMetadata(video!);
  expect(video?.playbackRate).toBe(1.5);

  await waitFor(() => expect(video?.currentTime).toBeCloseTo(1));

  view.rerender(
    <RenderedMediaViewer
      view={videoView()}
      workspaceRoot={ROOT}
      currentTimeS={3}
      playbackRate={1.5}
      onSeekTime={onSeekTime}
      onTimeUpdate={onTimeUpdate}
      onPlaybackChange={onPlaybackChange}
    />,
  );
  await waitFor(() => expect(video?.currentTime).toBeCloseTo(2));

  video!.currentTime = 3;
  fireEvent.timeUpdate(video!);
  expect(onTimeUpdate).toHaveBeenCalledWith(4);
  expect(onSeekTime).toHaveBeenCalledWith(4);

  fireEvent.change(screen.getByLabelText('引擎渲染视频时间轴'), { target: { value: '2' } });
  expect(onSeekTime).toHaveBeenLastCalledWith(3);

  fireEvent.click(screen.getByRole('tab', { name: '俯视' }));
  await waitFor(() => expect(mock.open).toHaveBeenCalledWith(`${ARTIFACT_ROOT}/runs/run-a/media/top.mp4`, ARTIFACT_ROOT));
  const nextVideo = view.container.querySelector('video');
  await waitFor(() => expect(nextVideo?.getAttribute('src')).toBe('https://media.invalid/top'));
  await waitFor(() => expect((screen.getByRole('button', { name: '播放引擎渲染视频' }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole('button', { name: '播放引擎渲染视频' }));
  expect(onPlaybackChange).toHaveBeenCalledWith(true);
});

it('shows an honest failure and reconnects the same video after a retry', async () => {
  mock.open.mockRejectedValueOnce(new Error('ENOENT: no such file or directory'))
    .mockResolvedValueOnce({ url: 'https://media.invalid/retried', release: vi.fn() });
  const view = render(<RenderedMediaViewer view={videoView()} workspaceRoot={ROOT} />);
  expect(await screen.findByText(/找不到文件/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '重试加载' }));
  await waitFor(() => expect(view.container.querySelector('video')?.getAttribute('src')).toBe('https://media.invalid/retried'));
});

it('offers compatibility playback after a direct video decode failure', async () => {
  mock.open.mockResolvedValue({ url: 'https://media.invalid/direct', release: vi.fn() });
  mock.compatible.mockResolvedValue({ url: 'https://media.invalid/compat', mode: 'hls', release: vi.fn() });
  const view = render(<RenderedMediaViewer view={videoView()} workspaceRoot={ROOT} />);
  const video = view.container.querySelector('video');
  await waitFor(() => expect(video?.getAttribute('src')).toBe('https://media.invalid/direct'));
  fireEvent.error(video!);
  expect(await screen.findByText(/无法直接解码/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '兼容播放' }));
  await waitFor(() => expect(mock.compatible).toHaveBeenCalledWith(`${ARTIFACT_ROOT}/runs/run-a/media/side.mp4`, ARTIFACT_ROOT, expect.any(AbortSignal)));
  await waitFor(() => expect(view.container.querySelector('video')?.getAttribute('src')).toBe('https://media.invalid/compat'));
});

it('highlights the keyframe under the parent clock and seeks on click', async () => {
  const onSeekTime = vi.fn();
  render(<RenderedMediaViewer view={filmstrip()} workspaceRoot={ROOT} currentTimeS={0.75} onSeekTime={onSeekTime} />);

  await waitFor(() => expect(mock.read).toHaveBeenCalledTimes(3));
  const frameB = screen.getByRole('button', { name: /关键帧 帧 B/ });
  expect(frameB.getAttribute('aria-current')).toBe('true');
  expect(screen.getByRole('button', { name: /关键帧 帧 A/ }).getAttribute('aria-current')).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: /关键帧 帧 C/ }));
  expect(onSeekTime).toHaveBeenCalledWith(1);
  fireEvent.change(screen.getByLabelText('关键帧时间轴'), { target: { value: '1.25' } });
  expect(onSeekTime).toHaveBeenLastCalledWith(1.25);
});

it('defers transport commands to the parent when the session owns playback', async () => {
  mock.open.mockResolvedValue({ url: 'https://media.invalid/owned', release: vi.fn() });
  const onPlaybackChange = vi.fn();
  const view = render(
    <RenderedMediaViewer view={videoView()} workspaceRoot={ROOT} playing={false} onPlaybackChange={onPlaybackChange} />,
  );
  await waitFor(() => expect(view.container.querySelector('video')?.getAttribute('src')).toBe('https://media.invalid/owned'));
  const video = view.container.querySelector('video')!;

  fireEvent.click(screen.getByRole('button', { name: '播放引擎渲染视频' }));
  expect(onPlaybackChange).toHaveBeenCalledWith(true);
  expect(video.paused).toBe(true);

  view.rerender(
    <RenderedMediaViewer view={videoView()} workspaceRoot={ROOT} playing onPlaybackChange={onPlaybackChange} />,
  );
  await waitFor(() => expect(video.paused).toBe(false));
});

it('switches cameras in an image grid and seeks from a cell', async () => {
  const onSeekTime = vi.fn();
  const view: RenderedMediaView = {    kind: 'rendered-media',
    id: 'media-grid',
    title: '多机位网格',
    runId: 'run-a',
    mediaKind: 'image-grid',
    items: [
      { path: '.trylo/out/embodiment/runs/run-a/media/side/key_000.jpg', label: '侧视起始', tStartS: 0, camera: '侧视' },
      { path: '.trylo/out/embodiment/runs/run-a/media/side/key_001.jpg', label: '侧视接触', tStartS: 1, camera: '侧视' },
      { path: '.trylo/out/embodiment/runs/run-a/media/top/key_000.jpg', label: '俯视接触', tStartS: 0.5, camera: '俯视' },
    ],
  };
  render(<RenderedMediaViewer view={view} workspaceRoot={ROOT} currentTimeS={0.9} onSeekTime={onSeekTime} />);

  expect(await screen.findAllByRole('img')).toHaveLength(3);
  expect(screen.getByRole('tab', { name: '全部机位' }).getAttribute('aria-selected')).toBe('true');
  expect(screen.getByRole('button', { name: /关键帧 侧视接触/ }).getAttribute('aria-current')).toBe('true');

  fireEvent.click(screen.getByRole('tab', { name: '俯视' }));
  await waitFor(() => expect(screen.getAllByRole('img')).toHaveLength(1));
  fireEvent.click(screen.getByRole('button', { name: /关键帧 俯视接触/ }));
  expect(onSeekTime).toHaveBeenCalledWith(0.5);
});

it('rejects traversal and absolute manifest paths before any byte read', async () => {
  const view = filmstrip({
    items: [
      { path: '.trylo/out/embodiment/runs/run-a/../../secret.jpg', label: '越界帧' },
      { path: '/etc/passwd', label: '绝对路径帧' },
    ],
  });
  render(<RenderedMediaViewer view={view} workspaceRoot={ROOT} />);

  expect(await screen.findByText(/路径包含越界段/)).toBeTruthy();
  expect(screen.getByText(/路径不在受控产物目录/)).toBeTruthy();
  expect(mock.read).not.toHaveBeenCalled();
});

it('refuses relative allowed roots and reports missing keyframe files', async () => {
  const view = render(<RenderedMediaViewer view={filmstrip({ items: [filmstrip().items[0]!] })} workspaceRoot={ROOT} allowedRoot="relative-root" />);
  expect(await screen.findByText(/受控产物绝对根目录/)).toBeTruthy();
  expect(mock.read).not.toHaveBeenCalled();
  view.unmount();

  mock.read.mockRejectedValue(new Error('目标不存在或不可访问 (D:/proj/.trylo/out/embodiment/runs/run-a/media/side/key_000.jpg)'));
  render(<RenderedMediaViewer view={filmstrip({ items: [filmstrip().items[0]!] })} workspaceRoot={ROOT} />);
  expect(await screen.findByText(/找不到引擎渲染文件/)).toBeTruthy();
  expect(mock.read).toHaveBeenCalledWith(`${ARTIFACT_ROOT}/runs/run-a/media/side/key_000.jpg`, ARTIFACT_ROOT);
});

it('announces the WebGL2 fallback and releases frame URLs on unmount', async () => {
  const createObjectURL = vi.fn(() => `blob:fallback-${++blobCount}`);
  const revokeObjectURL = vi.fn();
  vi.stubGlobal('URL', { createObjectURL, revokeObjectURL });
  const view = render(
    <RenderedMediaViewer
      view={filmstrip({ items: [filmstrip().items[0]!] })}
      workspaceRoot={ROOT}
      fallbackReason="webgl2-unavailable"
    />,
  );

  expect(screen.getByText(/当前环境不支持 WebGL2/)).toBeTruthy();
  expect(view.container.querySelector('.embodiment-media')?.getAttribute('data-media-kind')).toBe('filmstrip');
  await screen.findByRole('img');
  view.unmount();
  expect(revokeObjectURL).toHaveBeenCalledWith('blob:fallback-1');
});

it('states honestly when the media view has no items', () => {
  render(<RenderedMediaViewer view={filmstrip({ items: [] })} workspaceRoot={ROOT} />);
  expect(screen.getByText(/没有可展示的引擎渲染产物/)).toBeTruthy();
});
