import { inputArgs, mediaFile, run } from './runtime.mjs';

export async function probe(ctx, file) {
  const data = await run(ctx.ffprobe, [
    '-v', 'error', '-show_entries', 'format=duration,format_name:stream=index,codec_type,codec_name,width,height,avg_frame_rate,duration,nb_frames:stream_disposition=attached_pic:stream_side_data=rotation',
    '-of', 'json', ...inputArgs(file),
  ], ctx);
  const { streams = [], format } = JSON.parse(data);
  const video = streams.find(stream => stream.codec_type === 'video' && !stream.disposition?.attached_pic);
  if (!video) throw new Error('video_stream_required');
  const rotation = video.side_data_list?.find(entry => Number.isFinite(entry.rotation))?.rotation;
  const audio = streams.find(stream => stream.codec_type === 'audio');
  const still = ['png_pipe', 'jpeg_pipe'].includes(format.format_name);
  const duration = still ? null : Number(video.duration ?? format.duration);
  if (!still && !(duration > 0 && Number.isFinite(duration))) throw new Error('video_duration_unavailable');
  return {
    width: video.width, height: video.height, video: video.codec_name, audio: audio?.codec_name ?? null,
    ...(rotation === undefined ? {} : { rotation }),
    duration, frameRate: video.avg_frame_rate, frames: video.nb_frames ? Number(video.nb_frames) : undefined,
    still, videoIndex: video.index,
  };
}

// Keep speech handles at both ends of internal pauses. A fully quiet clip
// yields no suggestion, never a recommendation to discard the only picture.
export function roughCut(path, duration, gaps, margin) {
  const clips = [];
  let cursor = 0;
  function keep(end) {
    if (end > cursor) clips.push({ path, start: Number(cursor.toFixed(6)), duration: Number((end - cursor).toFixed(6)) });
  }
  for (const gap of gaps) {
    const left = gap.start > 0 ? gap.start + margin : 0;
    const right = gap.end < duration ? gap.end - margin : duration;
    if (left >= right) continue;
    keep(left);
    cursor = right;
  }
  keep(duration);
  return clips;
}

export async function inspect(ctx, input) {
  const file = await mediaFile(ctx.root, input.path);
  const info = await probe(ctx, file);
  if (!input.analyze || info.still) return info;

  const { silenceDb = -35, minSilence = 0.55, margin = 0.12 } = input;
  const scenes = [], silence = [];
  let start;
  function onLine(line) {
    const change = /lavfi\.scd\.time:\s*(\S+)/.exec(line);
    if (change) scenes.push(Number(change[1]));
    const gap = /silence_(start|end):\s*(\S+)/.exec(line);
    if (!gap) return;
    if (gap[1] === 'start') start = Math.max(0, Number(gap[2]));
    else if (start !== undefined) {
      silence.push({ start, end: Math.min(info.duration, Number(gap[2])) });
      start = undefined;
    }
  }
  await run(ctx.ffmpeg, [
    '-nostdin', '-hide_banner', '-nostats', ...inputArgs(file), '-map', `0:${info.videoIndex}`,
    '-vf', 'scale=320:-2,scdet=t=10',
    ...(info.audio ? ['-map', '0:a:0', '-af', `silencedetect=n=${silenceDb}dB:d=${minSilence}`] : []),
    '-f', 'null', '-',
  ], { ...ctx, onLine });
  return { ...info, scenes, silence, suggestedClips: roughCut(input.path, info.duration, silence, margin) };
}

export async function frames(ctx, input) {
  const file = await mediaFile(ctx.root, input.path);
  const info = await probe(ctx, file);
  const times = input.times ?? (info.still ? [0] : [0, 0.25, 0.5, 0.75].map(t => t * info.duration));
  const content = [{ type: 'text', text: JSON.stringify({ path: input.path, times, ...info }) }];
  for (const time of times) {
    if (info.still ? time !== 0 : time >= info.duration) throw new Error(`video_time_out_of_range: ${time}`);
    const jpeg = await run(ctx.ffmpeg, [
      '-nostdin', '-v', 'error', ...(time ? ['-ss', String(time)] : []), ...inputArgs(file),
      '-map', `0:${info.videoIndex}`, '-frames:v', '1', '-vf',
      'scale=768:432:force_original_aspect_ratio=decrease:force_divisible_by=2',
      '-c:v', 'mjpeg', '-q:v', '3', '-f', 'image2pipe', 'pipe:1',
    ], ctx);
    if (!jpeg.length) throw new Error(`video_frame_unavailable: ${time}, choose an earlier time`);
    content.push({ type: 'image', mimeType: 'image/jpeg', data: jpeg.toString('base64') });
  }
  return content;
}
