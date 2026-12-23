import { probe } from './inspect.mjs';
import { inputArgs, mediaFile, run } from './runtime.mjs';

// Decode the deliverable, rather than inferring quality from edit parameters.
export async function review(ctx, input) {
  const file = await mediaFile(ctx.root, input.path);
  const info = await probe(ctx, file);
  if (info.still) throw new Error('video_review_requires_video');
  const threshold = input.minDuration ?? 0.5;
  const events = [], starts = new Map();
  let peakDb = null, meanDb = null;
  function finish(kind, end) {
    const start = starts.get(kind);
    if (start === undefined) return;
    starts.delete(kind);
    if (end > start) events.push({ kind, start, end });
  }
  function onLine(line) {
    if (!line.startsWith('[Parsed_')) return;
    for (const [, kind, edge, time] of line.matchAll(/(black|freeze|silence)_(start|end):\s*([\d.e+-]+)/g)) {
      if (edge === 'start') starts.set(kind, Number(time));
      else finish(kind, Number(time));
    }
    const volume = /(max|mean)_volume:\s*([-\d.]+) dB/.exec(line);
    if (volume?.[1] === 'max') peakDb = Number(volume[2]);
    if (volume?.[1] === 'mean') meanDb = Number(volume[2]);
  }
  await run(ctx.ffmpeg, [
    '-v', 'info', '-nostats', '-nostdin', '-hide_banner', '-xerror', ...inputArgs(file),
    '-map', `0:${info.videoIndex}`, '-vf', `scale=480:-2,blackdetect=d=${threshold},freezedetect=n=-55dB:d=${threshold}`,
    ...(info.audio ? ['-map', '0:a:0', '-af', `silencedetect=n=-40dB:d=${threshold},volumedetect`] : []),
    '-f', 'null', '-',
  ], { ...ctx, onLine });
  for (const kind of starts.keys()) finish(kind, info.duration);
  return { ...info, decoded: true, peakDb, meanDb, events: events.sort((a, b) => a.start - b.start) };
}
