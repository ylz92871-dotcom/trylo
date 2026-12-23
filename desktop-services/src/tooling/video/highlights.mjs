import { probe } from './inspect.mjs';
import { mediaFile } from './runtime.mjs';
import { captionsFor } from './captions.mjs';

const normalize = text => text.normalize('NFKC').toLowerCase().replace(/[\p{P}\s]/gu, '');

// Explicit picks preserve the model's edit order. Automatic picks prioritize
// keyword coverage, skip repeated lines and restore chronological order.
export function chooseClips(input, cues, duration) {
  if (!cues.length) throw new Error('video_captions_required: transcribe or supply SRT first');
  const keys = [...new Set((input.keywords ?? []).map(normalize))].filter(Boolean);
  const margin = input.margin ?? 0.1;
  const fps = 30;
  const rows = cues.map((cue, i) => {
    if (i && cue.start < cues[i - 1].end) throw new Error('video_highlights_need_ordered_nonoverlapping_cues');
    const text = normalize(cue.text);
    const start = Math.max(0, cue.start - margin, i ? (cues[i - 1].end + cue.start) / 2 : 0);
    const end = Math.min(duration, cue.end + margin, cues[i + 1] ? (cue.end + cues[i + 1].start) / 2 : duration);
    return { number: i + 1, cue, text, start, end, hits: keys.filter(key => text.includes(key)),
      frames: Math.round((end - start) * fps) };
  });
  let chosen = [];
  const budget = Math.floor((input.targetDuration ?? Infinity) * fps);
  if (input.select) {
    chosen = input.select.map(number => {
      if (!rows[number - 1]) throw new Error(`video_cue_not_found: ${number}`);
      return rows[number - 1];
    });
    if (chosen.reduce((n, r) => n + r.frames, 0) > budget) throw new Error('video_selected_cues_exceed_target');
  } else {
    const ranked = rows.filter(row => !keys.length || row.hits.length);
    ranked.sort((a, b) => b.hits.length - a.hits.length || a.number - b.number);
    const seen = new Set();
    let used = 0;
    for (const row of ranked) {
      if (seen.has(row.text) || row.frames + used > budget || !row.frames) continue;
      seen.add(row.text);
      chosen.push(row);
      used += row.frames;
    }
    chosen.sort((a, b) => a.number - b.number);
  }
  if (!chosen.length) throw new Error('video_no_complete_match: adjust keywords, margin or duration');
  const clips = [], captions = [], selected = [];
  let cursor = 0;
  for (const { number, cue, start, end, frames, hits } of chosen) {
    if (!frames) throw new Error(`video_cue_shorter_than_frame: ${number}`);
    clips.push({ path: input.path, start, duration: end - start });
    const retime = time => Math.min((cursor + frames) / fps, cursor / fps + (time - start));
    const shift = item => ({ start: retime(item.start), end: retime(item.end), text: item.text });
    const caption = shift(cue);
    if (cue.words) caption.words = cue.words.map(shift).filter(w => w.end > w.start);
    captions.push(caption);
    selected.push({ number, hits, sourceStart: start, outputStart: cursor / fps });
    cursor += frames;
  }
  return { method: input.select ? 'explicit' : 'keyword-and-time', duration: cursor / fps, selected, edit: { clips, captions, fps } };
}

export async function highlights(ctx, input) {
  const info = await probe(ctx, await mediaFile(ctx.root, input.path));
  if (info.still) throw new Error('video_highlights_require_video');
  return chooseClips(input, await captionsFor(ctx, input, info.duration), info.duration);
}
