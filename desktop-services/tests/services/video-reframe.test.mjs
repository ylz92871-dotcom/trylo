import test from 'node:test';
import assert from 'node:assert/strict';
import { VIDEO_TOOLS, validate } from '../../src/tooling/video/contract.mjs';
import { cameraPath } from '../../src/tooling/video/visuals.mjs';
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { temporaryPath } from '../../../scripts/workspace-paths.mjs';
import { findVideoRuntime, run } from '../../src/tooling/video/runtime.mjs';
import { edit } from '../../src/tooling/video/edit.mjs';
import { timeline } from '../../src/tooling/video/timeline.mjs';
import { reframe } from '../../src/tooling/video/reframe.mjs';
import { analyze } from '../../src/tooling/video/reframe-analysis.mjs';

const schema = name => VIDEO_TOOLS.find(tool => tool.name === name)?.inputSchema;
const path = 'demo.mp4';
const cropPath = [{ at: 0, x: 0.1, y: 0.5 }, { at: 1, x: 0.9, y: 0.5 }];

test('video_reframe publishes a numeric-only crop path and read-only arguments', () => {
  const scan = schema('video_reframe');
  assert.ok(scan);
  validate(scan, { path, focus: { x: 0.2, y: 0.9 } });
  for (const patch of [{ output: 'write.mp4' }, { width: 111 }, { focus: { x: 2, y: 0.5 } }, { fps: 0 }]) {
    assert.throws(() => validate(scan, { path, ...patch }), /invalid_input|unknown_field/);
  }
  const clip = { path, cropPath, fit: 'cover' };
  validate(schema('video_plan'), { clips: [clip] });
  assert.throws(() => cameraPath({ ...clip, cropY: 0.5 }), /crop_path/);
  assert.throws(() => cameraPath({ ...clip, cropPath: cropPath.toReversed() }), /crop_path/);
  assert.throws(() => validate(schema('video_edit'), { clips: [{ ...clip, cropPath: [cropPath[0],
    { ...cropPath[1], x: '1; movie=secret' }] }] }), /invalid_input/);
});

test('stabilization suppresses oscillations, resets at cuts and maps manual vertical focus to crop travel', () => {
  const frames = Array.from({ length: 20 }, (_, i) => ({
    time: i / 10, change: 0.01, position: (i < 10 ? 0.23 : 0.8) + (i % 2) * 0.01,
    cut: i === 10, confidence: 0.8, reason: 'contrast',
  }));
  const options = { horizontal: false, span: 0.4, start: 0, end: 2, fps: 10, tracking: 'normal' };
  const { cropPath, scenes } = analyze(frames, options);
  assert.equal(scenes.length, 2);
  assert.equal(cropPath.length, 4);
  assert.equal(cropPath[0].y, cropPath[1].y);
  assert.equal(cropPath[2].cut, true);
  assert.equal(cropPath[2].y, 1);
  const locked = analyze(frames, { ...options, focus: { x: 1, y: 0.35 } });
  assert.ok(locked.cropPath.every(key => key.y === 0.25 && key.x === 0.5));
});

test('real crop follows moving subject across full source, holds through hard cut, preserves audio and handles static fallback',
  { skip: process.env.TRYLO_TEST_VIDEO !== '1' && 'Set TRYLO_TEST_VIDEO=1 for FFmpeg and FFprobe' }, async t => {
    const base = process.env.TRYLO_TEST_SCRATCH ?? temporaryPath('video-tests');
    await mkdir(base, { recursive: true });
    const root = await mkdtemp(join(base, 'reframe-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const ctx = { root, ...await findVideoRuntime(root) };
    await run(ctx.ffmpeg, ['-nostdin', '-v', 'error',
      '-f', 'lavfi', '-i', 'color=black:s=640x360:r=30:d=3',
      '-f', 'lavfi', '-i', 'color=white:s=60x80:r=30:d=3',
      '-f', 'lavfi', '-i', 'color=blue:s=640x360:r=30:d=1',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4',
      '-filter_complex', "[0:v][1:v]overlay=x='64+445*t/3':y=140[move];[move][2:v]concat=n=2:v=1:a=0[out]",
      '-map', '[out]', '-map', '3:a', '-c:v', 'libx264', '-c:a', 'aac', path], { cwd: root });
    const result = await reframe(ctx, { path, width: 180, height: 320 });
    assert.deepEqual(await readdir(root), [path]);
    assert.ok(result.scenes.some(scene => scene.flags.includes('low-confidence') && scene.flags.includes('static')));
    assert.ok(result.samples.some(sample => sample.reason === 'motion'));
    const keys = result.edit.clips[0].cropPath;
    assert.ok(keys.some(key => key.cut && Math.round(key.at * 119) === 90));
    assert.ok(keys[0].x < 0.1 && keys.some(key => key.x > 0.85));
    validate(schema('video_edit'), result.edit);
    const file = await edit(ctx, result.edit);
    assert.equal(file.frames, 120);
    assert.equal(file.audio, 'aac');
    const raw = await run(ctx.ffmpeg, ['-v', 'error', '-xerror', '-i', join(root, file.path),
      '-pix_fmt', 'gray', '-f', 'rawvideo', '-']);
    for (let i = 0; i < 90; i++) {
      const row = raw.subarray((i * 320 + 160) * 180, (i * 320 + 161) * 180);
      assert.ok(row.filter(value => value > 180).length > 45, 'subject lost at frame ' + i);
    }
    const manual = await reframe(ctx, { path, start: 1.1, duration: 1, focus: { x: 1, y: 0.5 } });
    assert.ok(manual.samples.every(item => item.x === 1 && item.time >= 1.1 && item.time < 2.1));
    await assert.rejects(reframe(ctx, { path, start: 4.1 }), /out_of_range/);
    await assert.rejects(reframe(ctx, { path: '../escape.mp4' }), /workspace_relative/);
    const bad = { ...result.edit.clips[0], fit: 'contain' };
    await assert.rejects(timeline(ctx, { clips: [bad] }), /requires_cover/);
    assert.ok((await readFile(join(root, path))).length > 0);
  });
