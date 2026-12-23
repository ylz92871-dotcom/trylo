import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { temporaryPath } from '../../../scripts/workspace-paths.mjs';
import { validate, VIDEO_TOOLS } from '../../src/tooling/video/contract.mjs';
import { findVideoRuntime, run } from '../../src/tooling/video/runtime.mjs';
import { storyboard } from '../../src/tooling/video/storyboard.mjs';
import { markDuplicates } from '../../src/tooling/video/selects.mjs';
import { indexSamples } from '../../src/tooling/video/storyboard-analysis.mjs';
import { selectShots } from '../../src/tooling/video/storyboard-edit.mjs';
import { timeline } from '../../src/tooling/video/timeline.mjs';

const schema = name => VIDEO_TOOLS.find(tool => tool.name === name).inputSchema;
const input = { paths: ['镜头 A.mp4', 'second.mp4', 'portrait.mp4'] };

async function workspace(t) {
  const base = process.env.TRYLO_TEST_SCRATCH ?? temporaryPath('video-tests');
  await mkdir(base, { recursive: true });
  const dir = await mkdtemp(path.join(base, 'selects-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'workspace');
  await mkdir(root);
  return root;
}

test('one or multiple sources use a single entry point with mutually exclusive input fields', async () => {
  const tool = schema('video_storyboard');
  validate(tool, input);
  validate(tool, { path: input.paths[0] });
  for (const paths of [[], [''], [null], ['valid.mp4', 0], 'file']) {
    assert.throws(() => validate(tool, { paths }), /invalid_input/);
  }
  for (const args of [{}, { ...input, path: input.paths[0] }]) {
    await assert.rejects(storyboard({}, args), /video_storyboard_requires_path_or_paths/);
  }
});

test('every path is authorized before opening a decoder, including aliases, with the failing input identified', async t => {
  const root = await workspace(t);
  await writeFile(path.join(root, 'first.mp4'), 'not a video');
  await writeFile(path.join(root, '..', 'outside.mp4'), 'outside');
  await symlink(path.dirname(root), path.join(root, 'redirect'), process.platform === 'win32' ? 'junction' : 'dir');
  for (const name of ['../outside.mp4', 'redirect/outside.mp4', 'https://server/a.mp4', 'missing.mp4']) {
    await assert.rejects(storyboard({ root }, { paths: ['first.mp4', name] }), error => {
      assert.match(error.message, /video_(workspace_relative_path_required|outside_workspace)|ENOENT/);
      assert.ok(error.message.includes(name) && error.message.includes('paths[1]'));
      return true;
    });
  }
});

test('a small title over the same high-contrast subject can match across files without erasing other panels', () => {
  const picture = Buffer.alloc(16 * 12 * 3, 24);
  picture.fill(154, 12 * 12 * 3);
  const title = Buffer.from(picture);
  title.fill(164, 0, 3 * 3);
  const moved = Buffer.from(picture);
  moved.fill(154, 9 * 12 * 3, 12 * 12 * 3);
  const flat = Buffer.alloc(picture.length, 24);
  const panel = Buffer.from(flat);
  panel.fill(164, 0, 3 * 3);
  const shots = [picture, title, moved, flat, panel, title].map((pixels, i) => ({
    number: i + 1, source: i === 5 ? 1 : i + 1, contrast: i < 3 || i === 5 ? 0.2 : 0.065, pixels,
  }));
  markDuplicates(shots);
  assert.deepEqual(shots.map(s => s.duplicateOf), [undefined, 1, undefined, undefined, undefined, undefined]);
});

test('a sustained late reveal gets a preview, but a final flash and blackout do not', () => {
  const base = Buffer.alloc(576, 110);
  const reveal = Buffer.from(base);
  reveal.fill(150, 0, 120);
  const preview = tail => indexSamples(Array.from({ length: 10 }, (_, i) => ({
    time: i / 4, scene: 0, pixels: tail[i - 7] ?? base,
  })), 0, 2.5, 3, true);
  assert.ok(preview([base, reveal, reveal]).at(-1).time >= 2);
  assert.ok(preview([base, base, reveal]).at(-1).time < 2);
  // A real cut to black remains browsable but must not enter the rough cut.
  const endsBlack = preview([base, Buffer.alloc(576), Buffer.alloc(576)]);
  assert.ok(endsBlack.at(-1).flags.includes('dark'));
  const shots = endsBlack.map(shot => ({ ...shot, path: 'a.mp4', source: 1 }));
  assert.deepEqual(selectShots({ targetDuration: 2.5 }, shots).selected.map(s => s.number), [1]);
});

test('a budget favors sustained views and distributes time across sources before repeating a high-contrast source', () => {
  const shots = [];
  for (const [source, lengths, contrast] of [[1, [0.5, 3, 3], 0.03], [2, [3, 3], 0.04], [3, [3, 3, 3, 3], 0.2]]) {
    for (const length of lengths) {
      shots.push({ number: shots.length + 1, source, path: String(source), start: 0, end: length, time: length / 2,
        motion: 0.01, contrast: length < 1 ? 0.35 : contrast, flags: length < 1 ? ['brief'] : [] });
    }
  }
  const result = selectShots({ targetDuration: 12 }, shots);
  assert.equal(result.editDuration, 12);
  assert.ok(!result.selected.some(s => s.number === 1));
  for (const source of [1, 2, 3]) {
    const seconds = result.edit.clips.filter(c => c.path === String(source)).reduce((n, c) => n + c.duration, 0);
    assert.ok(Math.abs(seconds - 4) < 0.1);
  }
});

test('real cross-file pages combine previews, preserve shot identity, deduplicate and cut on beats',
  { skip: process.env.TRYLO_TEST_VIDEO !== '1' && 'Set TRYLO_TEST_VIDEO=1 for FFmpeg and FFprobe' }, async t => {
    const root = await workspace(t);
    const ctx = { root, ...await findVideoRuntime(root) };
    const create = (...args) => run(ctx.ffmpeg, ['-nostdin', '-v', 'error', ...args], { cwd: root });
    await create('-f', 'lavfi', '-i', 'color=red:s=320x180:r=30:d=1.5',
      '-f', 'lavfi', '-i', 'color=blue:s=320x180:r=30:d=1.5',
      '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0[v]', '-map', '[v]', '-c:v', 'libx264', input.paths[0]);
    await create('-f', 'lavfi', '-i', 'color=red:s=640x360:r=24:d=1.5', '-c:v', 'libx264', input.paths[1]);
    await create('-f', 'lavfi', '-i', 'color=yellow:s=180x320:r=30:d=1.5', '-c:v', 'libx264', input.paths[2]);
    const files = await readdir(root);

    const [text, sheet, ...extra] = await storyboard(ctx, { ...input, pageSize: 2, page: 2, targetDuration: 3 });
    const result = JSON.parse(text.text);
    assert.equal(result.totalShots, 4);
    assert.equal(result.nextPage, null);
    assert.deepEqual(result.sources.map(s => [s.source, s.firstShot, s.totalShots]), [[1, 1, 2], [2, 3, 1], [3, 4, 1]]);
    assert.deepEqual(result.shots.map(s => [s.number, s.source, s.path, s.start, s.end]), [
      [3, 2, input.paths[1], 0, 1.5], [4, 3, input.paths[2], 0, 1.5],
    ]);
    assert.equal(result.shots[0].duplicateOf, 1, 'different resolution, same view on previous page');
    assert.equal(result.shots[1].duplicateOf, undefined);
    assert.ok(!text.text.includes('pixels') && !text.text.includes('workspace'));
    assert.deepEqual(result.selected.map(s => s.number), [2, 3, 4], 'let B keep red and take blue from A');
    assert.deepEqual(result.edit.clips.map(c => c.path), input.paths);
    assert.equal(result.editDuration, 3);
    assert.equal(sheet.mimeType, 'image/jpeg');
    assert.equal(extra.length, 0, 'combine across files on one sheet');
    const rgb = await run(ctx.ffmpeg, ['-v', 'error', '-f', 'image2pipe', '-i', 'pipe:0', '-vf', 'scale=100:60',
      '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'], { stdin: Buffer.from(sheet.data, 'base64') });
    const green = x => rgb[(25 * 100 + x) * 3 + 1];
    assert.ok(green(25) < 35 && green(75) > 210, 'left frame red, right frame yellow');
    assert.ok(rgb.subarray(55 * 100 * 3).some(value => value > 115), 'labels visible under both images');

    const explicit = { ...input, pageSize: 2, images: false, select: [4, 3, 1], targetDuration: 3, beatSync: { times: [0.9, 2.1] } };
    const [ordered] = await storyboard(ctx, explicit);
    const { edit, selected, alignedCuts, nextPage } = JSON.parse(ordered.text);
    assert.equal(nextPage, 2);
    assert.equal(alignedCuts, 2);
    assert.deepEqual(selected.map(s => [s.number, s.outputStart]), [[4, 0], [3, 0.9], [1, 2.1]]);
    assert.deepEqual(edit.clips.map(c => c.path), input.paths.toReversed());
    assert.equal(edit.width / edit.height, 9 / 16);
    validate(schema('video_edit'), edit);
    const plan = await timeline(ctx, edit);
    assert.deepEqual(plan.clips.map(c => c.count), [27, 36, 27]);
    assert.equal(plan.frames, 90);

    const [range] = await storyboard(ctx, { ...input, images: false, start: 0.25, duration: 1, pageSize: 1 });
    const clipped = JSON.parse(range.text);
    assert.deepEqual(clipped.sources.map(s => [s.start, s.end]), [[0.25, 1.25], [0.25, 1.25], [0.25, 1.25]]);
    assert.deepEqual(clipped.selected.map(s => s.source), [1, 3]);
    assert.deepEqual(await readdir(root), files);
    await assert.rejects(storyboard(ctx, { ...input, start: 1.6 }), /paths\[1\].*second.mp4.*out_of_range/);
    await assert.rejects(storyboard({ ...ctx, signal: AbortSignal.abort() }, input), { name: 'AbortError' });
  });
