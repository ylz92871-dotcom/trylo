import { readFile } from 'node:fs/promises';
import { mediaFile } from './runtime.mjs';

function timestamp(text) {
  const match = /^(\d+):([0-5]\d):([0-5]\d)[,.](\d{3})$/.exec(text);
  if (!match) throw new Error('video_invalid_srt_timestamp');
  const [, h, m, s, ms] = match.map(Number);
  return h * 3600 + m * 60 + s + ms / 1000;
}

export function parseSrt(data) {
  return data.trim().replace(/\r\n?/g, '\n').split(/\n[ \t]*\n+/).map(block => {
    const [number, range, ...lines] = block.split('\n');
    const interval = range?.trim().split(/\s+-->\s+/);
    if (!/^\d+$/.test(number.trim()) || interval?.length !== 2 || !lines.join('').trim()) {
      throw new Error('video_invalid_srt_cue');
    }
    return { start: timestamp(interval[0]), end: timestamp(interval[1]), text: lines.join('\n').trim() };
  });
}

export async function captionsFor(ctx, input, length) {
  if (input.captions && input.subtitlePath) throw new Error('video_choose_srt_or_captions');
  let cues = input.captions ?? [];
  if (input.subtitlePath) {
    if (!/\.srt$/i.test(input.subtitlePath)) throw new Error('video_srt_required');
    const data = await readFile(await mediaFile(ctx.root, input.subtitlePath), { signal: ctx.signal });
    cues = parseSrt(new TextDecoder('utf-8', { fatal: true }).decode(data));
  }
  for (const [i, cue] of cues.entries()) {
    if (cue.words) {
      let cursor = cue.start;
      for (const word of cue.words) {
        if (word.start < cursor || word.end > cue.end || word.end <= word.start) {
          throw new Error(`video_word_alignment_invalid: ${i + 1}`);
        }
        cursor = word.end;
      }
      if (cue.words.map(w => w.text).join('').trim() !== cue.text.trim()) {
        throw new Error(`video_word_alignment_text_changed: ${i + 1}, update words or omit them`);
      }
    }
    if (cue.start < 0 || cue.end <= cue.start || cue.end > length + 0.001 || cue.text.includes('\0')) {
      throw new Error(`video_caption_out_of_range: ${i + 1}`);
    }
  }
  return cues;
}

function clock(seconds, ass = false) {
  const unit = ass ? 100 : 1000;
  const ticks = Math.round(seconds * unit);
  const whole = Math.floor(ticks / unit);
  const digits = n => String(n).padStart(2, '0');
  const hours = Math.floor(whole / 3600);
  const time = [ass ? hours : digits(hours), digits(Math.floor(whole / 60) % 60), digits(whole % 60)].join(':');
  return time + (ass ? '.' : ',') + String(ticks % unit).padStart(ass ? 2 : 3, '0');
}

export function toSrt(cues) {
  return cues.map(({ start, end, text }, i) => `${i + 1}\n${clock(start)} --> ${clock(end)}\n${text}\n`).join('\n');
}

// Generate the entire ASS script here. User-supplied text never enters an
// override block. Neutralize raw control sequences before adding our tags.
export function escapeAssText(value) {
  return value.replaceAll('{', '｛').replaceAll('}', '｝').replaceAll('\\', '＼').replace(/\r\n?/g, '\n');
}

function dialogue(cue, karaoke) {
  const text = escapeAssText(cue.text);
  if (!karaoke) return text.replace(/\r?\n/g, '\\N');
  if (cue.words) {
    let cursor = Math.round(cue.start * 100);
    return cue.words.map(word => {
      const from = Math.round(word.start * 100), to = Math.round(word.end * 100);
      const pause = from > cursor ? `{\\k${from - cursor}}\u200B` : '';
      cursor = to;
      return `${pause}{\\kf${to - from}}${escapeAssText(word.text).replace(/\n/g, '\\N')}`;
    }).join('');
  }
  const words = Array.from(new Intl.Segmenter(undefined, { granularity: 'word' }).segment(text), item => item.segment);
  const span = Math.round((cue.end - cue.start) * 100);
  const weight = token => /\s/.test(token) ? 0 : Array.from(token).length;
  const total = words.reduce((sum, token) => sum + weight(token), 0);
  let used = 0, last = 0;
  return words.map(word => {
    if (!weight(word)) return word.replace(/\r?\n/g, '\\N');
    used += weight(word);
    const end = Math.round(used * span / total);
    const result = `{\\kf${end - last}}${word}`;
    last = end;
    return result;
  }).join('');
}

export function subtitleScript(plan) {
  const { width, height, captions, captionStyle = 'panel', captionColor = '#FFFFFF' } = plan;
  const size = Math.round(Math.min(height * 0.065, width * 0.062));
  const primary = '&H00' + captionColor.slice(1).match(/../g).reverse().join('');
  const panel = captionStyle === 'panel';
  const style = [
    'Caption', process.platform === 'win32' ? 'Microsoft YaHei' : 'sans-serif', size,
    primary, '&H008B8882', panel ? '&H4416110E' : '&H00100B08', '&H88000000',
    -1, 0, 0, 0, 100, 100, 0, 0, panel ? 3 : 1, Math.max(1, Math.round(size * (panel ? 0.18 : 0.055))),
    0, 2, Math.round(width * 0.07), Math.round(width * 0.07), Math.round(height * 0.085), 1,
  ].join(',');
  const lines = captions.map(cue => `Dialogue: 0,${clock(cue.start, true)},${clock(cue.end, true)},Caption,,0,0,0,,${dialogue(cue, captionStyle === 'karaoke')}`);
  return `[Script Info]
ScriptType: v4.00+
PlayResX: ${width}
PlayResY: ${height}
WrapStyle: 0
ScaledBorderAndShadow: yes
[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: ${style}
[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
${lines.join('\n')}\n`;
}
