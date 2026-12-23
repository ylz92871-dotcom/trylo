import { mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { workspaceDirectory } from './edit.mjs';
import { frameAtOrAfter } from './motion.mjs';
import { run } from './runtime.mjs';
import { renderGraph } from './timeline.mjs';

function samples({ fps, frames }, { start, end, count }) {
  if (start >= end || end > frames / fps) {
    throw new Error(`video_preview_out_of_range: timeline=${frames / fps}s`);
  }
  const first = frameAtOrAfter(start, fps);
  const available = frameAtOrAfter(end, fps) - first;
  if (!available || count > available) throw new Error(`video_preview_insufficient_frames: available=${available}`);
  const total = count ?? Math.min(3, available);
  return Array.from({ length: total }, (_, i) => first + Math.floor((i + 0.5) * available / total));
}

export async function previewFrames(ctx, plan, preview) {
  ctx.signal?.throwIfAborted();
  const selected = samples(plan, preview);
  const scratch = await workspaceDirectory(ctx.root, 'tmp');
  const cwd = await mkdtemp(path.join(scratch, 'video-preview-'));
  try {
    // Select after composition so camera moves, transitions, overlays and text
    // keep their original clock. Skip audio mixing and intermediate video files.
    const { args } = await renderGraph({ ...plan, audio: false, tracks: [] }, cwd, [
      `select='${selected.map(n => `eq(n,${n})`).join('+')}'`,
      'scale=768:768:force_original_aspect_ratio=decrease:force_divisible_by=2',
    ], ctx.signal);
    await run(ctx.ffmpeg, [
      ...args, '-map', '[video]', '-fps_mode', 'passthrough', '-frames:v', String(selected.length),
      '-c:v', 'mjpeg', '-q:v', '3', 'sample-%d.jpg',
    ], { ...ctx, cwd });

    const frames = [];
    for (const [i, n] of selected.entries()) {
      const jpeg = await readFile(path.join(cwd, `sample-${i + 1}.jpg`), { signal: ctx.signal });
      if (!jpeg.length) throw new Error(`video_frame_unavailable: ${n / plan.fps}`);
      frames.push({ type: 'image', mimeType: 'image/jpeg', data: jpeg.toString('base64') });
    }
    return { times: selected.map(n => n / plan.fps), frames };
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}
