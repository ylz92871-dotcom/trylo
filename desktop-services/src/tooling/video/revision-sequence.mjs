import { editSchema, validate } from './contract.mjs';
import { timeline } from './timeline.mjs';
import { retimeLayers } from './revision-layers.mjs';

// Player selections use the finished timeline. Each incoming clip takes
// ownership at its offset, including any overlap with the previous picture.
function sequenceForRanges({ clips, fps, frames }, ranges) {
  const sequence = [];
  for (const [i, { start, duration }] of ranges.entries()) {
    const first = Math.round(start * fps);
    const last = Math.round((start + duration) * fps);
    if (first < 0 || first >= frames || last > frames) {
      throw new Error(`video_range_out_of_bounds: ranges[${i}] timeline=${frames / fps}s`);
    }
    if (first >= last) throw new Error(`video_empty_range: ranges[${i}] fps=${fps}`);

    for (let j = 0; j < clips.length && clips[j].offset < last; j++) {
      const { offset } = clips[j];
      const end = clips[j + 1]?.offset ?? frames;
      if (end <= first) continue;
      const from = (Math.max(offset, first) - offset) / fps;
      const to = (Math.min(end, last) - offset) / fps;
      sequence.push({ index: j + 1, from, to });
    }
  }
  return sequence;
}

// Evaluate the old camera at the first and last retained pictures, not the
// end-exclusive boundary. A one-frame slice uses two identical endpoint poses.
function trimPath(keys, first, last, count, crop) {
  const left = first / (count - 1), right = (last - 1) / (count - 1);
  function sample(at, position) {
    const i = keys.findIndex(key => key.at >= at);
    const b = keys[i], a = keys[i - 1];
    if (!a || at === b.at) return { ...b, at: position };
    const u = (at - a.at) / (b.at - a.at);
    const t = crop ? (b.cut ? 0 : u) : u * u * (3 - 2 * u);
    const value = key => (a[key] ?? 0.5) * (1 - t) + (b[key] ?? 0.5) * t;
    return { at: position, x: value('x'), y: value('y'), ...(crop ? {} : { zoom: value('zoom') }) };
  }
  const points = keys.filter(key => key.at > left && key.at < right)
    .map(key => ({ ...key, at: (key.at - left) / (right - left) }));
  const start = sample(left, 0);
  delete start.cut;
  return [start, ...points, sample(right, 1)];
}

function selectedClip(source, item, notes) {
  const { index, path, from = 0, to } = item;
  if (!!index === !!path) throw new Error('video_sequence_choose_index_or_path');
  if (to !== undefined && to <= from) throw new Error('video_sequence_empty_range');
  if (path) return { path, start: from, ...(to !== undefined ? { duration: to - from } : {}) };

  const { fps, clips } = source.plan;
  const original = clips[index - 1];
  if (!original) throw new Error(`video_index_out_of_range: clips[${index}]`);
  const { count, speed, start, camera } = original;
  const first = Math.round(from * fps), last = to === undefined ? count : Math.round(to * fps);
  if (first >= last || last > count) throw new Error(`video_sequence_range_out_of_bounds: clips[${index}] length=${count / fps}`);

  const { transition, transitionDuration, ...clip } = source.edit.clips[index - 1];
  if (!first && last === count) return clip;

  if (original.source && !original.source.still) clip.start = start + first / fps * speed;
  clip.duration = Math.min(original.duration - first / fps * speed, (last - first) / fps * speed);
  if (camera) {
    delete clip.motion;
    clip.camera = trimPath(camera, first, last, count, false);
    notes.add('Camera endpoints sampled at the trimmed frames. Partial curves ease again between retained keys.');
  }
  if (clip.cropPath) clip.cropPath = trimPath(clip.cropPath, first, last, count, true);
  return clip;
}

// Joining adjacent pieces of the same source span prevents a split alone
// from restarting titles, chopping words or restarting audio fades.
function linkedSpans(source, plan, sequence) {
  const spans = [];
  const mapping = sequence.map(({ index, path, from = 0 }, i) => {
    const { count, offset } = plan.clips[i];
    const { fps } = plan;
    const destination = { start: offset / fps, end: (offset + count) / fps };
    if (path) return { path, from, to: from + plan.clips[i].duration, ...destination };
    const first = Math.round(from * fps);
    const start = source.clips[index - 1].offset + first;
    const end = Math.min(start + count, source.clips[index]?.offset ?? source.frames);
    const previous = spans.at(-1);
    if (end > start) {
      if (previous?.end === start && previous.offset + start - previous.start === offset) previous.end = end;
      else spans.push({ start, end, offset });
    }
    return { index, from: first / fps, to: (first + count) / fps, ...destination,
      linkedUntil: (offset + Math.max(0, end - start)) / fps };
  });
  // Adding decimal seconds can turn frame 18 into 18.000000000000004,
  // which the renderer would correctly interpret as starting on frame 19.
  const fps = plan.fps;
  const linked = spans.map(({ start, end, offset }) => ({
    start: start / fps, end: end / fps,
    shift(seconds) {
      const frame = Math.round(seconds * fps);
      if (frame / fps === seconds) return (frame + offset - start) / fps;
      return seconds + (offset - start) / fps;
    },
  }));
  return { mapping, spans: linked };
}

function checkTimingChanges(changes) {
  function touches(patch, fields) {
    return fields.some(field => Object.hasOwn(patch?.set ?? {}, field) || patch?.unset?.includes(field));
  }
  const joins = ['transition', 'transitionDuration'];
  if (touches(changes?.project, [...joins, 'fps'])
      || changes?.clips?.some(patch => touches(patch, [...joins, 'start', 'duration', 'speed']))) {
    throw new Error('video_sequence_timing_conflict: trim via from/to. Change speed, fps or joins in a separate edit and review layer timing.');
  }
}

export async function recut(ctx, source, input) {
  checkTimingChanges(input.changes);
  const sequence = input.ranges ? sequenceForRanges(source.plan, input.ranges) : input.sequence;
  const notes = new Set();
  if (source.plan.clips.some(c => c.overlap)) {
    const content = input.ranges ? 'picture and linked content' : 'linked content';
    notes.add(`Replaced transitions with hard cuts. Incoming clips own ${content} in former overlaps.`);
  }
  const { transition, transitionDuration, ...edit } = source.edit;
  edit.clips = sequence.map(item => selectedClip(source, item, notes));

  // Use the real planner for newly inserted paths, implicit durations and
  // frame rounding before attaching linked content to the new offsets.
  const picture = await timeline(ctx, { clips: edit.clips, fps: source.plan.fps });
  const { mapping, spans } = linkedSpans(source.plan, picture, sequence);
  retimeLayers(edit, source, picture, spans, notes);
  validate(editSchema, edit, 'sequence.edit');
  const plan = await timeline(ctx, edit);
  return { edit, plan, sequence: { mapping, notes: [...notes] } };
}
