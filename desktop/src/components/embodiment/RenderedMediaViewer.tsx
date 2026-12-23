// Trylo Desktop — rendered-media modality for effect-driven embodiment previews.
//
// This viewer is a controlled consumer of the session clock: the parent passes
// `currentTimeS` in and receives `onSeekTime` out. Video uses the same host
// media boundary as MediaPreview (`openPreviewMedia` / `attachMediaPlayback`)
// because MediaPreview owns an unexported element and cannot be scrubbed by a
// parent clock. Keyframes use `readPreviewBinary`, the only preview byte path.
//
// Manifest paths are workspace-relative POSIX text under `.trylo/out/embodiment`.
// We re-check the lexical prefix here and still pass `allowedRoot` to the host,
// which canonicalizes and proves real containment. A path is never treated as
// trusted merely because the manifest validator saw it first.

import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { ChevronLeft, ChevronRight, Pause, Play, TriangleAlert } from 'lucide-react';
import { openCompatibleMedia, openPreviewMedia } from '../../host-adapter/preview/media';
import { readPreviewBinary } from '../../host-adapter/preview/resources';
import { previewImageFormat } from '../../preview/image-format';
import { attachMediaPlayback } from '../preview/media-playback';
import { PreviewFailure, previewErrorMessage } from '../preview/PreviewFailure';
import { previewExtOf } from '../preview/previewKind';
import type { RenderedMediaItem, RenderedMediaView } from './types';

const ARTIFACT_PREFIX = '.trylo/out/embodiment/';
const ABSOLUTE_ROOT = /^(?:[a-zA-Z]:[\\/]|\\\\|\/)/;
const SEEK_TOLERANCE_S = 0.12;
const ALL_CAMERAS = '*';

export type RenderedMediaFallbackReason = 'webgl2-unavailable' | 'webgl-context-lost' | 'manual';

export interface RenderedMediaViewerProps {
  readonly view: RenderedMediaView;
  /** Absolute host project root; `allowedRoot` defaults beneath its `.trylo/out`. */
  readonly workspaceRoot: string;
  /** Absolute controlled artifact root. Defaults to `<workspaceRoot>/.trylo/out/embodiment`. */
  readonly allowedRoot?: string;
  /** Session clock in simulated seconds; omit for standalone use. */
  readonly currentTimeS?: number;
  /** Session playback state; omit to let this viewer own its local transport. */
  readonly playing?: boolean;
  readonly playbackRate?: number;
  /** Present when this viewer replaces a renderer that lost WebGL2. */
  readonly fallbackReason?: RenderedMediaFallbackReason;
  readonly className?: string;
  readonly onSeekTime?: (timeS: number) => void;
  readonly onTimeUpdate?: (timeS: number) => void;
  readonly onPlaybackChange?: (playing: boolean) => void;
}

type ArtifactResolution =
  | { readonly ok: true; readonly filePath: string }
  | { readonly ok: false; readonly reason: string };

/** Colons double as NTFS ADS separators; control characters never reach a host path. */
function hasForbiddenCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 32 || code === 127 || character === ':') return true;
  }
  return false;
}

/** Lexical gate before IPC. The host repeats containment with real paths. */
function resolveArtifactPath(artifactPath: string, allowedRoot: string): ArtifactResolution {
  const path = artifactPath.trim();
  if (!path.startsWith(ARTIFACT_PREFIX)) {
    return { ok: false, reason: '路径不在受控产物目录 .trylo/out/embodiment 内，已拒绝读取。' };
  }
  const relative = path.slice(ARTIFACT_PREFIX.length);
  if (!relative || relative.endsWith('/') || relative.includes('\\') || hasForbiddenCharacter(relative)) {
    return { ok: false, reason: '路径包含非法字符或空段，已拒绝读取。' };
  }
  for (const segment of relative.split('/')) {
    if (!segment || segment === '.' || segment === '..') {
      return { ok: false, reason: '路径包含越界段，已拒绝读取。' };
    }
  }
  if (!allowedRoot || !ABSOLUTE_ROOT.test(allowedRoot)) {
    return { ok: false, reason: '缺少可用的受控产物绝对根目录。' };
  }
  const root = allowedRoot.replace(/\\/g, '/').replace(/\/+$/, '');
  return { ok: true, filePath: `${root}/${relative}` };
}

function artifactRootOf(workspaceRoot: string, allowedRoot?: string): string {
  if (allowedRoot) return allowedRoot;
  const root = workspaceRoot.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  return root ? `${root}/.trylo/out/embodiment` : '';
}

function formatSeconds(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) return '—';
  const sign = value < 0 ? '-' : '';
  const absolute = Math.abs(value);
  if (absolute < 60) return `${sign}${absolute.toFixed(2)} s`;
  const minutes = Math.floor(absolute / 60);
  const seconds = absolute - minutes * 60;
  return `${sign}${minutes}:${seconds.toFixed(1).padStart(4, '0')}`;
}

/** Host containment errors are already honest; make the missing-file case plain. */
function artifactErrorMessage(raw: string): string {
  if (/目标不存在|目标不可访问/.test(raw)) return '找不到引擎渲染文件，它可能已被移动或删除。';
  return previewErrorMessage(raw);
}

function seekTimeOf(item: RenderedMediaItem): number | undefined {
  return item.tStartS ?? item.tEndS;
}

function activeFrameIndex(items: readonly RenderedMediaItem[], timeS: number): number {
  let best = -1;
  let bestDistance = Number.POSITIVE_INFINITY;
  items.forEach((item, index) => {
    const start = item.tStartS ?? item.tEndS;
    const end = item.tEndS ?? item.tStartS;
    if (start === undefined || end === undefined) return;
    const distance = timeS < start ? start - timeS : timeS > end ? timeS - end : 0;
    if (distance < bestDistance - 1e-9) {
      best = index;
      bestDistance = distance;
    }
  });
  return best;
}

/** One active keyframe per camera so an all-camera grid highlights every angle. */
function activeFrameSet(groups: readonly CameraGroup[], timeS: number): Set<RenderedMediaItem> {
  const active = new Set<RenderedMediaItem>();
  for (const group of groups) {
    const ordered = sortByTime(group.items);
    const index = activeFrameIndex(ordered, timeS);
    const item = index >= 0 ? ordered[index] : undefined;
    if (item) active.add(item);
  }
  return active;
}

interface CameraGroup {
  readonly key: string;
  readonly label: string;
  readonly items: RenderedMediaItem[];
}

/** Prefer the publisher's human camera label in a frame label (`侧视 · t=…`). */
function displayCameraLabel(item: RenderedMediaItem | undefined, key: string): string {
  const human = /^(.+?)\s*·\s*t=[\d.eE+-]+s\b/.exec(item?.label ?? '')?.[1]?.trim();
  return human || key || '默认机位';
}

function groupByCamera(items: readonly RenderedMediaItem[]): CameraGroup[] {
  const groups = new Map<string, CameraGroup>();
  for (const item of items) {
    const key = item.camera?.trim() ?? '';
    const group = groups.get(key) ?? { key, label: displayCameraLabel(item, key), items: [] };
    group.items.push(item);
    groups.set(key, group);
  }
  return [...groups.values()];
}

function sortByTime(items: readonly RenderedMediaItem[]): RenderedMediaItem[] {
  return [...items].sort((left, right) => (seekTimeOf(left) ?? 0) - (seekTimeOf(right) ?? 0));
}

type ImageState =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly url: string }
  | { readonly status: 'error'; readonly message: string };

function FrameImage({ filePath, allowedRoot, alt }: {
  filePath: string; allowedRoot: string; alt: string;
}): ReactElement {
  const key = `${allowedRoot}\0${filePath}`;
  const [loaded, setLoaded] = useState<{ key: string; state: ImageState }>({ key: '', state: { status: 'loading' } });

  useEffect(() => {
    let cancelled = false;
    let objectUrl: string | undefined;
    setLoaded({ key, state: { status: 'loading' } });
    void readPreviewBinary(filePath, allowedRoot)
      .then((bytes) => {
        if (cancelled) return;
        if (bytes.length === 0) throw new Error('引擎渲染帧为空文件。');
        const format = previewImageFormat(previewExtOf(filePath), bytes.subarray(0, 8192));
        if (!format) throw new Error('该引擎渲染帧的图像格式不受支持。');
        objectUrl = URL.createObjectURL(new Blob([bytes as BlobPart], { type: format.mime }));
        setLoaded({ key, state: { status: 'ready', url: objectUrl } });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        const message = artifactErrorMessage(error instanceof Error ? error.message : String(error));
        setLoaded({ key, state: { status: 'error', message } });
      });
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [filePath, allowedRoot, key]);

  const state: ImageState = loaded.key === key ? loaded.state : { status: 'loading' };
  if (state.status === 'loading') {
    return <span className="embodiment-media__frame-state" role="status" aria-label={`正在加载 ${alt}`}>…</span>;
  }
  if (state.status === 'error') {
    return <span className="embodiment-media__frame-state embodiment-media__frame-state--error" role="alert">无法加载：{state.message}</span>;
  }
  return <img className="embodiment-media__frame-image" src={state.url} alt={alt} loading="lazy" draggable={false} />;
}

interface FrameTileProps {
  item: RenderedMediaItem;
  resolution: ArtifactResolution;
  active: boolean;
  variant: 'strip' | 'grid';
  allowedRoot: string;
  showCamera: boolean;
  onSeek: (timeS: number) => void;
}

function FrameTile({ item, resolution, active, variant, allowedRoot, showCamera, onSeek }: FrameTileProps): ReactElement {
  const target = seekTimeOf(item);
  const timeLabel = formatSeconds(item.tStartS ?? item.tEndS);
  if (!resolution.ok) {
    return <li className="embodiment-media__tile embodiment-media__tile--rejected" role="alert">{resolution.reason}</li>;
  }
  return (
    <li className={`embodiment-media__tile embodiment-media__tile--${variant}`} data-active={active ? 'true' : undefined}>
      <button
        type="button"
        className="embodiment-media__tile-button"
        aria-current={active ? 'true' : undefined}
        aria-label={`关键帧 ${item.label}${showCamera && item.camera ? `（${item.camera}）` : ''}${timeLabel === '—' ? '' : `，${timeLabel}`}`}
        disabled={target === undefined}
        onClick={() => { if (target !== undefined) onSeek(target); }}
      >
        <FrameImage filePath={resolution.filePath} allowedRoot={allowedRoot} alt={`${item.label} ${timeLabel}`} />
        <span className="embodiment-media__tile-label">{item.label}</span>
        {showCamera && item.camera && <span className="embodiment-media__tile-camera">{item.camera}</span>}
        <span className="embodiment-media__tile-time">{timeLabel}</span>
      </button>
    </li>
  );
}

type SourceState =
  | { readonly status: 'loading' }
  | { readonly status: 'ready' }
  | { readonly status: 'error'; readonly message: string };

interface VideoSurfaceProps {
  item: RenderedMediaItem;
  filePath: string;
  allowedRoot: string;
  timeS?: number;
  playing?: boolean;
  playbackRate: number;
  onSeekTime?: (timeS: number) => void;
  onTimeUpdate?: (timeS: number) => void;
  onPlaybackChange?: (playing: boolean) => void;
}

function VideoSurface({
  item, filePath, allowedRoot, timeS, playing, playbackRate, onSeekTime, onTimeUpdate, onPlaybackChange,
}: VideoSurfaceProps): ReactElement {
  const elementRef = useRef<HTMLVideoElement | null>(null);
  const releaseRef = useRef<() => void>(() => {});
  const detachRef = useRef<() => void>(() => {});
  const pendingSeekRef = useRef<number | null>(null);
  const resumeRef = useRef<{ mediaTimeS: number; playing: boolean } | null>(null);
  const [source, setSource] = useState<SourceState>({ status: 'loading' });
  const [compatible, setCompatible] = useState(false);
  const [retryToken, setRetryToken] = useState(0);
  const [durationS, setDurationS] = useState(Number.NaN);
  const [mediaTimeS, setMediaTimeS] = useState(0);
  const [localPlaying, setLocalPlaying] = useState(false);
  const [notice, setNotice] = useState('');
  const offsetS = item.tStartS ?? 0;
  const rate = Number.isFinite(playbackRate) && playbackRate > 0 ? playbackRate : 1;

  const closeSource = (): void => {
    detachRef.current();
    detachRef.current = () => {};
    releaseRef.current();
    releaseRef.current = () => {};
    const element = elementRef.current;
    if (element) {
      element.pause();
      element.removeAttribute('src');
      element.load();
    }
  };

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    const element = elementRef.current;
    setSource({ status: 'loading' });
    setNotice('');

    const cleanup = (): void => {
      cancelled = true;
      controller.abort();
      closeSource();
    };
    const fail = (error: unknown): void => {
      if (cancelled) return;
      cleanup();
      setSource({ status: 'error', message: artifactErrorMessage(error instanceof Error ? error.message : String(error)) });
    };
    const opening = compatible
      ? openCompatibleMedia(filePath, allowedRoot, controller.signal)
      : openPreviewMedia(filePath, allowedRoot);
    void opening.then(async (result) => {
      if (cancelled || controller.signal.aborted) {
        result.release();
        return;
      }
      releaseRef.current = result.release;
      if (!element) {
        setSource({ status: 'ready' });
        return;
      }
      try {
        const detach = await attachMediaPlayback(element, result, controller.signal, (message) => {
          if (cancelled) return;
          cleanup();
          setSource({ status: 'error', message });
        });
        if (cancelled) {
          detach();
          return;
        }
        detachRef.current = detach;
        setSource({ status: 'ready' });
      } catch (error) {
        fail(error);
      }
    }, fail);

    return cleanup;
  }, [filePath, allowedRoot, compatible, retryToken]);

  useEffect(() => {
    const element = elementRef.current;
    if (!element) return;
    element.playbackRate = rate;
  }, [rate, source.status]);

  useEffect(() => {
    const element = elementRef.current;
    if (!element || source.status !== 'ready' || timeS === undefined || !Number.isFinite(timeS)) return;
    const requested = Math.max(0, timeS - offsetS);
    const bounded = Number.isFinite(element.duration) && element.duration > 0
      ? Math.min(requested, element.duration)
      : requested;
    if (Math.abs(element.currentTime - bounded) > SEEK_TOLERANCE_S) {
      pendingSeekRef.current = bounded;
      element.currentTime = bounded;
      setMediaTimeS(bounded);
    }
  }, [timeS, offsetS, source.status, durationS]);

  useEffect(() => {
    const element = elementRef.current;
    if (!element || source.status !== 'ready' || playing === undefined) return;
    if (playing && element.paused) {
      void element.play().catch((error: unknown) => {
        if (error instanceof Error && error.name === 'AbortError') return;
        setNotice('无法自动开始播放，请点击视频播放按钮。');
      });
    } else if (!playing && !element.paused) {
      element.pause();
    }
  }, [playing, source.status]);

  const handleLoadedMetadata = (): void => {
    const element = elementRef.current;
    if (!element) return;
    setDurationS(element.duration);
    element.playbackRate = rate;
    const resume = resumeRef.current;
    if (resume) {
      element.currentTime = Number.isFinite(element.duration)
        ? Math.min(resume.mediaTimeS, element.duration)
        : resume.mediaTimeS;
      if (resume.playing) void element.play().catch(() => {});
      resumeRef.current = null;
    }
    setMediaTimeS(element.currentTime);
  };

  const handleTimeUpdate = (): void => {
    const element = elementRef.current;
    if (!element) return;
    const simTimeS = element.currentTime + offsetS;
    setMediaTimeS(element.currentTime);
    onTimeUpdate?.(simTimeS);
    const pending = pendingSeekRef.current;
    if (pending !== null) {
      pendingSeekRef.current = null;
      if (Math.abs(element.currentTime - pending) <= SEEK_TOLERANCE_S) return;
    }
    if (timeS === undefined || !Number.isFinite(timeS) || Math.abs(simTimeS - timeS) > SEEK_TOLERANCE_S) {
      onSeekTime?.(simTimeS);
    }
  };

  const handleSeeked = (): void => {
    const element = elementRef.current;
    if (!element) return;
    pendingSeekRef.current = null;
    setMediaTimeS(element.currentTime);
  };

  const handleError = (): void => {
    const element = elementRef.current;
    if (!element || !element.getAttribute('src')) return;
    closeSource();
    setSource({
      status: 'error',
      message: compatible
        ? '兼容播放失败，请重新加载。文件可能损坏，或编码暂不支持。'
        : '该引擎渲染视频无法直接解码，可尝试兼容播放，或确认编码为 H.264。',
    });
  };

  const togglePlayback = (): void => {
    const element = elementRef.current;
    if (!element || source.status !== 'ready') return;
    if (playing !== undefined) {
      onPlaybackChange?.(element.paused);
      return;
    }
    const next = element.paused;
    if (next) {
      void element.play().catch((error: unknown) => {
        if (error instanceof Error && error.name === 'AbortError') return;
        setNotice('播放未能开始，请重试或检查系统媒体组件。');
      });
    } else {
      element.pause();
    }
    setLocalPlaying(next);
    onPlaybackChange?.(next);
  };

  const seekToMedia = (value: number): void => {
    const element = elementRef.current;
    if (!element) return;
    const maximum = sliderMaxOf(durationS, item);
    const bounded = maximum > 0 ? Math.max(0, Math.min(value, maximum)) : Math.max(0, value);
    pendingSeekRef.current = bounded;
    element.currentTime = bounded;
    setMediaTimeS(bounded);
    onSeekTime?.(bounded + offsetS);
  };

  const switchCompatibility = (): void => {
    const element = elementRef.current;
    resumeRef.current = { mediaTimeS: element?.currentTime ?? 0, playing: localPlaying };
    setSource({ status: 'loading' });
    setCompatible(true);
  };

  const sliderMax = sliderMaxOf(durationS, item);
  const sliderValue = sliderMax > 0 ? Math.min(mediaTimeS, sliderMax) : 0;
  const endTimeS = item.tEndS ?? (Number.isFinite(durationS) ? offsetS + durationS : undefined);
  const isPlaying = playing ?? localPlaying;

  return (
    <div className="embodiment-media__video-surface">
      <p className="embodiment-media__video-label">
        {item.label}{item.camera ? ` · ${item.camera}` : ''}
      </p>
      {source.status === 'loading' && <p className="embodiment-media__status" role="status">正在读取引擎渲染视频…</p>}
      {source.status === 'error'
        ? <PreviewFailure error={source.message}>
            <div className="embodiment-media__actions">
              <button type="button" onClick={() => { setSource({ status: 'loading' }); setRetryToken((value) => value + 1); }}>重试加载</button>
              {!compatible && <button type="button" onClick={switchCompatibility}>兼容播放</button>}
            </div>
          </PreviewFailure>
        : <video
            ref={elementRef}
            className="embodiment-media__video"
            playsInline
            preload="metadata"
            hidden={source.status !== 'ready'}
            onLoadedMetadata={handleLoadedMetadata}
            onDurationChange={() => { const element = elementRef.current; if (element) setDurationS(element.duration); }}
            onTimeUpdate={handleTimeUpdate}
            onSeeked={handleSeeked}
            onPlay={() => setLocalPlaying(true)}
            onPause={() => setLocalPlaying(false)}
            onEnded={() => {
              setLocalPlaying(false);
              const element = elementRef.current;
              if (element) setMediaTimeS(element.currentTime);
              onPlaybackChange?.(false);
            }}
            onError={handleError}
          />}
      {notice && <p className="embodiment-media__status" role="status">{notice}</p>}
      <div className="embodiment-media__transport" role="group" aria-label="引擎渲染视频播放控制">
        <button
          type="button"
          className="embodiment-media__play"
          aria-label={isPlaying ? '暂停引擎渲染视频' : '播放引擎渲染视频'}
          disabled={source.status !== 'ready'}
          onClick={togglePlayback}
        >
          {isPlaying ? <Pause size={16} /> : <Play size={16} />}
        </button>
        <span className="embodiment-media__clock">
          {formatSeconds(offsetS + mediaTimeS)} / {formatSeconds(endTimeS)}
        </span>
        <input
          className="embodiment-media__scrub"
          type="range"
          min={0}
          max={sliderMax > 0 ? sliderMax : 1}
          step={0.01}
          value={sliderValue}
          disabled={sliderMax <= 0}
          aria-label="引擎渲染视频时间轴"
          aria-valuetext={`${formatSeconds(offsetS + mediaTimeS)}，共 ${formatSeconds(endTimeS)}`}
          onChange={(event) => seekToMedia(Number(event.target.value))}
        />
      </div>
    </div>
  );
}

function sliderMaxOf(durationS: number, item: RenderedMediaItem): number {
  if (Number.isFinite(durationS) && durationS > 0) return durationS;
  if (item.tStartS !== undefined && item.tEndS !== undefined && item.tEndS > item.tStartS) {
    return item.tEndS - item.tStartS;
  }
  return 0;
}

const MEDIA_KIND_LABEL: Record<RenderedMediaView['mediaKind'], string> = {
  video: '引擎渲染视频',
  filmstrip: '引擎关键帧',
  'image-grid': '引擎多机位图像',
};

const FALLBACK_TEXT: Record<RenderedMediaFallbackReason, string> = {
  'webgl2-unavailable': '当前环境不支持 WebGL2，已自动使用引擎渲染画面作为视觉回退。',
  'webgl-context-lost': 'WebGL 上下文已丢失，已切换为引擎渲染画面回退。',
  manual: '当前以引擎渲染画面作为视觉回退。',
};

export function RenderedMediaViewer({
  view, workspaceRoot, allowedRoot, currentTimeS, playing, playbackRate = 1, fallbackReason,
  className, onSeekTime, onTimeUpdate, onPlaybackChange,
}: RenderedMediaViewerProps): ReactElement {
  const artifactRoot = artifactRootOf(workspaceRoot, allowedRoot);
  const groups = useMemo(() => groupByCamera(view.items), [view.items]);
  const [cameraKey, setCameraKey] = useState(() => (view.mediaKind === 'image-grid' && groups.length > 1 ? ALL_CAMERAS : ''));
  const [segmentIndex, setSegmentIndex] = useState(0);
  const showingAllCameras = view.mediaKind === 'image-grid' && groups.length > 1 && cameraKey === ALL_CAMERAS;
  const activeGroup = groups.find((group) => group.key === cameraKey) ?? groups[0];
  const frames = useMemo(
    () => sortByTime(showingAllCameras ? view.items : activeGroup?.items ?? []),
    [activeGroup, showingAllCameras, view.items],
  );
  const [localTimeS, setLocalTimeS] = useState(() => view.items[0]?.tStartS ?? 0);
  const clockTimeS = currentTimeS !== undefined && Number.isFinite(currentTimeS) ? currentTimeS : localTimeS;
  const activeIndex = activeFrameIndex(frames, clockTimeS);
  const activeItems = useMemo(() => activeFrameSet(groups, clockTimeS), [groups, clockTimeS]);
  const seekTo = useCallback((timeS: number) => {
    setLocalTimeS(timeS);
    onSeekTime?.(timeS);
  }, [onSeekTime]);

  const stepFrame = (delta: number): void => {
    const target = activeIndex >= 0 ? frames[activeIndex + delta] : frames[delta > 0 ? 0 : -1];
    const timeS = target ? seekTimeOf(target) : undefined;
    if (timeS !== undefined) seekTo(timeS);
  };

  const renderTile = (item: RenderedMediaItem, index: number, variant: 'strip' | 'grid'): ReactElement => (
    <FrameTile
      key={`${item.path}\0${index}`}
      item={item}
      resolution={resolveArtifactPath(item.path, artifactRoot)}
      active={activeItems.has(item)}
      variant={variant}
      allowedRoot={artifactRoot}
      showCamera={showingAllCameras}
      onSeek={seekTo}
    />
  );

  const timeRange = useMemo(() => {
    const values = frames.flatMap((item) => [item.tStartS, item.tEndS].filter((value): value is number => value !== undefined && Number.isFinite(value)));
    if (values.length === 0) return null;
    return { min: Math.min(...values), max: Math.max(...values) };
  }, [frames]);

  const videoItems = frames;
  const videoIndex = Math.min(segmentIndex, Math.max(0, videoItems.length - 1));
  const videoItem = videoItems[videoIndex];
  const videoResolution = videoItem ? resolveArtifactPath(videoItem.path, artifactRoot) : null;

  return (
    <section
      className={`embodiment-media${className ? ` ${className}` : ''}`}
      data-media-kind={view.mediaKind}
      aria-label={`${view.title}（引擎渲染媒体）`}
    >
      <header className="embodiment-media__header">
        <h3 className="embodiment-media__title">{view.title}</h3>
        <span className="embodiment-media__kind">{MEDIA_KIND_LABEL[view.mediaKind]}</span>
      </header>
      {fallbackReason && (
        <p className="embodiment-media__fallback" role="status">
          <TriangleAlert size={14} aria-hidden="true" />
          {FALLBACK_TEXT[fallbackReason]}
        </p>
      )}
      {groups.length > 1 && (
        <div className="embodiment-media__tabs" role="tablist" aria-label="引擎渲染机位">
          {view.mediaKind === 'image-grid' && (
            <button
              type="button"
              role="tab"
              className="embodiment-media__tab"
              aria-selected={showingAllCameras}
              data-active={showingAllCameras ? 'true' : undefined}
              onClick={() => { setCameraKey(ALL_CAMERAS); setSegmentIndex(0); }}
            >
              全部机位
            </button>
          )}
          {groups.map((group) => (
            <button
              key={group.key || 'default'}
              type="button"
              role="tab"
              className="embodiment-media__tab"
              aria-selected={!showingAllCameras && group === activeGroup}
              data-active={!showingAllCameras && group === activeGroup ? 'true' : undefined}
              onClick={() => { setCameraKey(group.key); setSegmentIndex(0); }}
            >
              {group.label}
            </button>
          ))}
        </div>
      )}
      {!videoItem && frames.length === 0 ? (
        <p className="embodiment-media__empty" role="status">此视图没有可展示的引擎渲染产物。</p>
      ) : view.mediaKind === 'video' && videoItem && videoResolution ? (
        <>
          {videoItems.length > 1 && (
            <label className="embodiment-media__segment">
              视频片段
              <select
                aria-label="引擎渲染视频片段"
                value={videoIndex}
                onChange={(event) => setSegmentIndex(Number(event.target.value))}
              >
                {videoItems.map((item, index) => (
                  <option key={`${item.path}\0${index}`} value={index}>{item.label}</option>
                ))}
              </select>
            </label>
          )}
          {videoResolution.ok ? (
            <VideoSurface
              key={videoItem.path}
              item={videoItem}
              filePath={videoResolution.filePath}
              allowedRoot={artifactRoot}
              timeS={currentTimeS}
              playing={playing}
              playbackRate={playbackRate}
              onSeekTime={onSeekTime}
              onTimeUpdate={onTimeUpdate}
              onPlaybackChange={onPlaybackChange}
            />
          ) : (
            <p className="embodiment-media__path-error" role="alert">{videoResolution.reason}</p>
          )}
        </>
      ) : view.mediaKind === 'filmstrip' ? (
        <>
          {timeRange && timeRange.max > timeRange.min && (
            <input
              className="embodiment-media__range"
              type="range"
              min={timeRange.min}
              max={timeRange.max}
              step={0.01}
              value={Math.min(Math.max(clockTimeS, timeRange.min), timeRange.max)}
              aria-label="关键帧时间轴"
              aria-valuetext={formatSeconds(clockTimeS)}
              onChange={(event) => seekTo(Number(event.target.value))}
            />
          )}
          <div className="embodiment-media__frame-nav">
            <button type="button" aria-label="上一关键帧" disabled={activeIndex <= 0} onClick={() => stepFrame(-1)}><ChevronLeft size={15} /></button>
            <button type="button" aria-label="下一关键帧" disabled={activeIndex < 0 || activeIndex >= frames.length - 1} onClick={() => stepFrame(1)}><ChevronRight size={15} /></button>
          </div>
          <ol className="embodiment-media__strip" aria-label={`${view.title} 关键帧时间条`}>
            {frames.map((item, index) => renderTile(item, index, 'strip'))}
          </ol>
        </>
      ) : (
        <ol className="embodiment-media__grid" aria-label={`${view.title} 多机位图像网格`}>
          {frames.map((item, index) => renderTile(item, index, 'grid'))}
        </ol>
      )}
    </section>
  );
}
