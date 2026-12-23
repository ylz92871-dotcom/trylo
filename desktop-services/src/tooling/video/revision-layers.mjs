import { frameAtOrAfter, stateAt } from './motion.mjs';

function overlap(item, span) {
  const left = Math.max(item.start, span.start);
  const right = Math.min(item.end, span.end);
  if (right - left < 1e-9) return;
  return { start: span.shift(left), end: span.shift(right), left, right };
}

function captionSlice(cue, span, cut, notes) {
  const { start, end, left, right } = cut;
  if (!cue.words) {
    if (left > cue.start || right < cue.end) notes.add('Clipped captions without word timing keep their complete text. Check the surviving audio.');
    return { ...cue, start, end };
  }
  // A cut through speech must not put the same partial word on both sides.
  const words = [];
  for (const word of cue.words) {
    const segment = overlap(word, span);
    if (!segment) continue;
    const middle = (word.start + word.end) / 2;
    if (segment.left > word.start || segment.right < word.end) notes.add('Split words follow the side containing their midpoint.');
    if (middle >= left && middle < right) words.push({ ...word, start: segment.start, end: segment.end });
  }
  if (words.length) return { start, end, text: words.map(word => word.text).join(''), words };
}

function graphicSlice(layer, graphic, plan, cut, notes) {
  const { start, end, left, right } = cut;
  const first = frameAtOrAfter(left, plan.fps), last = frameAtOrAfter(right, plan.fps) - 1;
  if (first > last) return;
  const item = { ...layer, start, end };
  if (!layer.keyframes || (first === graphic.startFrame && last === graphic.endFrame - 1)) return item;

  function pose(frame, at) {
    const { x, y, scale, rotation, opacity, value, progress } = stateAt(graphic, frame);
    const key = { at, x: x / plan.width, y: y / plan.height, scale, rotation, opacity };
    if (layer.type === 'counter') key.value = value;
    if (layer.type === 'path' || layer.type === 'lineChart') key.progress = progress;
    return key;
  }
  const span = graphic.endFrame - graphic.startFrame - 1;
  const keys = [pose(first, 0)];
  for (const key of layer.keyframes) {
    const frame = graphic.startFrame + key.at * span;
    if (first < frame && frame < last) keys.push({ ...key, at: (frame - first) / (last - first) });
  }
  if (last > first) keys.push(pose(last, 1));
  notes.add('Trimmed graphics retain sampled endpoint poses. Review easing between shortened keys.');
  return { ...item, keyframes: keys };
}

function sliceLayer(target, source, index, span, notes) {
  const layer = source.edit[target][index];
  const cut = overlap(layer, span);
  if (!cut) return;
  if (target === 'captions') return captionSlice(layer, span, cut, notes);
  if (target === 'graphics') return graphicSlice(layer, source.plan.graphics[index], source.plan, cut, notes);

  const { start, end, left, right } = cut;
  const item = { ...layer, start, end };
  if (left > layer.start || right < layer.end) {
    if (target === 'overlays') {
      if (!source.plan.overlays[index].source.still) item.sourceStart = (layer.sourceStart ?? 0) + (left - layer.start);
      if (item.fade) item.fade = Math.min(item.fade, (end - start) / 2);
    }
    notes.add('Trimmed titles and overlays replay their entrance and fades over the retained range.');
  }
  return item;
}

function trackSlices(source, spans, length, notes) {
  const items = [];
  for (const [i, track] of source.edit.audioTracks.entries()) {
    const { start, duration, sourceStart } = source.plan.tracks[i];
    const bed = track.role === 'music';
    const end = bed && track.duration === undefined ? length : start + duration;
    const ranges = bed ? [{ start: 0, end: length, shift: seconds => seconds }] : spans;
    if (bed) notes.add('Music stays anchored. Open-ended music follows the new end, explicit durations are clipped to fit.');
    for (const span of ranges) {
      const cut = overlap({ start, end }, span);
      if (!cut) continue;
      const item = { ...track, start: cut.start };
      if (!bed || track.duration !== undefined) item.duration = cut.end - cut.start;
      if (cut.left > start) item.sourceStart = sourceStart + (cut.left - start);
      if (!bed && cut.left > start) delete item.fadeIn;
      if (!bed && cut.right < end) delete item.fadeOut;
      const totalFade = (item.fadeIn ?? 0) + (item.fadeOut ?? 0);
      const available = cut.end - cut.start;
      if (totalFade > available) {
        const ratio = available / totalFade;
        if (item.fadeIn) item.fadeIn *= ratio;
        if (item.fadeOut) item.fadeOut = available - (item.fadeIn ?? 0);
      }
      items.push(item);
    }
  }
  return items;
}

export function retimeLayers(edit, source, picture, spans, notes) {
  // Keep original stacking order even when an item survives in several ranges.
  for (const target of ['titles', 'graphics', 'overlays', 'captions']) {
    if (!source.edit[target]) continue;
    const items = [];
    for (let i = 0; i < source.edit[target].length; i++) {
      for (const span of spans) {
        const item = sliceLayer(target, source, i, span, notes);
        if (item) items.push(item);
      }
    }
    if (target === 'captions') items.sort((a, b) => a.start - b.start);
    edit[target] = items;
  }
  if (source.edit.audioTracks) edit.audioTracks = trackSlices(source, spans, picture.frames / picture.fps, notes);
}
