import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { temporaryPath } from '../../../scripts/workspace-paths.mjs';
import { findVideoRuntime, run } from '../../src/tooling/video/runtime.mjs';
import { edit } from '../../src/tooling/video/edit.mjs';
import { revision } from '../../src/tooling/video/revision.mjs';
import { stateAt } from '../../src/tooling/video/motion.mjs';
import { motionFilter } from '../../src/tooling/video/motion-render.mjs';
import { pointAt } from '../../src/tooling/video/motion-path.mjs';
import { VIDEO_TOOLS, validate } from '../../src/tooling/video/contract.mjs';
import { describePlan, timeline } from '../../src/tooling/video/timeline.mjs';

const input = {
  clips: [{ color: '#111216', duration: 2 }, { color: '#112233', duration: 1, transition: 'fade', transitionDuration: 0.5 }],
  width: 640, height: 360, fps: 24,
};
const text = { type: 'text', start: 0, end: 2, text: '从起点到终点' };
const schema = name => VIDEO_TOOLS.find(tool => tool.name === name).inputSchema;

test('video_plan and video_edit accept the same ordered layers and return exact frame windows after joins', async () => {
  const edit = { ...input, graphics: [
    { type: 'rect', start: 0.01, end: 2.5, width: 0.5, height: 0.4, color: '#334455' },
    { ...text, keyframes: [{ at: 0, scale: 0.2 }, { at: 0.5, scale: 1, ease: 'spring' }] },
  ] };
  validate(schema('video_plan'), edit);
  validate(schema('video_edit'), edit);
  const plan = describePlan(await timeline({}, edit));
  assert.equal(plan.frames, 60);
  assert.deepEqual(plan.graphics, [
    { type: 'rect', startFrame: 1, endFrame: 60, keyframes: 0 },
    { type: 'text', startFrame: 0, endFrame: 48, keyframes: 2 },
  ]);
  await assert.rejects(timeline({}, { ...input, graphics: [{ ...text, end: 3 }] }), /graphic_out_of_range/);
});

test('graphics reject unsupported commands, malformed shapes and timing in the affected layer', async () => {
  for (const patch of [
    { type: 'js' }, { filter: 'movie=other' }, { color: '#111111;movie=x' },
    { keyframes: [{ at: 0, x: Infinity }] }, { keyframes: [{ at: 1, ease: 'random()' }] },
    { type: 'path', points: [{ x: 0, y: 0 }, { x: 'test', y: 1 }] },
  ]) {
    assert.throws(() => validate(schema('video_plan'), { ...input, graphics: [{ ...text, ...patch }] }),
      /video_invalid_input|video_unknown_field/);
  }

  for (const [layer, error] of [
    [{ type: 'text' }, /missing_text/],
    [{ type: 'counter' }, /missing_value/],
    [{ type: 'path' }, /missing_points/],
    [{ type: 'lineChart' }, /missing_series/],
    [{ type: 'rect', progress: 0 }, /invalid_field/],
    [{ type: 'lineChart', series: [{ values: [1, 2] }, { values: [1, 3, 2] }] }, /series_length_mismatch/],
    [{ type: 'lineChart', series: [{ values: [-6, 2] }], min: -5 }, /range_must_cover_values/],
    [{ ...text, keyframes: [{ at: 0.8 }, { at: 0.2 }] }, /keyframes_must_increase/],
    [{ ...text, keyframes: [{ at: 1, x: 1, c1: { x: 0.7, y: 0.3 } }] }, /requires_c1_c2/],
    [{ ...text, start: 0.01, end: 0.02 }, /out_of_range/],
  ]) {
    await assert.rejects(timeline({}, { ...input, graphics: [{ start: 0, end: 1, ...layer }] }), error);
  }
});

test('cubic travel and drawing share distance, support reverse seeking, and settle on exact final values', async () => {
  const from = { x: 0, y: 0.75 };
  const to = { x: 1, y: 0.75, c1: { x: 0, y: 0.25 }, c2: { x: 1, y: 0.25 } };
  const common = { start: 0, end: 1 };
  const plan = await timeline({}, { ...input, fps: 25, graphics: [
    { ...common, type: 'path', points: [from, to], progress: 0, keyframes: [{ at: 1, progress: 1, ease: 'linear' }] },
    { ...common, type: 'counter', ...from, value: -6, keyframes: [{ at: 1, ...to, value: 8, ease: 'linear' }] },
    { ...common, type: 'ellipse', scale: 0, keyframes: [
      { at: 0.5, scale: 1, ease: 'spring' }, { at: 1, opacity: 0, ease: 'hold' },
    ] },
  ] });
  const [line, counter, ellipse] = plan.graphics;
  const midpoint = stateAt(counter, 12);
  assert.ok(Math.abs(midpoint.x - 320) < 0.01);
  assert.ok(Math.abs(midpoint.y - 135) < 0.25);
  assert.equal(midpoint.value, 1);
  for (const frame of [24, 5, 12, 0, 8, 18, 12]) {
    const { end } = pointAt(line.lines[0].points, stateAt(line, frame).progress);
    const { x, y } = stateAt(counter, frame);
    assert.deepEqual({ x, y }, end);
  }
  assert.deepEqual(stateAt(counter, 12), midpoint);
  assert.ok(stateAt(ellipse, 4).scale > 1);
  assert.equal(stateAt(ellipse, 23).opacity, 1);
  assert.equal(stateAt(ellipse, 24).opacity, 0);
  assert.equal(stateAt(ellipse, 24).scale, 1);
});

test('lineChart maps a shared signed domain and synchronizes different series by sample time', async () => {
  const common = { start: 0, end: 1, type: 'lineChart' };
  const plan = await timeline({}, { ...input, graphics: [
    { ...common, series: [{ values: [-1e308, 1e308, 0] }, { values: [0, 0, -1e308] }] },
    { ...common, series: [{ values: [7, 7] }] },
  ] });
  const [large, flat] = plan.graphics;
  assert.deepEqual(large.lines.map(line => pointAt(line.points, 0.5).end), [{ x: 320, y: 0 }, { x: 320, y: 180 }]);
  assert.deepEqual(pointAt(flat.lines[0].points, 0.4).end, { x: 256, y: 180 });
});

async function scratch(t) {
  const base = process.env.TRYLO_TEST_SCRATCH ?? temporaryPath('video-tests');
  await mkdir(base, { recursive: true });
  const root = await mkdtemp(path.join(base, 'video-motion-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('CJK and numeric labels cannot inject ASS instructions or events, and cancelled scripts stop', async t => {
  const root = await scratch(t);
  const payload = '动效{\\pos(3,8)}\r\nDialogue: forged';
  const plan = await timeline({}, { ...input, graphics: [
    { ...text, text: payload },
    { type: 'counter', start: 0, end: 1, value: -15.3, decimals: 2, prefix: payload, suffix: '%' },
  ] });
  const filter = await motionFilter(plan, root);
  const ass = await readFile(path.join(root, 'graphics.ass'), 'utf8');
  assert.doesNotMatch(filter, /动效|forged/);
  assert.doesNotMatch(ass, /\\pos\(3,8\)|\r/);
  assert.equal(ass.match(/^Dialogue:/gm).length, 2);
  assert.match(ass, /\\NDialogue: forged-15\.30%/);
  await assert.rejects(motionFilter(plan, root, AbortSignal.abort()), { name: 'AbortError' });
});

test('real export decodes precise color, z-order, timing and path growth above 100 fps, then replays project edits',
  { skip: process.env.TRYLO_TEST_VIDEO !== '1' && 'Set TRYLO_TEST_VIDEO=1 for FFmpeg and FFprobe' }, async t => {
    const root = await scratch(t);
    const ctx = { root, ...await findVideoRuntime(root) };
    const common = { start: 0, end: 0.2 };
    const project = {
      width: 320, height: 180, fps: 120, saveProject: true, output: '动效.mp4',
      clips: [{ color: '#000000', duration: 0.2 }],
      graphics: [
        { ...common, type: 'rect', width: 0.4, height: 0.3, color: '#FF0000', radius: 8 },
        { type: 'ellipse', start: 12 / 120, end: 13 / 120, width: 0.2, height: 0.2, color: '#00FF00' },
        { ...common, type: 'path', points: [{ x: 0.1, y: 0.8 }, { x: 0.9, y: 0.8 }],
          color: '#0077FF', markerRadius: 7, strokeWidth: 10, progress: 0, keyframes: [{ at: 1, progress: 1 }] },
        { ...common, type: 'counter', value: 0, keyframes: [{ at: 1, value: 100 }], suffix: '%', y: 0.15, size: 32 },
      ],
    };
    validate(schema('video_edit'), project);
    const result = await edit(ctx, project);
    assert.equal(result.frames, 24);
    assert.equal(result.frameRate, '120/1');
    assert.equal(result.duration, 0.2);
    assert.equal(result.audio, null);
    const decode = file => run(ctx.ffmpeg, ['-v', 'error', '-xerror', '-i', path.join(root, file),
      '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-']);
    const data = await decode(result.path);
    const pixel = (buffer, frame, x, y) => {
      const index = ((frame * 180 + y) * 320 + x) * 3;
      return [...buffer.subarray(index, index + 3)];
    };
    assert.equal(data.length, 24 * 320 * 180 * 3);
    for (let frame = 0; frame < 24; frame++) {
      const [red, green] = pixel(data, frame, 160, 90);
      assert.ok(frame === 12 ? green > 200 && red < 50 : red > 200 && green < 50, `frame ${frame}: ${red},${green}`);
    }
    assert.ok(pixel(data, 4, 230, 144)[2] < 40);
    assert.ok(pixel(data, 22, 230, 144)[2] > 210);
    const restored = JSON.parse(await readFile(path.join(root, result.project), 'utf8'));
    assert.deepEqual(restored.graphics, project.graphics);
    const request = {
      path: result.project,
      changes: { graphics: [{ index: 1, set: { color: '#0000FF' } }] },
      preview: { start: 5 / 120, end: 6 / 120, count: 1 },
    };
    validate(schema('video_revision'), request);
    const [summary, jpeg] = await revision(ctx, request);
    const updated = JSON.parse(summary.text);
    assert.deepEqual(updated.preview.times, [5 / 120]);
    const preview = await run(ctx.ffmpeg, ['-v', 'error', '-f', 'mjpeg', '-i', 'pipe:0',
      '-vf', 'scale=320:180', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'], { stdin: Buffer.from(jpeg.data, 'base64') });
    assert.ok(pixel(preview, 0, 160, 90)[2] > 200);
    const replay = await edit(ctx, { ...updated.edit, output: 'modified.mp4' });
    assert.ok(pixel(await decode(replay.path), 5, 160, 90)[2] > 200);
    assert.deepEqual(JSON.parse(await readFile(path.join(root, result.project), 'utf8')), restored);
    assert.deepEqual(await readdir(path.join(root, '.trylo', 'tmp')), []);
  });

test('Windows libass wraps continuous CJK inside a requested width, including after a transition',
  { skip: process.env.TRYLO_TEST_VIDEO !== '1' || process.platform !== 'win32'
      ? 'Requires Windows Microsoft YaHei and TRYLO_TEST_VIDEO=1' : false }, async t => {
    const root = await scratch(t);
    const ctx = { root, ...await findVideoRuntime(root) };
    const project = {
      width: 320, height: 180, fps: 24,
      clips: [
        { color: '#000000', duration: 0.5 },
        { color: '#000000', duration: 0.5, transition: 'fade', transitionDuration: 0.25 },
      ],
      graphics: [{ type: 'text', start: 0.25, end: 0.75, width: 0.55, size: 22,
        text: '飞过光的河流与山丘再沿着原野向前走城市的轮廓逐渐清晰' }],
    };
    validate(schema('video_edit'), project);
    const result = await edit(ctx, project);
    assert.equal(result.frames, 18);
    const pixels = await run(ctx.ffmpeg, ['-v', 'error', '-xerror', '-i', path.join(root, result.path),
      '-pix_fmt', 'gray', '-f', 'rawvideo', '-']);
    assert.equal(pixels.length, 320 * 180 * 18);
    assert.ok(pixels.subarray(0, 320 * 180 * 6).every(n => n < 30));
    const last = pixels.subarray(-320 * 180);
    const ink = [];
    for (const [i, level] of last.entries()) if (level > 128) ink.push({ x: i % 320, y: Math.floor(i / 320) });
    assert.ok(ink.length > 500);
    assert.ok(ink.every(({ x }) => x > 65 && x < 255));
    assert.ok(ink.some(({ y }) => y < 70) && ink.some(({ y }) => y > 110));
  });
