import { inputArgs, mediaFile, run } from './runtime.mjs';

export async function prepareTracks(ctx, tracks, length) {
  const result = [];
  for (const track of tracks) {
    const { start = 0, sourceStart = 0, duration = length - start, fadeIn = 0, fadeOut = 0 } = track;
    if (duration <= 0 || start + duration > length + 0.001 || fadeIn + fadeOut > duration) {
      throw new Error('video_audio_track_out_of_range');
    }
    const file = await mediaFile(ctx.root, track.path);
    const data = await run(ctx.ffprobe, [
      '-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=index,duration:format=duration',
      '-of', 'json', ...inputArgs(file),
    ], ctx);
    const { streams, format } = JSON.parse(data);
    if (!streams?.length) throw new Error(`video_no_audio_stream: ${track.path}`);
    const available = Number(streams[0].duration ?? format?.duration);
    if (sourceStart >= available) throw new Error('video_audio_seek_past_end');
    result.push({ ...track, start, duration, sourceStart, fadeIn, fadeOut, file });
  }
  return result;
}

// Chained stages keep each resampler in its accurate 0.5–2 range.
function tempo(speed) {
  if (!Number.isFinite(speed) || speed <= 0) throw new Error('video_invalid_speed');
  const filters = [];
  while (speed > 2) { filters.push('atempo=2'); speed /= 2; }
  while (speed < 0.5) { filters.push('atempo=0.5'); speed *= 2; }
  if (speed !== 1) filters.push(`atempo=${speed}`);
  return filters;
}

const stereo = 'aformat=sample_fmts=fltp:channel_layouts=stereo';
const samples = duration => Math.round(duration * 48000);

export function clipSound(clip, i, index, fps) {
  const audible = clip.source?.audio && clip.volume !== 0;
  const filters = audible
    ? [`[${index}:a:0]aresample=48000:async=1:first_pts=0`, stereo, ...tempo(clip.speed), `volume=${clip.volume ?? 1}`]
    : ['anullsrc=r=48000:cl=stereo', stereo];
  filters.push(`apad,atrim=end_sample=${samples(clip.count / fps)},asetpts=N/SR/TB[a${i}]`);
  return filters.join(',');
}

export function mixTracks(plan, graph, args, firstIndex, main) {
  if (!plan.tracks.length) return main;
  const bed = [], foreground = [main];
  const total = samples(plan.frames / plan.fps);
  for (const [i, track] of plan.tracks.entries()) {
    const { sourceStart, duration, start, role, loop, volume = 1, fadeIn, fadeOut } = track;
    if (loop) args.push('-stream_loop', '-1');
    args.push('-ss', String(sourceStart), '-t', String(duration), ...inputArgs(track.file));
    const filters = [
      `[${firstIndex + i}:a:0]aresample=48000`, stereo, 'asetpts=N/SR/TB',
      `apad,atrim=end_sample=${samples(duration)}`, `volume=${volume}`,
    ];
    if (fadeIn) filters.push(`afade=t=in:st=0:d=${fadeIn}`);
    if (fadeOut) filters.push(`afade=t=out:st=${duration - fadeOut}:d=${fadeOut}`);
    filters.push(`adelay=${samples(start)}S:all=1,apad,atrim=end_sample=${total}[track${i}]`);
    graph.push(filters.join(','));
    (role === 'music' && plan.duckMusic ? bed : foreground).push(`track${i}`);
  }
  function sum(labels, name) {
    if (labels.length === 1) return labels[0];
    const inputs = labels.map(label => `[${label}]`).join('');
    graph.push(`${inputs}amix=inputs=${labels.length}:duration=first:normalize=0[${name}]`);
    return name;
  }
  let mixed = sum(foreground, 'foreground');
  if (bed.length) {
    const music = sum(bed, 'bed');
    // The two streams may end with different packet sizes. Give the compressor
    // matching blocks so input scheduling cannot change its final samples.
    graph.push(`[${mixed}]asplit=2[main][control]`);
    graph.push('[control]asetnsamples=n=1024:p=1[key]');
    graph.push(`[${music}]asetnsamples=n=1024:p=1[music]`);
    graph.push('[music][key]sidechaincompress=threshold=0.035:ratio=8:attack=12:release=320[ducked]');
    mixed = sum(['main', 'ducked'], 'mixed');
  }
  graph.push(`[${mixed}]alimiter=limit=0.95:level=false:latency=true,apad,atrim=end_sample=${total}[sound]`);
  return 'sound';
}
