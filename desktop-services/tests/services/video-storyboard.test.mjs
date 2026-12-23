import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { temporaryPath } from '../../../scripts/workspace-paths.mjs';
import { validate, VIDEO_TOOLS } from '../../src/tooling/video/contract.mjs';
import { findVideoRuntime, run } from '../../src/tooling/video/runtime.mjs';
import { inspect } from '../../src/tooling/video/inspect.mjs';
import { timeline } from '../../src/tooling/video/timeline.mjs';
import { storyboardTool } from '../../src/tooling/video/storyboard-schema.mjs';
import { storyboard } from '../../src/tooling/video/storyboard.mjs';
import { indexSamples } from '../../src/tooling/video/storyboard-analysis.mjs';
import { selectShots } from '../../src/tooling/video/storyboard-edit.mjs';

test('storyboard accepts a single media source and rejects invalid selections, filters and writes', async () => {
  const input = { path: '录屏.mp4' };
  validate(storyboardTool.inputSchema, { ...input, select: [2, 1], targetDuration: 3, page: 2, images: false });
  for (const extra of [{ select: [] }, { select: [0] }, { targetDuration: 0 }, { pageSize: 1.1 },
    { page: 0 }, { interval: -1 }, { images: 'false' }, { output: 'a.jpg' }, { filter: 'movie=a' }]) {
    assert.throws(() => validate(storyboardTool.inputSchema, { ...input, ...extra }), /video_(invalid_input|unknown_field)/);
  }
  await assert.rejects(storyboard({}, { path: '../outside.mp4' }), /workspace_relative_path/);
});

function sample(time, rgb, scene = 0) {
  return { time, pixels: Buffer.from(Array(16 * 12).fill(rgb).flat()), scene };
}

test('the representative frame favors sustained content over a flash at the midpoint', () => {
  const gray = [130, 145, 118];
  const samples = Array.from({ length: 8 }, (_, i) => sample(i / 4, i === 4 ? [255, 255, 255] : gray));
  const shots = indexSamples(samples, 0, 2, 8);
  assert.equal(shots.length, 1);
  const [shot] = shots;
  assert.notEqual(shot.time, 1);
  assert.ok(shot.time > 0 && shot.time < 2);
  assert.ok(shot.brightness > 0.45 && shot.brightness < 0.65);
});

test('a densely sampled transition cannot outvote a longer stable view', () => {
  const frames = Array.from({ length: 10 }, (_, i) => sample(i / 60, [110 + i, 90, 65]));
  for (const time of [0.2, 0.45, 0.7, 0.95]) frames.push(sample(time, [130, 100, 68]));
  const [shot] = indexSamples(frames, 0, 1.2, 8);
  assert.ok(shot.time >= 0.2);
});

test('a tight visual budget favors a stable take over a subsecond transition', () => {
  const frames = [sample(0, [55, 120, 124]), sample(0.25, [70, 150, 145]), sample(0.5, [40, 60, 120], 0.6)];
  for (let i = 3; i < 14; i++) frames.push(sample(i / 4, [40, 60, 120]));
  const shots = indexSamples(frames, 0, 3.5, 8);
  const result = selectShots({ path: 'a.mp4', targetDuration: 0.5 }, shots);
  assert.deepEqual(result.selected.map(s => s.number), [2]);
});

test('gradual motion uses coverage windows and does not masquerade as a sequence of hard cuts', () => {
  const samples = Array.from({ length: 80 }, (_, i) => sample(5 + i / 4, [18 + i * 2, 90, 120], 0.1));
  const shots = indexSamples(samples, 5, 25, 8);
  assert.deepEqual(shots.map(shot => shot.boundary), ['start', 'coverage', 'coverage']);
  assert.equal(shots[0].start, 5);
  assert.equal(shots.at(-1).end, 25);
  for (const [i, shot] of shots.entries()) {
    assert.ok(shot.time >= shot.start && shot.time < shot.end);
    if (i > 0) assert.equal(shot.start, shots[i - 1].end);
  }
});

test('a panel that fades into a small region changes the view even on an unchanged background', () => {
  const samples = Array.from({ length: 24 }, (_, i) => {
    const frame = sample(i / 4, [80, 80, 80]);
    if (i >= 12) frame.pixels.fill(i === 12 ? 138 : 196, 0, 12 * 3);
    return frame;
  });
  const shots = indexSamples(samples, 0, 6, 8);
  assert.deepEqual(shots.map(shot => shot.boundary), ['start', 'change']);
  assert.ok(shots[0].time < 3 && shots[1].time > 3.25);
});

test('selection skips blank and duplicate views, preserves explicit order and apportions a frame budget', () => {
  const samples = [[0, 0, 0], [225, 80, 30], [20, 80, 185], [225, 80, 30]]
    .flatMap((color, i) => Array.from({ length: 8 }, (_, n) => sample(i * 2 + n / 4, color, i && n === 0 ? 0.8 : 0)));
  const shots = indexSamples(samples, 0, 8, 8);
  const input = { path: 'a.mp4', targetDuration: 4 };
  assert.deepEqual(selectShots(input, shots).selected.map(p => p.number), [2, 3]);
  const result = selectShots({ ...input, select: [4, 1, 2], targetDuration: 2.07 }, shots);
  assert.deepEqual(result.selected.map(p => p.number), [4, 1, 2]);
  assert.equal(result.editDuration, 62 / 30);
  assert.ok(result.editDuration <= 2.07);
  assert.equal(result.edit.clips[0].path, input.path);
  const exact = selectShots({ ...input, select: [2, 3, 4], targetDuration: 4.1 }, shots);
  assert.equal(exact.editDuration, 4.1, 'the exact 123rd frame must fit even though 4.1 * 30 rounds down');
  assert.equal(selectShots({ ...input, select: [2, 3, 4], targetDuration: 4.0999999 }, shots).editDuration, 122 / 30);
  assert.throws(() => selectShots({ ...input, select: [7] }, shots), /shot_not_found/);
  assert.throws(() => selectShots({ ...input, select: [2, 1], targetDuration: 0.05 }, shots), /target_too_short/);
});

test('real footage keeps exact cut times, searchable pages, source-relative times and a decodable labeled sheet',
  { skip: process.env.TRYLO_TEST_VIDEO !== '1' && 'Set TRYLO_TEST_VIDEO=1 for FFmpeg and FFprobe' }, async t => {
    const base = process.env.TRYLO_TEST_SCRATCH ?? temporaryPath('video-tests');
    await mkdir(base, { recursive: true });
    const root = await mkdtemp(path.join(base, 'video-storyboard-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const ctx = { root, ...await findVideoRuntime(root) };
    const input = { path: '切 镜.mp4', pageSize: 2 };
    await run(ctx.ffmpeg, [
      '-nostdin', '-v', 'error', ...['black', 'red', 'blue', 'red'].flatMap(color =>
        ['-f', 'lavfi', '-i', 'color=' + color + ':s=320x180:r=24:d=1']),
      '-filter_complex', '[0:v][1:v][2:v][3:v]concat=n=4:v=1:a=0[v]', '-map', '[v]', '-c:v', 'libx264', input.path,
    ], { cwd: root });

    const [text, sheet] = await storyboard(ctx, input);
    const first = JSON.parse(text.text);
    assert.equal(first.totalShots, 4);
    assert.equal(first.nextPage, 2);
    assert.deepEqual(first.shots.map(s => [s.start, s.end]), [[0, 1], [1, 2]]);
    assert.ok(first.shots[0].flags.includes('dark'));
    assert.equal(sheet.mimeType, 'image/jpeg');
    const decoded = await run(ctx.ffmpeg, ['-v', 'error', '-f', 'image2pipe', '-i', 'pipe:0',
      '-vf', 'scale=100:60', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'],
    { stdin: Buffer.from(sheet.data, 'base64') });
    const pixel = (x, y) => decoded[(y * 100 + x) * 3];
    assert.ok(pixel(25, 25) < 15 && pixel(75, 25) > 210, 'previews must match the black then red source');
    assert.ok(decoded.subarray(50 * 100 * 3).some(value => value > 130), 'labels must be visible in the footer');

    const next = await storyboard(ctx, { ...input, page: 2, select: [3, 2], targetDuration: 1.51, images: false });
    assert.equal(next.length, 1);
    const second = JSON.parse(next[0].text);
    assert.deepEqual(second.shots.map(s => s.number), [3, 4]);
    assert.equal(second.nextPage, null);
    assert.ok(second.edit.clips[0].start >= 2 && second.edit.clips[1].start < 2);
    validate(VIDEO_TOOLS.find(t => t.name === 'video_plan').inputSchema, second.edit);
    assert.equal((await timeline(ctx, second.edit)).frames, 45);
    const [many, ...sheets] = await storyboard(ctx, { path: input.path, interval: 0.2, pageSize: 14 });
    assert.equal(JSON.parse(many.text).shots.length, 14);
    assert.equal(sheets.length, 2, 'large pages split into readable sheets without truncating views');
    const [range] = await storyboard(ctx, { ...input, start: 1.3, duration: 1.2, images: false });
    assert.deepEqual(JSON.parse(range.text).shots.map(s => [s.start, s.end]), [[1.3, 2], [2, 2.5]]);
    await assert.rejects(storyboard(ctx, { ...input, start: 4 }), /out_of_range/);
    await assert.rejects(storyboard(ctx, { ...input, page: 3 }), /page_out_of_range/);
    await assert.rejects(storyboard({ ...ctx, signal: AbortSignal.abort() }, input), { name: 'AbortError' });
    assert.deepEqual(await readdir(root), [input.path]);

    await run(ctx.ffmpeg, ['-nostdin', '-v', 'error', '-display_rotation:v:0', '90',
      '-i', input.path, '-c', 'copy', 'phone.mp4'], { cwd: root });
    const phone = await inspect(ctx, { path: 'phone.mp4' });
    assert.deepEqual([phone.width, phone.height, phone.rotation], [320, 180, 90]);
    const [rotated] = await storyboard(ctx, { path: 'phone.mp4' });
    const display = JSON.parse(rotated.text);
    assert.deepEqual([display.width, display.height], [180, 320]);
    assert.equal(display.edit.width / display.edit.height, 9 / 16);

    await run(ctx.ffmpeg, ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i',
      'color=orange:s=180x320:r=24:d=1', '-c:v', 'libx264', 'portrait.mp4'], { cwd: root });
    const [portrait] = await storyboard(ctx, { path: 'portrait.mp4' });
    const { edit } = JSON.parse(portrait.text);
    assert.equal(edit.width / edit.height, 9 / 16);
  });

test('music alignment keeps source ranges, total frames and the rate tolerance across neighboring joins', () => {
  const ends = [0, 1.6, 100 / 30, 4.8];
  const shots = ends.slice(1).map((end, i) => ({ start: ends[i], end, number: i + 1, time: (ends[i] + end) / 2 }));
  const times = [0, 0.6, 1.2, 1.8, 2.4, 3, 3.6, 4.2, 4.8, 5.4];
  const input = { path: 'bird.mp4', select: [1, 2, 3] };
  const plain = selectShots(input, shots);
  const aligned = selectShots({ ...input, beatSync: { times } }, shots);
  assert.deepEqual(aligned.selected.map(s => s.outputStart), [0, 1.8, 3.6]);
  assert.equal(aligned.alignedCuts, 2);
  assert.equal(aligned.editDuration, 4.8);
  assert.deepEqual(aligned.edit.clips.map(({ speed, ...rest }) => rest), plain.edit.clips);
  assert.deepEqual(aligned.edit.clips.map(c => Math.round(30 * c.duration / c.speed)), [54, 54, 36]);
  const fixed = selectShots({ ...input, beatSync: { times, maxSpeedChange: 0.01 } }, shots);
  assert.deepEqual(fixed.edit, plain.edit);
  assert.equal(fixed.alignedCuts, 0);
  assert.throws(() => selectShots({ ...input, beatSync: { times: [0.5, 0.2] } }, shots), /times_out_of_order/);
  for (const beatSync of [{ times: [] }, { times: [-1] }, { times, maxSpeedChange: -0.1 }]) {
    assert.throws(() => validate(storyboardTool.inputSchema, { ...input, beatSync }), /video_invalid_input/);
  }
});
