import { between, chartLines, coordinate, measurePath, pointAt } from './motion-path.mjs';

const clamp = t => Math.max(0, Math.min(1, t));
const curves = {
  linear: t => t,
  smooth: t => t * t * (3 - 2 * t),
  inCubic: t => t ** 3,
  outCubic: t => 1 - (1 - t) ** 3,
  hold: t => t < 1 ? 0 : 1,
  // Underdamped step response, with a short overshoot and a precise finish.
  spring: t => 1 - (1 - t ** 4) * Math.exp(-7 * t) * (Math.cos(10 * t) + 0.7 * Math.sin(10 * t)),
};

const allowed = {
  text: ['text'], size: ['text', 'counter'], align: ['text', 'counter'], bold: ['text', 'counter'],
  prefix: ['counter'], suffix: ['counter'], decimals: ['counter'], value: ['counter'],
  radius: ['rect'], points: ['path'], series: ['lineChart'], min: ['lineChart'], max: ['lineChart'],
  progress: ['path', 'lineChart'], markerRadius: ['path', 'lineChart'], strokeWidth: ['path', 'lineChart'],
  height: ['rect', 'ellipse', 'path', 'lineChart'],
};

function checkLayer(layer) {
  const { type, keyframes = [] } = layer;
  for (const item of [layer, ...keyframes]) {
    for (const field of Object.keys(item)) {
      if (allowed[field] && !allowed[field].includes(type)) {
        throw new Error(`video_graphic_invalid_field: ${field} for ${type}`);
      }
    }
  }
  if (type === 'text' && !layer.text) throw new Error('video_graphic_missing_text');
  if (type === 'path' && !layer.points) throw new Error('video_graphic_missing_points');
  if (type === 'lineChart' && !layer.series) throw new Error('video_graphic_missing_series');
  if (type === 'counter' && layer.value === undefined && !keyframes.some(key => key.value !== undefined)) {
    throw new Error('video_graphic_missing_value');
  }
}

const base = { x: 0.5, y: 0.5, opacity: 1, scale: 1, rotation: 0, progress: 1, value: 0 };

function pose(previous, item) {
  return Object.fromEntries(Object.keys(base).map(field => [field, item[field] ?? previous[field]]));
}

function poses(layer, width, height) {
  const keys = [{ at: 0, state: pose(base, layer) }];
  for (const [index, key] of (layer.keyframes ?? []).entries()) {
    const previous = keys.at(-1);
    if (index && key.at <= previous.at) throw new Error('video_graphic_keyframes_must_increase');
    const state = pose(previous.state, key);
    if (key.at === 0 && (key.c1 || key.c2)) throw new Error('video_graphic_cubic_requires_destination_after_0');
    const path = key.c1 || key.c2
      ? measurePath([previous.state, { ...state, c1: key.c1, c2: key.c2 }], width, height)
      : undefined;
    if (!key.at) keys.pop();
    keys.push({ at: key.at, state, path, ease: key.ease ?? 'smooth' });
  }
  return keys.map(key => ({
    ...key, state: { ...key.state, x: coordinate(key.state.x * width), y: coordinate(key.state.y * height) },
  }));
}

// First frame timestamp >= seconds. Compare in seconds to avoid rounding a
// frame-aligned timestamp up when multiplying by the frame rate.
export function frameAtOrAfter(seconds, fps) {
  const n = Math.floor(seconds * fps);
  return n / fps < seconds ? n + 1 : n;
}

export function prepareGraphics(layers, { frames, width, height, fps }) {
  return layers.map((layer, i) => {
    checkLayer(layer);
    const startFrame = frameAtOrAfter(layer.start, fps);
    const endFrame = Math.min(frames, frameAtOrAfter(layer.end, fps));
    if (layer.end > (frames + 0.5) / fps || startFrame >= endFrame) {
      throw new Error(`video_graphic_out_of_range: graphics[${i}] timeline=${frames / fps}s`);
    }
    const keys = poses(layer, width, height);
    const boxWidth = coordinate((layer.width ?? 1) * width);
    const boxHeight = coordinate((layer.height ?? 1) * height);
    let lines;
    if (layer.type === 'path') {
      lines = [{ color: layer.color, points: measurePath(layer.points, boxWidth, boxHeight) }];
    } else if (layer.type === 'lineChart') {
      lines = chartLines(layer, boxWidth, boxHeight);
    }
    return { layer, startFrame, endFrame, keys, boxWidth, boxHeight, lines };
  });
}

export function describeGraphics(graphics) {
  return graphics.map(({ layer, startFrame, endFrame }) => ({
    type: layer.type, startFrame, endFrame, keyframes: layer.keyframes?.length ?? 0,
  }));
}

export function stateAt(graphic, frame) {
  const { startFrame, endFrame, keys } = graphic;
  const at = (frame - startFrame) / Math.max(1, endFrame - startFrame - 1);
  if (at <= 0) return keys[0].state;
  const index = keys.findIndex(key => key.at >= at);
  if (index < 0) return keys.at(-1).state;
  const from = keys[index - 1], to = keys[index];
  if (to.at === at) return to.state;
  const t = curves[to.ease]((at - from.at) / (to.at - from.at));
  const position = to.path ? pointAt(to.path, t).end : between(from.state, to.state, t);
  const interpolate = field => from.state[field] * (1 - t) + to.state[field] * t;
  return {
    ...position,
    opacity: clamp(interpolate('opacity')), progress: clamp(interpolate('progress')),
    scale: Math.max(0, interpolate('scale')), rotation: interpolate('rotation'), value: interpolate('value'),
  };
}
