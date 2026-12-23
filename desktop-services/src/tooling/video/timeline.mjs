import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { probe } from './inspect.mjs';
import { prepareGraphics, describeGraphics } from './motion.mjs';
import { motionFilter } from './motion-render.mjs';
import { inputArgs, mediaFile } from './runtime.mjs';
import { cameraPath, composite, picture } from './visuals.mjs';
import { prepareTracks, clipSound, mixTracks } from './audio.mjs';
import { captionsFor, subtitleScript, toSrt } from './captions.mjs';

export async function timeline(ctx, input) {
  const { width = 1280, height = 720, fps = 30, titles = [] } = input;
  const clips = [], sources = new Map();
  async function resolve(requested) {
    if (!sources.has(requested)) {
      const file = await mediaFile(ctx.root, requested);
      sources.set(requested, { file, ...await probe(ctx, file) });
    }
    return sources.get(requested);
  }

  let frames = 0;
  for (const clip of input.clips) {
    if (Boolean(clip.path) === Boolean(clip.color)) throw new Error('video_clip_requires_path_or_color');
    const { start = 0, speed = 1 } = clip;
    const source = clip.path ? await resolve(clip.path) : undefined;
    const camera = cameraPath(clip);
    const length = source?.duration;
    if (!source && camera) throw new Error('video_motion_requires_picture');
    if (!length && (start || !clip.duration || speed !== 1)) throw new Error('video_still_requires_duration_and_zero_start');
    if (length && (start >= length || start + (clip.duration ?? 0) > length + 1e-6)) {
      throw new Error(`video_clip_out_of_range: ${clip.path} duration=${length}`);
    }

    const duration = clip.duration ?? length - start;
    const count = Math.round(duration / speed * fps);
    const transition = clips.length ? clip.transition ?? input.transition ?? 'cut' : 'cut';
    const overlap = transition === 'cut' ? 0 : Math.round((clip.transitionDuration ?? input.transitionDuration ?? 0.4) * fps);
    if (transition !== 'cut' && overlap < 1) throw new Error('video_transition_shorter_than_frame');
    if (!Number.isSafeInteger(count) || count < 1) throw new Error('video_invalid_frame_count');
    const previous = clips.at(-1);
    if (count <= overlap || (previous && previous.overlap + overlap >= previous.count)) {
      throw new Error('video_transition_too_long_for_clip');
    }
    const offset = frames - overlap;
    clips.push({ ...clip, camera, duration, speed, transition, overlap, start, source, count, offset });
    frames = offset + count;
  }

  const length = frames / fps;
  for (const title of titles) {
    if (title.start >= title.end || title.end > length + 0.5 / fps) throw new Error(`video_title_out_of_range: timeline=${length}s`);
  }
  const graphics = prepareGraphics(input.graphics ?? [], { width, height, fps, frames });
  const overlays = [];
  for (const layer of input.overlays ?? []) {
    const source = await resolve(layer.path);
    const duration = layer.end - layer.start;
    if (duration <= 0 || layer.end > length + 0.5 / fps || 2 * (layer.fade ?? 0) > duration
      || (source.still && layer.sourceStart) || (!source.still && duration + (layer.sourceStart ?? 0) > source.duration + 0.001)) {
      throw new Error(`video_overlay_out_of_range: ${layer.path}`);
    }
    overlays.push({ ...layer, source });
  }
  const tracks = await prepareTracks(ctx, input.audioTracks ?? [], length);
  const captions = await captionsFor(ctx, input, length);
  const audio = tracks.length > 0 || clips.some(c => c.source?.audio && c.volume !== 0);
  return { width, height, fps, clips, titles, frames, audio, overlays, graphics, tracks, captions,
    captionStyle: input.captionStyle, captionColor: input.captionColor, duckMusic: input.duckMusic };
}

export function describePlan(plan) {
  return {
    width: plan.width, height: plan.height, fps: plan.fps, frames: plan.frames,
    duration: plan.frames / plan.fps, audio: plan.audio,
    clips: plan.clips.map(c => ({ path: c.path, sourceStart: c.start, sourceEnd: c.start + c.duration,
      start: c.offset / plan.fps, end: (c.offset + c.count) / plan.fps,
      transition: c.transition, overlap: c.overlap / plan.fps })),
    ...(plan.graphics.length ? { graphics: describeGraphics(plan.graphics) } : {}),
    overlays: plan.overlays.length, audioTracks: plan.tracks.length, subtitles: toSrt(plan.captions),
  };
}

function titleFilter(title, file, plan) {
  const { start, end, position = 'center', effect = 'rise', color = '#FFFFFF' } = title;
  const lines = title.text.split(/\r?\n/);
  const units = lines.map(line => [...line].reduce((n, c) => n + (/[il ,.'!]/.test(c) ? 0.4 : /[a-z0-9]/.test(c) ? 0.73 : 1.08), 0));
  const size = title.size ?? Math.max(1, Math.floor(Math.min(plan.height * 0.095, plan.width * 0.88 / Math.max(...units))));
  const ramp = Math.min(0.38, (end - start) / 3);
  const enter = `clip((t-${start})/${ramp},0,1)`;
  const exit = `clip((${end}-t)/${ramp},0,1)`;
  const shift = `${size}*0.65*(pow(1-${enter},3)-pow(1-${exit},3))`;
  const anchor = { left: 0, center: 0.5, right: 1 }[title.align ?? 'center'];
  const x = `w*${title.x ?? anchor}-text_w*${anchor}` + (effect === 'slide' ? `-${shift}` : '');
  const base = { top: 'h*0.1', center: '(h-text_h)/2', bottom: 'h*0.9-text_h' }[position];
  const y = (title.y === undefined ? base : `h*${title.y}-text_h/2`) + (effect === 'rise' ? `+${shift}` : '');
  const alpha = effect === 'none' ? '1' : `min(${enter},${exit})`;
  const font = process.platform === 'win32' ? "fontfile='C\\:/Windows/Fonts/msyhbd.ttc'" : "font='sans-serif'";
  const fontSize = effect === 'pop' ? `'${size}*(1-0.32*exp(-5*${enter})*cos(8*${enter}))'` : size;
  const box = title.boxColor ? `:box=1:boxcolor=${title.boxColor}:boxborderw=${Math.round(size * 0.25)}` : '';
  const shadow = title.shadow ? ':shadowx=2:shadowy=3:shadowcolor=black@0.55' : '';
  return `drawtext=${font}:textfile=${file}:expansion=none:fontsize=${fontSize}${box}${shadow}:fontcolor=${color}:line_spacing=${Math.round(size / 5)}`
    + `:x='${x}':y='${y}':alpha='${alpha}':enable='gte(t,${start})*lt(t,${end})'`;
}

// Extra filters are supplied by the local preview renderer only.
export async function renderGraph(plan, dir, extraFilters = [], signal) {
  const { fps, clips, audio } = plan;
  const args = ['-nostdin', '-v', 'error', '-n', '-filter_complex_threads', '2'];
  const graph = [];
  let videoLabel = 'v0', audioLabel = 'a0', index = 0;
  for (const [i, clip] of clips.entries()) {
    if (clip.source) {
      args.push('-threads', '2');
      if (!clip.source.still) args.push('-ss', String(clip.start), '-t', String(clip.duration));
      args.push(...inputArgs(clip.source.file, fps));
    }
    graph.push(await picture(clip, i, index, plan, dir, signal));
    if (audio) graph.push(clipSound(clip, i, index, fps));
    if (clip.source) index++;
    if (i === 0) continue;

    const { transition, overlap, offset } = clip;
    const join = overlap ? `xfade=transition=${transition}:duration=${overlap / fps}:offset=${offset / fps}` : 'concat=n=2:v=1:a=0';
    graph.push(`[${videoLabel}][v${i}]${join},settb=1/${fps},setpts=N[jv${i}]`);
    videoLabel = `jv${i}`;
    if (audio) {
      const blend = overlap ? `acrossfade=ns=${Math.round(overlap * 48000 / fps)}` : 'concat=n=2:v=0:a=1';
      graph.push(`[${audioLabel}][a${i}]${blend}[ja${i}]`);
      audioLabel = `ja${i}`;
    }
  }
  videoLabel = composite(plan, graph, args, index, videoLabel);
  audioLabel = mixTracks(plan, graph, args, index + plan.overlays.length, audioLabel);

  const filters = [];
  if (plan.graphics.length) filters.push(await motionFilter(plan, dir, signal));
  for (const [i, title] of plan.titles.entries()) {
    const file = `title-${i}.txt`;
    await writeFile(path.join(dir, file), title.text, { flag: 'wx' });
    filters.push(titleFilter(title, file, plan));
  }
  if (plan.captions.length) {
    await writeFile(path.join(dir, 'captions.ass'), subtitleScript(plan), { flag: 'wx' });
    filters.push('ass=filename=captions.ass');
  }
  filters.push('format=yuv420p', ...extraFilters);
  graph.push(`[${videoLabel}]${filters.join(',')}[video]`);
  await writeFile(path.join(dir, 'graph.txt'), graph.join(';\n'), { flag: 'wx' });
  return { args: [...args, '-/filter_complex', 'graph.txt'], audioLabel };
}

export async function renderArgs(plan, dir, signal) {
  const { fps, audio } = plan;
  const { args, audioLabel } = await renderGraph(plan, dir, [], signal);
  return [...args, '-map', '[video]',
    ...(audio ? ['-map', `[${audioLabel}]`, '-c:a', 'aac', '-b:a', '192k'] : []),
    '-c:v', 'libx264', '-threads', '4', '-preset', 'veryfast', '-crf', '18', '-r', String(fps), '-movflags', '+faststart', 'render.mp4'];
}
