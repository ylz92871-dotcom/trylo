// Small RGB grids preserve color and layout, including slides with the same
// color histogram. They are analysis data only. Previews use original frames.
export const gridWidth = 16, gridHeight = 12;

function change(a, b) {
  let sum = 0, squared = 0;
  for (let i = 0; i < a.length; i++) {
    const diff = a[i] - b[i];
    sum += Math.abs(diff);
    squared += diff * diff;
  }
  return { delta: sum / (255 * a.length), rms: Math.sqrt(squared / a.length) / 255 };
}

export const meanDifferenceLimit = 0.012;

export function similar(a, b, sharedContrast = 0) {
  const { delta, rms } = change(a, b);
  // A localized title over the same detailed image can raise RMS while
  // leaving very little mean error. Keep the stricter bound for flat slides.
  return delta < meanDifferenceLimit && rms < Math.max(0.04, 0.4 * sharedContrast);
}

function exposure(pixels) {
  const count = pixels.length / 3;
  let sum = 0, squared = 0;
  for (let i = 0; i < pixels.length; i += 3) {
    const luma = (0.2126 * pixels[i] + 0.7152 * pixels[i + 1] + 0.0722 * pixels[i + 2]) / 255;
    sum += luma;
    squared += luma * luma;
  }
  const brightness = sum / count;
  return { brightness, contrast: Math.sqrt(Math.max(0, squared / count - brightness ** 2)) };
}

// Compare peaks against local activity so pans and animation don't become
// many cuts. Sustained layout changes can also span multiple frames in a fade.
function changes(frames) {
  const boundaries = [];
  for (let i = 1; i < frames.length; i++) {
    const frame = frames[i];
    const near = frames.slice(Math.max(1, i - 3), i + 4).filter(f => f !== frame);
    const baseline = key => near.reduce((n, f) => n + f[key], 0) / Math.max(1, near.length);
    const cut = frame.scene >= 0.075 && frame.scene >= 2.4 * baseline('scene');
    const shift = frame.delta >= 0.045 && frame.delta > 2.8 * baseline('delta');
    // Squared differences retain localized changes (e.g. a title or panel
    // fading in) whose full-screen mean is low. Require a sustained burst.
    const layout = frame.rms >= 0.04 && frame.delta > 2.4 * baseline('delta')
      && near.some(f => f.rms >= 0.04 && Math.abs(f.time - frame.time) < 0.75);
    if (!cut && !shift && !layout) continue;

    // A one-sample flash that immediately returns to the same picture is
    // neither a new take nor evidence for a second cut on its return.
    const next = frames[i + 1];
    if (next && next.time - frame.time < 0.45 && similar(frames[i - 1].pixels, next.pixels)) {
      i++;
      continue;
    }
    const strength = Math.max(frame.scene, frame.delta);
    const previous = boundaries.at(-1);
    if (previous && frame.time - previous.time < (cut ? 0.45 : 0.75)) {
      if (strength <= previous.strength) continue;
      boundaries.pop();
    }
    boundaries.push({ index: i, time: frame.time, boundary: cut ? 'cut' : 'change', strength });
  }
  return boundaries;
}

// Split long continuous takes at real sample times. Mark these extra views
// separately so a screen recording with no cuts is still easy to navigate.
function coverage(frames, start, end, interval) {
  const boundaries = [{ index: 0, time: start, boundary: 'start' }, ...changes(frames)];
  const result = [];
  for (const [i, left] of boundaries.entries()) {
    const right = boundaries[i + 1] ?? { index: frames.length, time: end };
    result.push(left);
    const span = right.time - left.time;
    const parts = Math.min(right.index - left.index, Math.ceil(span / interval));
    let cursor = left.index;
    for (let n = 1; n < parts; n++) {
      const desired = left.time + n * span / parts;
      const last = right.index - (parts - n);
      cursor++;
      while (cursor < last && Math.abs(frames[cursor + 1].time - desired) < Math.abs(frames[cursor].time - desired)) cursor++;
      result.push({ index: cursor, time: frames[cursor].time, boundary: 'coverage' });
    }
  }
  return result;
}

function representative(frames, start, end) {
  const mean = new Float64Array(frames[0].pixels.length);
  // Transitions get sampled more often. Weight by time on screen to avoid
  // making a short burst of transition frames the dominant picture.
  for (const [index, frame] of frames.entries()) {
    const held = (frames[index + 1]?.time ?? end) - frame.time;
    const weight = held / (end - frames[0].time);
    for (let i = 0; i < mean.length; i++) mean[i] += frame.pixels[i] * weight;
  }

  let best, highest = -Infinity;
  for (const frame of frames) {
    const distance = change(mean, frame.pixels).delta;
    const edge = Math.abs((frame.time - start) / (end - start) - 0.5);
    const value = Math.min(frame.contrast, 0.15) - 1.5 * distance - 0.08 * edge;
    if (value > highest) {
      best = frame;
      highest = value;
    }
  }
  return best;
}

const rounded = number => Number(number.toFixed(4));

function finalView(group, best) {
  const last = group.at(-1);
  if (last.contrast < 0.015 || last.brightness < 0.055 || last.brightness > 0.945) return best;
  if (similar(last.pixels, best.pixels)) return best;
  // Require an uninterrupted hold before promoting a late reveal. A flash
  // or a fade out should not replace a representative middle frame.
  for (let i = group.length - 2; i >= 0; i--) {
    const frame = group[i];
    if (!similar(frame.pixels, last.pixels) || similar(frame.pixels, best.pixels)) break;
    if (last.time - frame.time >= 0.2) return frame;
  }
  return best;
}

export function indexSamples(samples, start, end, interval, preferEnding = false) {
  if (!samples.length) throw new Error('video_storyboard_no_frames: choose a wider source interval');
  const frames = samples.map((sample, i) => ({
    ...sample, ...exposure(sample.pixels),
    ...(i ? change(sample.pixels, samples[i - 1].pixels) : { delta: 0, rms: 0 }),
  }));
  const boundaries = coverage(frames, start, end, interval);

  return boundaries.map(({ index, time: left, boundary }, i) => {
    const next = boundaries[i + 1];
    const right = next?.time ?? end;
    const group = frames.slice(index, next?.index);
    const best = representative(group, left, right);
    const { pixels, time, brightness, contrast } = preferEnding && !next ? finalView(group, best) : best;
    const motion = group.slice(1).reduce((n, f) => n + f.delta, 0) / Math.max(1, group.length - 1);
    const flags = [];
    if (right - left < 0.8) flags.push('brief');
    if (brightness < 0.055) flags.push('dark');
    if (brightness > 0.945) flags.push('bright');
    if (contrast < 0.015) flags.push('low-contrast');
    if (group.length > 1 && motion < 0.001) flags.push('static');

    return {
      number: i + 1, start: left, end: right, time, boundary, samples: group.length,
      brightness: rounded(brightness), contrast: rounded(contrast), motion: rounded(motion), flags, pixels,
    };
  });
}
