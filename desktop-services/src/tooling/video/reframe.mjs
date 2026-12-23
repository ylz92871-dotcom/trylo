import { probe } from './inspect.mjs';
import { inputArgs, mediaFile, run } from './runtime.mjs';
import { analyze, cols, observe, rows } from './reframe-analysis.mjs';

// Decode small grids in rolling source windows. Keep only the last grid across
// windows so a boundary has the same motion evidence as an interior frame.
async function scan(ctx, file, info, start, end, horizontal, span, tracking) {
  const observations = [];
  const stride = cols * rows * 3;
  const step = { slow: 0.2, normal: 0.12, fast: 0.06 }[tracking];
  let previous;
  for (let from = start; from < end; from += 60) {
    const stamps = [], scores = [];
    const until = Math.min(end, from + 60);
    const buffer = await run(ctx.ffmpeg, [
      '-nostdin', '-hide_banner', '-nostats', '-xerror', '-filter_threads', '2', '-copyts', '-start_at_zero',
      '-ss', from.toFixed(6), '-t', (until - from).toFixed(6), ...inputArgs(file), '-map', `0:${info.videoIndex}`,
      '-vf', `scale=${cols}:${rows}:flags=area,format=rgb24,select='isnan(prev_selected_t)+gte(t-prev_selected_t,${step})+gt(scene,0.1)',settb=AVTB,metadata=print:key=lavfi.scene_score`,
      '-pix_fmt', 'rgb24', '-fps_mode', 'passthrough', '-f', 'rawvideo', 'pipe:1',
    ], { ...ctx, onLine(line) {
      if (!line.startsWith('[Parsed_metadata_')) return;
      const time = /\bpts:\s*(-?\d+)/.exec(line);
      if (time) stamps.push(Number(time[1]) / 1e6);
      const score = /lavfi\.scene_score=([\d.]+)/.exec(line);
      if (score) scores.push(Number(score[1]));
    } });
    if (buffer.length !== stamps.length * stride || scores.length !== stamps.length) throw new Error('video_reframe_sample_mismatch');
    for (const [i, time] of stamps.entries()) {
      if (time < from || time >= until) continue;
      const pixels = buffer.subarray(i * stride, (i + 1) * stride);
      observations.push({ time, ...observe(pixels, previous, horizontal, span, scores[i]) });
      previous = pixels;
    }
    if (previous) previous = Buffer.from(previous);
  }
  return observations;
}

export async function reframe(ctx, input) {
  const { path, start = 0, width = 720, height = 1280, fps = 30, tracking = 'normal', focus } = input;
  const file = await mediaFile(ctx.root, path);
  const info = await probe(ctx, file);
  if (info.still) throw new Error('video_reframe_requires_video');
  const end = input.duration === undefined ? info.duration : start + input.duration;
  if (start >= end || end > info.duration + 1e-6) throw new Error(`video_time_out_of_range: duration=${info.duration}`);

  const rotated = Math.abs(info.rotation) % 180 === 90;
  const sourceWidth = rotated ? info.height : info.width;
  const sourceHeight = rotated ? info.width : info.height;
  const ratio = width * sourceHeight / (height * sourceWidth);
  const horizontal = ratio <= 1, span = horizontal ? ratio : 1 / ratio;
  const frames = await scan(ctx, file, info, start, end, horizontal, span, tracking);
  const { scenes, samples, cropPath } = analyze(frames, { horizontal, span, start, end, fps, tracking, focus });
  const clip = { path, start, duration: end - start, fit: 'cover', cropPath };
  return { path, start, end, sourceWidth, sourceHeight, axis: horizontal ? 'x' : 'y', span, tracking,
    scenes, samples, edit: { width, height, fps, clips: [clip] } };
}
