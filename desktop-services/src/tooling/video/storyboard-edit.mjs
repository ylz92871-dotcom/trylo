import { alignCuts } from './storyboard-rhythm.mjs';
import { similar } from './storyboard-analysis.mjs';
import { coverSources } from './selects.mjs';

const fps = 30;
const capacity = shot => Math.round((shot.end - shot.start) * fps);
const blank = shot => shot.flags.includes('low-contrast') && (shot.flags.includes('bright') || shot.flags.includes('dark'));

function quality(shot) {
  const stable = shot.flags.includes('brief') ? 0 : 0.08;
  return stable + Math.min(shot.contrast, 0.2) + Math.min(shot.motion, 0.04) + Math.min(shot.end - shot.start, 2) * 0.02;
}

function automatic(shots, budget) {
  const candidates = shots.filter(shot => capacity(shot) > 0);
  const visible = candidates.filter(shot => !blank(shot));
  const ranked = (visible.length ? visible : candidates).sort((a, b) => quality(b) - quality(a));
  if (shots[0].source) return coverSources(ranked, budget, capacity, fps);
  const chosen = [];
  let usable = 0;
  for (const shot of ranked) {
    if (chosen.some(other => similar(other.pixels, shot.pixels))) continue;
    chosen.push(shot);
    // Prefer varied excerpts of about two seconds, extending the ones that
    // are available if the scan has fewer distinct views.
    usable += Math.min(capacity(shot), fps * 2);
    if (usable >= budget) break;
  }
  return chosen.sort((a, b) => a.number - b.number);
}

// Share the remaining frames among the longer picks once short shots are
// exhausted. Ties are resolved in edit order for deterministic rounding.
function allocate(chosen, budget) {
  const counts = chosen.map(capacity);
  const order = counts.map((_, i) => i).sort((a, b) => counts[a] - counts[b]);
  for (const [position, index] of order.entries()) {
    counts[index] = Math.min(counts[index], Math.floor(budget / (order.length - position)));
    budget -= counts[index];
  }
  return counts;
}

export function selectShots(input, shots) {
  // Compare in seconds to preserve an exact frame at decimal times like 4.1.
  const limit = input.targetDuration ?? Infinity;
  const rounded = Math.round(limit * fps);
  const budget = rounded / fps > limit ? rounded - 1 : rounded;
  const chosen = input.select
    ? input.select.map(number => {
      const shot = shots[number - 1];
      if (!shot) throw new Error(`video_shot_not_found: ${number}, last=${shots.length}`);
      return shot;
    })
    : automatic(shots, budget);
  if (!chosen.length || chosen.some(shot => !capacity(shot))) {
    throw new Error('video_shot_shorter_than_frame: choose a wider source range');
  }
  if (budget < chosen.length) throw new Error('video_storyboard_target_too_short: allow at least one frame per pick');

  const counts = allocate(chosen, budget);
  const rhythm = input.beatSync && alignCuts(counts, fps, input.beatSync);
  const clips = [], selected = [];
  let cursor = 0;
  for (const [i, shot] of chosen.entries()) {
    const duration = counts[i] === capacity(shot) ? shot.end - shot.start : counts[i] / fps;
    const start = Math.max(shot.start, Math.min(shot.time - duration / 2, shot.end - duration));
    const frames = rhythm?.lengths[i] ?? counts[i];
    const rate = frames === counts[i] ? {} : { speed: duration * fps / frames };
    clips.push({ path: shot.path ?? input.path, start, duration, ...rate });
    const origin = shot.source ? { source: shot.source, path: shot.path } : {};
    selected.push({ number: shot.number, ...origin, sourceStart: start, outputStart: cursor / fps });
    cursor += frames;
  }
  return {
    method: input.select ? 'explicit' : 'visual-diversity',
    ...(rhythm && { alignedCuts: rhythm.aligned }),
    selected, editDuration: cursor / fps, edit: { clips, fps },
  };
}
