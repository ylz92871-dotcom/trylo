import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { temporaryPath } from '../../../scripts/workspace-paths.mjs';
import { editSchema, validate, VIDEO_TOOLS } from '../../src/tooling/video/contract.mjs';
import { revision } from '../../src/tooling/video/revision.mjs';
import { findVideoRuntime, run } from '../../src/tooling/video/runtime.mjs';
import { edit } from '../../src/tooling/video/edit.mjs';

const cue = (start, end, text) => ({ start, end, text });
const original = {
  width: 320, height: 180, fps: 20,
  clips: [{ color: '#111111', duration: 2 }, { color: '#EEEEEE', duration: 2 }],
  captions: [{ ...cue(1, 3, '甲乙丙丁'), words: [
    cue(1, 1.5, '甲'), cue(1.5, 2, '乙'), cue(2, 2.5, '丙'), cue(2.5, 3, '丁'),
  ] }],
  titles: [cue(1.5, 2.5, '剪点')],
};

async function fixture(t, project = original, real = false) {
  const base = process.env.TRYLO_TEST_SCRATCH ?? temporaryPath('video-tests');
  await mkdir(base, { recursive: true });
  const root = await mkdtemp(path.join(base, 'recut-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, 'project.json'), JSON.stringify(project));
  const ctx = { root, ...(real ? await findVideoRuntime(root) : {}) };
  const schema = VIDEO_TOOLS.find(item => item.name === 'video_revision').inputSchema;
  async function recut(sequence, options = {}) {
    const input = { path: 'project.json', ...(sequence ? { sequence } : {}), ...options };
    validate(schema, input);
    const [summary, ...images] = await revision(ctx, input);
    const result = JSON.parse(summary.text);
    validate(editSchema, result.edit);
    return { ...result, images };
  }
  const select = (ranges, options) => recut(undefined, { ranges, ...options });
  return { recut, select, ctx, root };
}

test('player ranges round both boundaries, cross cuts and repeat linked content in the requested order', async t => {
  const { select } = await fixture(t);
  const across = { start: 0.979, duration: 1.535 };
  const result = await select([{ start: 2.481, duration: 0.52 }, across, across], {
    changes: { clips: [{ index: 3, set: { grade: 'warm' } }] },
  });
  assert.equal(result.plan.frames, 70);
  assert.equal(result.edit.clips[2].grade, 'warm');
  assert.deepEqual(result.sequence.mapping.map(m => [m.index, m.from, m.to]), [
    [2, 0.5, 1], [1, 1, 2], [2, 0, 0.5], [1, 1, 2], [2, 0, 0.5],
  ]);
  assert.deepEqual(result.edit.captions.map(c => c.text), ['丁', '甲乙丙', '甲乙丙']);
  assert.deepEqual(result.edit.titles, [cue(1, 2, '剪点'), cue(2.5, 3.5, '剪点')]);
});

test('ranges crossing or inside a transition use the incoming picture once at its original offset', async t => {
  const { select } = await fixture(t, { ...original, transition: 'fade', transitionDuration: 0.5 });
  const { edit, plan, sequence } = await select([{ start: 1.25, duration: 1 }, { start: 1.65, duration: 0.2 }]);
  assert.equal(plan.frames, 24);
  assert.deepEqual(sequence.mapping.map(m => [m.index, m.from, m.to]), [[1, 1.25, 1.5], [2, 0, 0.75], [2, 0.15, 0.35]]);
  assert.deepEqual(edit.captions.map(c => c.text), ['甲乙', '乙']);
  assert.ok(plan.clips.every(clip => clip.transition === 'cut'));
  assert.match(sequence.notes.join(' '), /Incoming.*picture and linked content.*overlap/);
});

test('player ranges reject ambiguous or empty edits, bad bounds and new paths, then permit the final frame', async t => {
  const { recut, select } = await fixture(t);
  const last = { start: 3.95, duration: 0.05 };
  await assert.rejects(recut([{ index: 1 }], { ranges: [last] }), /video_sequence_ranges_conflict/);
  for (const invalid of [[], [{}], [{ ...last, duration: 0 }], [{ ...last, start: -1 }], [{ ...last, path: 'insert.mp4' }]]) {
    await assert.rejects(select(invalid), /video_(invalid_input|missing_input|unknown_field)/);
  }
  await assert.rejects(select([{ start: 0.5, duration: 0.01 }]), /video_empty_range/);
  await assert.rejects(select([last, { start: 3.99, duration: 0.3 }]), /video_range_out_of_bounds/);
  assert.equal((await select([last])).plan.frames, 1);
});

test('sequence reorders, trims and repeats source ranges with linked titles and timed words', async t => {
  const { recut, root } = await fixture(t);
  const result = await recut([{ index: 2, to: 0.5 }, { index: 1, from: 1 }, { index: 2, to: 0.5 }]);
  assert.equal(result.plan.frames, 40);
  assert.deepEqual(result.edit.clips.map(c => c.color), ['#EEEEEE', '#111111', '#EEEEEE']);
  assert.deepEqual(result.edit.captions.map(c => c.text), ['丙', '甲乙丙']);
  assert.deepEqual(result.edit.captions[1].words, [cue(0.5, 1, '甲'), cue(1, 1.5, '乙'), cue(1.5, 2, '丙')]);
  assert.deepEqual(result.edit.titles, [cue(0, 0.5, '剪点'), cue(1, 2, '剪点')]);
  assert.deepEqual(await readdir(root), ['project.json']);
  assert.deepEqual(JSON.parse(await readFile(path.join(root, 'project.json'), 'utf8')), original);
});

test('adjacent split points do not duplicate a linked caption, title or animation', async t => {
  const graphics = [{ type: 'counter', value: 0, start: 0, end: 4, keyframes: [{ at: 1, value: 79, ease: 'linear' }] }];
  const { recut } = await fixture(t, { ...original, graphics });
  const result = await recut([{ index: 1, to: 1.3 }, { index: 1, from: 1.3 }, { index: 2 }]);
  assert.deepEqual(result.edit.captions, original.captions);
  assert.deepEqual(result.edit.titles, original.titles);
  assert.deepEqual(result.edit.graphics, graphics);
  const trimmed = await recut([{ index: 2, from: 0.1, to: 0.9 }]);
  assert.deepEqual(trimmed.edit.graphics[0].keyframes.map(key => Math.round(key.value)), [42, 57]);
  assert.deepEqual(trimmed.edit.captions[0].words.map(w => w.text), ['丙', '丁']);
  assert.match(trimmed.sequence.notes.join(' '), /midpoint/);
});

test('incoming clips own former transition overlaps. Changes address the new positions', async t => {
  const { recut } = await fixture(t, { ...original, transition: 'fade', transitionDuration: 0.5 });
  const { edit, plan, sequence } = await recut([{ index: 2 }, { index: 1 }], {
    changes: { clips: [{ index: 1, set: { grade: 'mono' } }] },
  });
  assert.deepEqual(plan.clips.map(c => c.start), [0, 2]);
  assert.deepEqual(edit.clips[0], { ...original.clips[1], grade: 'mono' });
  assert.deepEqual(edit.titles, [cue(0, 1, '剪点')]);
  assert.deepEqual(edit.captions.map(c => c.text), ['乙丙丁', '甲']);
  assert.match(sequence.notes.join(' '), /hard cuts/);
});

test('invalid references, unsafe paths and conflicting timing changes fail before export', async t => {
  const { recut } = await fixture(t);
  for (const item of [{}, { index: 1, path: 'x.mp4' }, { index: 3 }, { index: 0 },
    { index: 2, to: 2.4 }, { index: 1, from: 0.4, to: 0.405 }, { path: '../file.mp4' },
    { path: 'https://host/file.mp4' }, { path: 'x.mp4', filter: 'movie=secret' }]) {
    await assert.rejects(recut([item]), /video_(sequence|invalid_input|unknown_field|index_out_of_range|workspace_relative)/);
  }
  await assert.rejects(recut([{ index: 1 }], { changes: { clips: [{ index: 1, set: { speed: 2 } }] } }),
    /sequence_timing_conflict/);
  assert.equal((await recut([{ index: 2 }])).plan.frames, 40);
});

test('real source trims account for speed, crop motion, linked media offsets and stationary music',
  { skip: process.env.TRYLO_TEST_VIDEO !== '1' && 'Set TRYLO_TEST_VIDEO=1 for FFmpeg' }, async t => {
    const path = 'source.mp4';
    const project = {
      ...original,
      clips: [{ path, start: 0.25, speed: 2, duration: 4, fit: 'cover', cropPath: [
        { at: 0, x: 0, y: 0.5 }, { at: 0.5, x: 1, y: 0.5, cut: true }, { at: 1, x: 0, y: 0.5 },
      ] }, original.clips[1]],
      overlays: [{ path, width: 0.3, start: 0.25, end: 1.5, sourceStart: 0.25 }],
      audioTracks: [{ path, role: 'voice', start: 0.125, duration: 1.875, sourceStart: 0.25 },
        { path, role: 'music', start: 0.25, duration: 3.5, volume: 0.15 }],
    };
    const { recut, select, ctx } = await fixture(t, project, true);
    await run(ctx.ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=duration=5:size=360x180:rate=20',
      '-f', 'lavfi', '-i', 'sine=frequency=300:duration=5', '-c:v', 'libx264', '-threads', '2', '-c:a', 'aac', path], { cwd: ctx.root });
    const result = await recut([{ path, from: 3, to: 4 }, { index: 1, from: 0.5, to: 1.5 }], {
      preview: { start: 1, end: 2, count: 1 },
    });
    assert.equal(result.images[0].mimeType, 'image/jpeg');
    assert.deepEqual(result.plan.clips.map(c => [c.sourceStart, c.sourceEnd]), [[3, 4], [1.25, 3.25]]);
    assert.equal(result.edit.clips[1].cropPath[0].x, 0);
    assert.equal(result.edit.clips[1].cropPath[1].cut, true);
    assert.ok(Math.abs(result.edit.clips[1].cropPath[1].at - 0.5) < 1e-9);
    assert.deepEqual(result.edit.overlays.map(c => [c.start, c.end, c.sourceStart]), [[1, 2, 0.5]]);
    assert.deepEqual(result.edit.audioTracks.map(c => [c.start, c.duration, c.sourceStart]), [[1, 1, 0.625], [0.25, 1.75, undefined]]);
    const exported = await edit(ctx, result.edit);
    assert.equal(exported.frames, 40);
    assert.equal(exported.audio, 'aac');

    const player = await select([{ start: 1, duration: 1.5 }]);
    assert.deepEqual(player.plan.clips.map(c => [c.sourceStart, c.sourceEnd]), [[2.25, 4.25], [0, 0.5]]);
    assert.deepEqual(player.edit.audioTracks.map(c => [c.start, c.duration, c.sourceStart]), [[0, 1, 1.125], [0.25, 1.25, undefined]]);
    assert.equal((await edit(ctx, player.edit)).frames, 30);
  });

test('frame-aligned graphic boundaries survive decimal offsets at cuts without a late frame', async t => {
  const clips = [1.8, 1.8, 1.2].map(duration => ({ color: '#111122', duration }));
  const graphics = [{ type: 'text', text: '光', start: 0, end: 4.8 }];
  const { recut } = await fixture(t, { clips, fps: 30, graphics });
  const result = await recut([{ index: 3, from: 0.3, to: 0.9 }, { index: 1, from: 0.4, to: 1.6 }]);
  assert.deepEqual(result.plan.graphics.map(g => [g.startFrame, g.endFrame]), [[0, 18], [18, 54]]);
});
