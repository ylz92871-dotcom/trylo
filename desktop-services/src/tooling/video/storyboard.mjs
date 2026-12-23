import { probe } from './inspect.mjs';
import { inputArgs, mediaFile, run } from './runtime.mjs';
import { gridWidth, gridHeight, indexSamples } from './storyboard-analysis.mjs';
import { selectShots } from './storyboard-edit.mjs';
import { markDuplicates } from './selects.mjs';

const common = ['-nostdin', '-hide_banner', '-nostats', '-xerror', '-filter_threads', '2', '-copyts', '-start_at_zero'];
const sheetSize = 12;
const micros = time => Math.round(time * 1e6);

function source(file, info, start, end) {
  return [...common, '-ss', start.toFixed(6), '-t', (end - start).toFixed(6), ...inputArgs(file), '-map', `0:${info.videoIndex}`];
}

// FFmpeg scores all decoded frames. Keep high-change frames at their real
// timestamps plus periodic samples for speech, slow fades and screen recordings.
async function scan(ctx, file, info, start, end) {
  const stamps = [], scores = [];
  function onLine(line) {
    if (!line.startsWith('[Parsed_metadata_')) return;
    const stamp = /\bpts:\s*(-?\d+)/.exec(line);
    if (stamp) stamps.push(Number(stamp[1]) / 1e6);
    const score = /lavfi\.scene_score=([\d.]+)/.exec(line);
    if (score) scores.push(Number(score[1]));
  }
  const grid = gridWidth * gridHeight * 3;
  const video = await run(ctx.ffmpeg, [
    ...source(file, info, start, end), '-vf',
    "scale=128:72,format=rgb24,select='isnan(prev_selected_t)+gte(t-prev_selected_t,0.245)+gt(scene,0.07)',"
      + `settb=AVTB,metadata=print:key=lavfi.scene_score,scale=${gridWidth}:${gridHeight}:flags=area`,
    '-pix_fmt', 'rgb24', '-fps_mode', 'passthrough', '-f', 'rawvideo', 'pipe:1',
  ], { ...ctx, onLine });
  if (scores.length !== stamps.length || video.length !== stamps.length * grid) throw new Error('video_storyboard_sample_mismatch');
  return stamps.map((time, i) => ({
    time, scene: scores[i], pixels: video.subarray(i * grid, (i + 1) * grid),
  })).filter(frame => frame.time >= start && frame.time < end);
}

function timestamp(time) {
  const milliseconds = Math.round(time * 1000);
  const pad = n => String(Math.floor(n)).padStart(2, '0');
  return [pad(milliseconds / 3600000), pad(milliseconds / 60000 % 60), pad(milliseconds / 1000 % 60)].join('\\:')
    + '.' + String(milliseconds % 1000).padStart(3, '0');
}

function label({ source, number, time }, i) {
  const font = process.platform === 'win32' ? "fontfile='C\\:/Windows/Fonts/msyhbd.ttc'" : "font='sans-serif'";
  const text = `drawtext=${font}:expansion=none:enable='eq(n,${i})':fontsize=18:y=h-28`;
  const id = source ? `S${source}  #${number}` : `#${number}`;
  return `${text}:text='${id}':fontcolor=0x72E4C6:x=12,`
    + `${text}:text='${timestamp(time)}':fontcolor=white:x=w-tw-12`;
}

async function withSource(item, task) {
  try {
    return await task();
  } catch (error) {
    if (!item.source || error.name === 'AbortError') throw error;
    throw new Error(`video_storyboard_source: paths[${item.source - 1}] ${JSON.stringify(item.path)}: ${error.message}`, { cause: error });
  }
}

// Check exact source timestamps before combining any labels and images.
async function preview(ctx, { file, info }, shots, width, height) {
  const expected = shots.map(shot => micros(shot.time));
  const seen = [];
  function onLine(line) {
    const stamp = /^\[Parsed_showinfo_.*?\bn:\s*\d+\s+pts:\s*(-?\d+)/.exec(line);
    if (stamp) seen.push(Number(stamp[1]));
  }
  const filters = [
    'settb=AVTB', `select='${expected.map(t => `eq(pts,${t})`).join('+')}'`, 'showinfo',
    `scale=${width}:${height - 38}:force_original_aspect_ratio=decrease:force_divisible_by=2`,
    'setsar=1', `pad=${width}:${height}:(ow-iw)/2:(oh-ih-38)/2:color=0x151D29`,
  ];
  const start = Math.max(0, shots[0].time - 0.05);
  const data = await run(ctx.ffmpeg, [
    ...source(file, info, start, shots.at(-1).time + 0.05), '-vf', filters.join(','),
    '-pix_fmt', 'yuv420p', '-fps_mode', 'passthrough', '-f', 'rawvideo', 'pipe:1',
  ], { ...ctx, onLine });
  if (data.length !== shots.length * width * height * 1.5 || seen.length !== expected.length || seen.some((value, i) => value !== expected[i])) {
    throw new Error('video_storyboard_preview_mismatch: use video_frames to review source times');
  }
  return data;
}

async function contactSheet(ctx, sources, shots) {
  const groups = new Map();
  for (const shot of shots) {
    const item = sources[(shot.source ?? 1) - 1];
    if (!groups.has(item)) groups.set(item, []);
    groups.get(item).push(shot);
  }
  const portraits = [...groups.keys()].filter(({ info }) => info.height > info.width).length;
  const vertical = portraits === groups.size;
  const columns = Math.min(shots.length, vertical ? 4 : 3);
  const rows = Math.ceil(shots.length / columns);
  const [width, height] = vertical ? [shots[0].source ? 288 : 240, 464] : portraits ? [336, 338] : [384, 254];
  // Decode one file at a time and hold at most one sheet of scaled YUV frames.
  const frames = [];
  for (const [item, group] of groups) {
    frames.push(await withSource(item, () => preview(ctx, item, group, width, height)));
  }
  const filters = [
    ...shots.map(label),
    `tile=${columns}x${rows}:nb_frames=${shots.length}:padding=6:margin=6:color=0x070D17`,
  ];
  const jpeg = await run(ctx.ffmpeg, [
    '-nostdin', '-v', 'error', '-f', 'rawvideo', '-pixel_format', 'yuv420p', '-video_size', `${width}x${height}`,
    '-i', 'pipe:0', '-vf', filters.join(','), '-frames:v', '1', '-c:v', 'mjpeg', '-q:v', '3', '-f', 'image2pipe', 'pipe:1',
  ], { ...ctx, stdin: Buffer.concat(frames) });
  if (!jpeg.length) throw new Error('video_storyboard_preview_mismatch');
  return { type: 'image', mimeType: 'image/jpeg', data: jpeg.toString('base64') };
}

async function indexSource(ctx, item, start, duration, interval, shots) {
  const { path, file } = item;
  const stream = await probe(ctx, file);
  // FFmpeg applies phone display rotation before preview and edit filters.
  const info = Math.abs(stream.rotation) % 180 === 90
    ? { ...stream, width: stream.height, height: stream.width } : stream;
  if (info.still) throw new Error('video_storyboard_requires_video');
  const end = Math.min(info.duration, start + (duration ?? info.duration));
  if (start >= end) throw new Error(`video_time_out_of_range: duration=${info.duration}`);

  const samples = await scan(ctx, file, info, start, end);
  const local = indexSamples(samples, start, end, interval, Boolean(item.source));
  const origin = item.source ? { source: item.source, path } : {};
  const summary = { path, width: info.width, height: info.height, duration: info.duration, start, end };
  if (item.source) Object.assign(summary, { source: item.source, firstShot: shots.length + 1, totalShots: local.length });
  for (const shot of local) {
    // Detach the representative grid so other samples can be released between files.
    shots.push({ ...shot, ...origin, number: shots.length + 1, pixels: Buffer.from(shot.pixels) });
  }
  return { ...item, info, summary };
}

export async function storyboard(ctx, input) {
  const { start = 0, interval = 8, page = 1, pageSize = sheetSize, images = true } = input;
  const batch = Object.hasOwn(input, 'paths');
  if (batch === Object.hasOwn(input, 'path') || (batch && (!Array.isArray(input.paths) || !input.paths.length))) {
    throw new Error('video_storyboard_requires_path_or_paths');
  }
  const files = [];
  for (const [i, path] of (input.paths ?? [input.path]).entries()) {
    ctx.signal?.throwIfAborted();
    const item = batch ? { path, source: i + 1 } : { path };
    files.push({ ...item, file: await withSource(item, () => mediaFile(ctx.root, path)) });
  }
  const sources = [], shots = [];
  for (const item of files) {
    sources.push(await withSource(item, () => indexSource(ctx, item, start, input.duration, interval, shots)));
  }
  if (batch) markDuplicates(shots);
  const first = (page - 1) * pageSize;
  if (first >= shots.length) throw new Error(`video_page_out_of_range: last=${Math.ceil(shots.length / pageSize)}`);
  const views = shots.slice(first, first + pageSize);
  const all = Boolean(batch || input.select || input.targetDuration);
  const result = {
    ...(batch ? { sources: sources.map(s => s.summary) } : sources[0].summary),
    interval, page, pageSize, totalShots: shots.length,
    nextPage: first + pageSize < shots.length ? page + 1 : null,
    shots: views.map(({ pixels, ...shot }) => shot),
    selectionScope: all ? 'scan' : 'page', ...selectShots(input, all ? shots : views),
  };
  // Match the first selected source, including after explicit reordering.
  const { info } = sources[(result.selected[0].source ?? 1) - 1];
  if (info.width * 9 !== info.height * 16) {
    result.edit.width = 2 * Math.ceil(info.width / 2);
    result.edit.height = 2 * Math.ceil(info.height / 2);
  }
  const content = [];
  if (images) {
    for (let i = 0; i < views.length; i += sheetSize) {
      content.push(await contactSheet(ctx, sources, views.slice(i, i + sheetSize)));
    }
  }
  ctx.signal?.throwIfAborted();
  return [{ type: 'text', text: JSON.stringify(result) }, ...content];
}
