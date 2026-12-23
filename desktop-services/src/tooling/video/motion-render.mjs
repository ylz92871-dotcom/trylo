import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { escapeAssText } from './captions.mjs';
import { stateAt } from './motion.mjs';
import { coordinate, pointAt } from './motion-path.mjs';

const px = n => Number(coordinate(n).toFixed(3));
const hex = n => Math.round(n).toString(16).padStart(2, '0');
const xy = ({ x, y }) => `${px(x)} ${px(y)}`;

function paint(color = '#FFFFFF', opacity) {
  const bgr = color.slice(1).match(/../g).reverse().join('');
  return `\\1c&H${bgr}&\\3c&H${bgr}&\\alpha&H${hex(255 * (1 - opacity))}&`;
}

const isLabel = layer => layer.type === 'text' || layer.type === 'counter';

function label(layer, state, plan) {
  const align = { left: 4, center: 5, right: 6 }[layer.align ?? 'center'];
  const size = (layer.size ?? Math.min(plan.width, plan.height) * 0.09) * state.scale;
  const content = layer.type === 'counter'
    ? `${layer.prefix ?? ''}${state.value.toFixed(layer.decimals ?? 0)}${layer.suffix ?? ''}`
    : layer.text;
  const style = `\\an${align}\\pos(${px(state.x)},${px(state.y)})\\frz${px(-state.rotation % 360)}\\fs${px(size)}`;
  const text = escapeAssText(content).replaceAll('\n', '\\N');
  return `{${style}\\b${layer.bold === false ? 0 : 1}${paint(layer.color, state.opacity)}}${text}`;
}

function transform({ boxWidth, boxHeight }, state) {
  const angle = (state.rotation % 360) * Math.PI / 180;
  const c = Math.cos(angle) * state.scale, s = Math.sin(angle) * state.scale;
  return ({ x, y }) => {
    const dx = x - boxWidth / 2, dy = y - boxHeight / 2;
    return { x: state.x + dx * c - dy * s, y: state.y + dy * c + dx * s };
  };
}

// Four tangent cubic arcs cover rounded rectangles, ellipses and endpoint dots.
function rounded(project, w, h, rx, ry) {
  const k = 4 / 3 * Math.tan(Math.PI / 8);
  const dx = rx * (1 - k), dy = ry * (1 - k);
  const p = (x, y) => xy(project({ x, y }));
  if (!rx || !ry) return `m ${p(0, 0)} l ${p(w, 0)} ${p(w, h)} ${p(0, h)}`;
  return [
    `m ${p(rx, 0)} l ${p(w - rx, 0)} b ${p(w - dx, 0)} ${p(w, dy)} ${p(w, ry)}`,
    `l ${p(w, h - ry)} b ${p(w, h - dy)} ${p(w - dx, h)} ${p(w - rx, h)}`,
    `l ${p(rx, h)} b ${p(dx, h)} ${p(0, h - dy)} ${p(0, h - ry)}`,
    `l ${p(0, ry)} b ${p(0, dy)} ${p(dx, 0)} ${p(rx, 0)}`,
  ].join(' ');
}

function artwork(graphic, state) {
  const { layer, boxWidth: w, boxHeight: h, lines } = graphic;
  const project = transform(graphic, state);
  const draw = (color, shape, border = 0) =>
    `{\\an7\\pos(0,0)\\p1\\bord${px(border)}${paint(color, state.opacity)}}${shape}`;
  if (!lines) {
    const ellipse = layer.type === 'ellipse';
    const radius = Math.min(layer.radius ?? 0, w / 2, h / 2);
    return [draw(layer.color, rounded(project, w, h, ellipse ? w / 2 : radius, ellipse ? h / 2 : radius))];
  }

  const events = [];
  for (const { points, color } of lines) {
    const { index, end } = pointAt(points, state.progress);
    if (state.progress > 0) {
      const visible = points.slice(0, index).map(point => xy(project(point)));
      // Retrace the open stroke so ASS's implicit close adds no filled triangle.
      const middle = visible.slice(1);
      const path = [`m ${visible[0]} l`, ...middle, xy(project(end)), ...middle.reverse()].join(' ');
      events.push(draw(color, path, (layer.strokeWidth ?? 4) * state.scale / 2));
    }
    const r = layer.markerRadius;
    if (r) {
      const dot = p => project({ x: end.x + p.x - r, y: end.y + p.y - r });
      events.push(draw(color, rounded(dot, 2 * r, 2 * r, r, r)));
    }
  }
  return events;
}

function timestamp(frame) {
  const pad = n => String(n).padStart(2, '0');
  const seconds = Math.floor(frame / 100);
  return `${Math.floor(seconds / 3600)}:${pad(Math.floor(seconds / 60) % 60)}:${pad(seconds % 60)}.${pad(frame % 100)}`;
}

function frameEvents(graphic, frame, plan) {
  const state = stateAt(graphic, frame);
  if (!state.opacity || !state.scale) return [];
  const { layer } = graphic;
  return isLabel(layer) ? [label(layer, state, plan)] : artwork(graphic, state);
}

// Merge unchanged runs into a single event. Yield batches to keep cancellation
// responsive and memory proportional to the current artwork, not the whole film.
async function* script(plan, signal) {
  const font = process.platform === 'win32' ? 'Microsoft YaHei' : 'sans-serif';
  yield `[Script Info]
ScriptType: v4.00+
PlayResX: ${plan.width}
PlayResY: ${plan.height}
WrapStyle: 0
ScaledBorderAndShadow: yes
[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Art,${font},20,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,7,0,0,0,1
[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;
  for (const [z, graphic] of plan.graphics.entries()) {
    const margin = isLabel(graphic.layer) ? Math.max(0, Math.round((plan.width - graphic.boxWidth) / 2)) : 0;
    let start = graphic.startFrame, batch = '';
    let current = frameEvents(graphic, start, plan);
    const lastChange = start + Math.ceil(graphic.keys.at(-1).at * (graphic.endFrame - start - 1));
    for (let frame = start + 1; frame <= lastChange; frame++) {
      signal?.throwIfAborted();
      const next = frameEvents(graphic, frame, plan);
      if (current.length !== next.length || current.some((value, i) => value !== next[i])) {
        batch += dialogue(z, margin, start, frame, current);
        start = frame;
        current = next;
      }
      if (batch.length >= 65536 || frame % 256 === 0) {
        if (batch) yield batch;
        else await setImmediate(undefined, { signal });
        batch = '';
      }
    }
    yield batch + dialogue(z, margin, start, graphic.endFrame, current);
  }
}

function dialogue(z, margin, start, end, events) {
  return events.map(event => `Dialogue: ${z},${timestamp(start)},${timestamp(end)},Art,,${margin},${margin},0,,${event}\n`).join('');
}

export async function motionFilter(plan, dir, signal) {
  await writeFile(path.join(dir, 'graphics.ass'), script(plan, signal), { flag: 'wx', signal });
  // Give each frame a unique ASS centisecond even above 100 fps. Sample its
  // midpoint, then restore the exact timeline before titles, captions and audio.
  const filter = plan.graphics.some(({ layer }) => isLabel(layer))
    ? 'subtitles=filename=graphics.ass:wrap_unicode=1' : 'ass=filename=graphics.ass';
  return `settb=1/1000,setpts=N*10+5,${filter},settb=1/${plan.fps},setpts=N`;
}
