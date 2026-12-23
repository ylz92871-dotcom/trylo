import { relativeArtifactPath } from '../../results/artifact-paths';

export type Cut = { start: number; end: number; note: string };
export const millis = (time: number): number => Math.round(time * 1000) / 1000;
export function cutTime(value: number): string {
  const ms = Math.round(value * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  const hours = Math.floor(ms / 3600000);
  return (hours ? pad(hours) + ':' : '') + pad(Math.floor(ms / 60000) % 60) + ':' +
    pad(Math.floor(ms / 1000) % 60) + '.' + String(ms % 1000).padStart(3, '0');
}

export function sourcePath(file: string, root?: string): string | undefined {
  const path = relativeArtifactPath(file, root) ?? file.replaceAll('\\', '/');
  if (path.startsWith('/') || /[:\0-\x1f]/.test(path) || path.split('/').some(p => !p || p === '.' || p === '..')) return;
  return path;
}

// Published edits place <name>.mp4 beside project.json. A standalone MP4
// has no implicit project. Generating a request never reads either file.
export function projectForVideo(path: string): string | undefined {
  if (!/^\.trylo\/out\/media\/([^/]+)\.edit\/\1\.mp4$/i.test(path)) return;
  return path.slice(0, path.lastIndexOf('/') + 1) + 'project.json';
}

function intervals(items: readonly Cut[]) {
  return items.map(({ start, end }) => ({
    start, duration: Math.floor((end - start) * 1e6 + 1e-7) / 1e6,
  }));
}

export function projectRanges(path: string, items: readonly Cut[]): string {
  return JSON.stringify({ path, ranges: intervals(items) }, null, 2);
}

export function editList(path: string, items: readonly Cut[], video?: HTMLVideoElement): string {
  const clips = intervals(items).map(range => ({ path, ...range }));
  const dimensions = video && video.videoWidth > 1 && video.videoHeight > 1 ? {
    width: video.videoWidth - video.videoWidth % 2, height: video.videoHeight - video.videoHeight % 2,
  } : {};
  return JSON.stringify({ saveProject: true, ...dimensions, clips }, null, 2);
}

export function reviewNotes(path: string, items: readonly Cut[]): string {
  const notes = items.flatMap(({ note, start, end }, i) =>
    note.trim() ? [`第 ${i + 1} 段  ${cutTime(start)}–${cutTime(end)}  ${note.trim()}`] : []);
  return [path, ...notes].join('\n');
}

// The mounted decoder already owns a scoped stream. Preview in place without
// minting new URLs or creating a second player that could outlive the workspace.
export function audition(media: HTMLMediaElement, items: readonly Cut[],
  onPart: (index: number) => void, finish: (failed: boolean) => void): () => void {
  let index = 0, frame = 0, closed = false;
  const originalLoop = media.loop;
  media.loop = false;
  const close = () => {
    if (closed) return;
    closed = true;
    cancelAnimationFrame(frame);
    media.removeEventListener('ended', next);
    media.removeEventListener('pause', paused);
    media.loop = originalLoop;
  };
  const stop = (failed: boolean) => { if (!closed) { close(); media.pause(); finish(failed); } };
  function paused() { if (!media.ended && media.paused) stop(false); }
  function play() {
    if (closed) return;
    const segment = items[index];
    if (!segment) { stop(false); return; }
    onPart(index);
    media.currentTime = segment.start;
    void media.play().catch(() => stop(true));
  }
  function next() {
    if (closed) return;
    index++;
    if (index < items.length) play();
    else stop(false);
  }
  function tick() {
    const segment = items[index];
    if (!closed && segment && !media.seeking && !media.ended && media.currentTime >= segment.end) next();
    if (!closed) frame = requestAnimationFrame(tick);
  }
  media.addEventListener('ended', next);
  media.addEventListener('pause', paused);
  play();
  frame = requestAnimationFrame(tick);
  return () => { if (!closed) { close(); media.pause(); } };
}
