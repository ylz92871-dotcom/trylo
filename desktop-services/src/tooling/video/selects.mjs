import { meanDifferenceLimit, similar } from './storyboard-analysis.mjs';

function sameView(a, b) {
  const contrast = a.source === b.source ? 0 : Math.min(a.contrast, b.contrast);
  return similar(a.pixels, b.pixels, contrast);
}

// The difference of the means never exceeds the mean absolute difference.
// Only neighbors in mean RGB value can pass the full grid comparison.
export function markDuplicates(shots) {
  const buckets = new Map();
  for (const shot of shots) {
    const sum = shot.pixels.reduce((total, value) => total + value, 0);
    const bin = Math.floor(sum / (shot.pixels.length * 255 * meanDifferenceLimit));
    let first;
    for (let key = bin - 1; key <= bin + 1; key++) {
      const match = buckets.get(key)?.find(other => sameView(other, shot));
      if (match && (!first || first.number > match.number)) first = match;
    }
    if (first) shot.duplicateOf = first.number;
    else {
      if (!buckets.has(bin)) buckets.set(bin, []);
      buckets.get(bin).push(shot);
    }
  }
}

// A source with only a shared angle can still contribute if another source
// offers an alternative. Match sources to distinct views before adding extras.
export function coverSources(ranked, budget, capacity, fps) {
  if (Number.isFinite(budget)) {
    // A sustained view takes precedence over a high-contrast transition.
    // Favor the last stable view within an otherwise similar set of takes.
    const last = new Map();
    for (const shot of ranked) last.set(shot.source, Math.max(last.get(shot.source) ?? 0, shot.number));
    const priority = shot => Number(!shot.flags.includes('brief'))
      + (last.get(shot.source) === shot.number && shot.motion > 0.001 ? 0.025 : 0)
      + Math.min(shot.contrast, 0.2) + Math.min(shot.motion, 0.04);
    ranked.sort((a, b) => priority(b) - priority(a));
  }
  const choices = new Map();
  for (const shot of ranked) {
    if (!choices.has(shot.source)) choices.set(shot.source, new Map());
    const views = choices.get(shot.source);
    const id = shot.duplicateOf ?? shot.number;
    if (!views.has(id)) views.set(id, shot);
  }

  const picks = new Map();
  function match(source, seen) {
    const views = choices.get(source);
    for (const [id, shot] of views) {
      if (!picks.has(id)) {
        picks.set(id, shot);
        return true;
      }
    }
    for (const [id, shot] of views) {
      if (seen.has(id)) continue;
      seen.add(id);
      if (match(picks.get(id).source, seen)) {
        picks.set(id, shot);
        return true;
      }
    }
    return false;
  }

  for (const source of choices.keys()) {
    if (picks.size >= budget) break;
    match(source, new Set());
  }
  if (Number.isFinite(budget)) {
    const share = 2 * fps;
    const assigned = new Map();
    let usable = 0;
    function add(shot) {
      const frames = Math.min(capacity(shot), share);
      assigned.set(shot.source, (assigned.get(shot.source) ?? 0) + frames);
      usable += frames;
    }
    for (const shot of picks.values()) add(shot);
    // Round-robin by contributed time, leaving very short inserts for
    // when sustained views alone cannot fill the requested duration.
    const queues = Array.from(choices.values(), views => Array.from(views.entries()).reverse());
    while (usable < budget) {
      let next, least = Infinity;
      for (const queue of queues) {
        while (queue.length && picks.has(queue.at(-1)[0])) queue.pop();
        if (!queue.length) continue;
        const shot = queue.at(-1)[1];
        const weight = (assigned.get(shot.source) ?? 0) + (shot.flags.includes('brief') ? budget : 0);
        if (weight < least) {
          least = weight;
          next = queue;
        }
      }
      if (!next) break;
      const [id, shot] = next.pop();
      picks.set(id, shot);
      add(shot);
    }
  }
  return Array.from(picks.values()).sort((a, b) => a.number - b.number);
}
