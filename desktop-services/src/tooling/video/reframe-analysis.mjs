export const cols = 64, rows = 40;
const clamp = x => Math.max(0, Math.min(1, x));
const round = x => Number(x.toFixed(5));
const profiles = {
  slow: { smooth: 0.65, dead: 0.16 },
  normal: { smooth: 0.35, dead: 0.08 },
  fast: { smooth: 0.16, dead: 0.035 },
};

// Only one axis can overflow a cover crop. Project contrast and motion onto
// that axis, downweighting the background left behind by a moving object.
export function observe(pixels, previous, horizontal, span, scene) {
  const size = horizontal ? cols : rows;
  const appearance = new Float64Array(size), movement = new Float64Array(size);
  const mean = [0, 0, 0];
  for (let i = 0; i < pixels.length; i++) mean[i % 3] += pixels[i] / (cols * rows);
  let change = 0;
  for (let i = 0; i < pixels.length; i += 3) {
    const col = i / 3 % cols, row = Math.floor(i / (3 * cols));
    let contrast = 0, difference = 0, edge = 0;
    for (let c = 0; c < 3; c++) {
      const value = pixels[i + c];
      contrast += Math.abs(value - mean[c]);
      if (previous) difference += Math.abs(value - previous[i + c]);
      if (col) edge += Math.abs(value - pixels[i + c - 3]);
      if (row) edge += Math.abs(value - pixels[i + c - cols * 3]);
    }
    const bin = horizontal ? col : row;
    const saliency = (contrast + edge * 0.55) / 765;
    appearance[bin] += saliency ** 2;
    movement[bin] += Math.max(0, difference / 765 - 0.04) ** 2 * (0.035 + saliency);
    change += difference / 765;
  }
  change /= cols * rows;
  const cut = Boolean(previous) && (change > 0.27 || (scene > 0.16 && change > 0.08));
  const total = bins => bins.reduce((sum, value) => sum + value, 0);
  const motion = !cut && total(movement) > 0.015;
  const energy = motion ? movement : appearance;
  const mass = total(energy);

  // Use a local mode rather than a global centroid between distant subjects.
  const radius = Math.max(1, Math.round(span * size * 0.38));
  let peak = 0, position = 0.5;
  for (let i = 0; i < size; i++) {
    let weight = 0, center = 0;
    for (let j = Math.max(0, i - radius); j <= Math.min(i + radius, size - 1); j++) {
      weight += energy[j];
      center += energy[j] * (j + 0.5);
    }
    if (weight > peak) {
      peak = weight;
      position = center / (size * weight);
    }
  }
  // A broad, partly moving subject can otherwise flip the crop between its
  // extremities. Blend in the robust center of its visible contrast envelope.
  const visible = total(appearance);
  function quantile(fraction) {
    let sum = 0;
    for (const [i, value] of appearance.entries()) {
      sum += value;
      if (sum >= fraction * visible) return (i + 0.5) / size;
    }
    return 1;
  }
  const low = quantile(0.08), high = quantile(0.92);
  const wide = high - low > span;
  if (high - low > 0.65 * span && high - low < 2 * span) {
    position = 0.72 * (low + high) / 2 + 0.28 * position;
  }
  const background = (2 * radius + 1) / size;
  const concentration = mass ? clamp((peak / mass - background) / (1 - background)) : 0;
  const confidence = concentration * clamp(mass / (motion ? 0.15 : 1));
  return { position, change, cut, wide, confidence, reason: motion ? 'motion' : 'contrast' };
}

function stabilize(group, span, profile, manual) {
  const { smooth, dead } = profiles[profile];
  const margin = dead * span;
  let held = manual;
  for (const [i, item] of group.entries()) {
    let weight = 0, sum = 0;
    // A symmetric window uses future samples as well as past ones to avoid lag.
    let left = i;
    while (left && item.time - group[left - 1].time < smooth) left--;
    for (let j = left; j < group.length && group[j].time - item.time < smooth; j++) {
      const other = group[j];
      if (other.confidence < 0.12) continue;
      const w = other.confidence * (1 - Math.abs(item.time - other.time) / smooth);
      weight += w;
      sum += other.position * w;
    }
    const center = weight ? sum / weight : held ?? 0.5;
    if (held === undefined) held = center;
    if (manual === undefined) held += Math.sign(center - held) * Math.max(0, Math.abs(center - held) - margin);
    item.offset = span >= 1 ? 0.5 : clamp((held - span / 2) / (1 - span));
    if (manual !== undefined) item.reason = 'manual';
    else if (item.confidence < 0.12) item.reason = weight ? 'neighbor' : 'hold';
  }
}

// Keep the first and last sample and split where linear interpolation would
// miss the actual stabilized crop by more than two percent of the viewport.
function simplify(group, tolerance) {
  if (group.length < 3) return group;
  const keep = new Set([0, group.length - 1]);
  const pending = [[0, group.length - 1]];
  while (pending.length) {
    const [a, b] = pending.pop();
    let error = tolerance, split;
    for (let i = a + 1; i < b; i++) {
      const t = (group[i].frame - group[a].frame) / (group[b].frame - group[a].frame);
      const delta = Math.abs(group[i].offset - (group[a].offset * (1 - t) + group[b].offset * t));
      if (delta > error) { error = delta; split = i; }
    }
    if (split !== undefined) {
      keep.add(split);
      pending.push([a, split], [split, b]);
    }
  }
  return group.filter((_, i) => keep.has(i));
}

export function analyze(frames, { horizontal, span, start, end, fps, tracking, focus }) {
  const last = Math.round((end - start) * fps) - 1;
  if (!frames.length || last < 0) throw new Error('video_reframe_no_frames: choose a longer interval');
  const axis = horizontal ? 'x' : 'y';
  const groups = [];
  for (const observation of frames) {
    const frame = Math.min(last, Math.round((observation.time - start) * fps));
    const previous = groups.at(-1)?.at(-1);
    if (previous?.frame === frame) continue;
    const item = { ...observation, frame };
    if (!previous || item.cut) groups.push([]);
    groups.at(-1).push(item);
  }
  groups[0][0].frame = 0;
  const cropPath = [], samples = [], scenes = [];
  for (const [index, group] of groups.entries()) {
    stabilize(group, span, tracking, focus?.[axis]);
    const flags = [];
    if (group.slice(1).every(frame => frame.change < 0.002)) flags.push('static');
    if (span >= 1) flags.push('no-crop');
    if (focus) flags.push('manual');
    const confidence = group.reduce((n, item) => n + item.confidence, 0) / group.length;
    if (group.some(item => item.wide)) flags.push('wide-content');
    if (confidence < 0.28 || group.some(item => item.confidence < 0.12)) flags.push('low-confidence');
    scenes.push({ start: index ? group[0].time : start, end: groups[index + 1]?.[0].time ?? end,
      confidence: round(confidence), flags });
    const anchors = simplify(group, span >= 1 ? 1 : 0.02 * span / (1 - span));
    for (const [i, item] of anchors.entries()) {
      const at = last ? item.frame / last : 0;
      const point = { at, x: 0.5, y: 0.5, [axis]: round(item.offset) };
      if (!i && index) point.cut = true;
      cropPath.push(point);
      samples.push({ time: item.time, ...point, focus: round(focus?.[axis] ?? item.position),
        confidence: round(item.confidence), reason: item.reason });
    }
  }
  const tail = cropPath.at(-1);
  if (tail.at !== 1) cropPath.push({ x: tail.x, y: tail.y, at: 1 });
  return { scenes, samples, cropPath };
}
