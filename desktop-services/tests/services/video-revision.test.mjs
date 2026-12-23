import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { temporaryPath } from '../../../scripts/workspace-paths.mjs';
import { runVideoMcp } from '../../src/tooling/video/mcp.mjs';
import { findVideoRuntime, run } from '../../src/tooling/video/runtime.mjs';

const original = {
  width: 320, height: 180, fps: 20, output: 'first.mp4',
  clips: [{ color: '#000000', duration: 1 }, { color: '#FFFFFF', duration: 1 }],
};

async function workspace(t, project = original, real = false) {
  const base = process.env.TRYLO_TEST_SCRATCH ?? temporaryPath('video-tests');
  await mkdir(base, { recursive: true });
  const dir = await mkdtemp(path.join(base, 'video-revision-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, '剪辑 1');
  await mkdir(root);
  const save = (name, data) => writeFile(path.join(root, name), JSON.stringify(data));
  await save('project.json', project);

  const runtime = real ? await findVideoRuntime(root) : { ffmpeg: path.join(root, 'missing'), ffprobe: path.join(root, 'missing') };
  const stdin = new PassThrough(), stdout = new PassThrough();
  const results = createInterface({ input: stdout })[Symbol.asyncIterator]();
  const service = await runVideoMcp({ projectRoot: root, ...runtime, stdin, stdout });
  t.after(() => { service.stop(); stdout.end(); });
  let id = 0;
  async function call(input, name = 'video_revision') {
    const args = name === 'video_revision' ? { path: 'project.json', ...input } : input;
    stdin.write(JSON.stringify({ method: 'tools/call', id: ++id, params: { name, arguments: args } }) + '\n');
    const reply = JSON.parse((await results.next()).value);
    assert.equal(reply.id, id);
    const [text, ...images] = reply.result.content;
    if (reply.result.isError) throw new Error(text.text);
    return { ...JSON.parse(text.text), images };
  }
  function cancel() {
    stdin.write(JSON.stringify({ method: 'notifications/cancelled', params: { requestId: id } }) + '\n');
  }
  return { root, runtime, save, call, cancel };
}

test('partial changes preserve untargeted items, report downstream shifts and undo from the saved project', async t => {
  const word = { text: '春', start: 0.2, end: 0.8 };
  const originalEdit = {
    ...original, titles: [word, { ...word, text: '第二行', shadow: true }],
    captions: [{ ...word, words: [word] }],
    graphics: [{ type: 'counter', start: 0, end: 1, value: 500, suffix: '%' }],
  };
  const { root, call } = await workspace(t, originalEdit);
  const result = await call({ changes: {
    clips: [{ index: 1, set: { duration: 1.5 } }],
    titles: [{ index: 2, set: { text: '夏' }, unset: ['shadow'] }],
    captions: [{ index: 1, set: { text: '秋' } }],
    graphics: [{ index: 1, set: { suffix: '人' } }],
    project: { set: { transition: 'fade', transitionDuration: 0.2 } },
  } });
  assert.equal(result.diff.beforeDuration, 2);
  assert.equal(result.diff.afterDuration, 2.3);
  assert.deepEqual(result.diff.changes.find(c => c.target === 'clips' && c.index === 2),
    { target: 'clips', index: 2, before: { start: 1, end: 2 }, after: { start: 1.3, end: 2.3 }, fields: {} });
  assert.deepEqual(result.edit.titles, [word, { ...word, text: '夏' }]);
  assert.deepEqual(result.edit.captions, [{ ...word, text: '秋' }]);
  assert.deepEqual(result.edit.graphics, [{ ...originalEdit.graphics[0], suffix: '人' }]);
  assert.equal(result.edit.saveProject, true);
  assert.equal(result.edit.output, undefined);
  assert.equal((await call(result.edit, 'video_plan')).frames, 46);
  assert.deepEqual((await call(result.undo)).edit.captions, originalEdit.captions);
  assert.deepEqual(await readdir(root), ['project.json']);
  assert.equal(await readFile(path.join(root, 'project.json'), 'utf8'), JSON.stringify(originalEdit));
});

test('comparePath compares against an older project and distinguishes layer additions and removals', async t => {
  const { save, call } = await workspace(t);
  const title = { text: '旧', start: 0, end: 1 };
  await save('old.json', { ...original, clips: [original.clips[0]], titles: [title] });
  const result = await call({ comparePath: 'old.json' });
  assert.deepEqual(result.diff.changes.map(({ target, index, before, after }) => ({ target, index, before, after })), [
    { target: 'clips', index: 2, before: null, after: { start: 1, end: 2 } },
    { target: 'titles', index: 1, before: { start: 0, end: 1 }, after: null },
  ]);
  assert.deepEqual((await call(result.undo)).edit.titles, [title]);
});

test('invalid changes, malformed projects, filter injections and redirects are local failures', async t => {
  const { root, save, call } = await workspace(t);
  await writeFile(path.join(root, 'invalid.json'), '{private');
  await assert.rejects(call({ path: 'invalid.json' }), { message: 'video_invalid_project_json: invalid.json' });
  for (const changes of [
    { clips: [{ index: 0, set: { speed: 2 } }] }, { project: { set: { output: 'new.mp4' } } },
    { clips: [{ index: 1, set: { path: 'other.mp4' } }] }, { clips: [{ index: 1, unset: ['path'] }] },
    { titles: [{ index: 1, set: { command: 'exec' } }] }, { project: { set: { transition: 'cut;movie=x' } } },
    { project: { set: { width: 99 } } }, { clips: [{ index: 1, set: { color: '#FFFFFF' }, unset: ['color'] }] },
  ]) await assert.rejects(call({ changes }), /invalid_input|unknown_field|change_conflict/);
  await assert.rejects(call({ changes: { clips: [{ index: 3, set: { speed: 2 } }] } }), /index_out_of_range/);

  const outside = path.dirname(root);
  await symlink(outside, path.join(root, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  await writeFile(path.join(outside, 'secret.json'), '{}');
  await assert.rejects(call({ comparePath: 'escape/secret.json' }), /outside_workspace/);
  for (const edit of [
    { clips: [{ path: 'escape/secret.json' }] }, { ...original, audioTracks: [{ path: '../secret.json' }] },
    { ...original, overlays: [{ path: 'https://test', start: 0, end: 1, width: 1 }] },
    { ...original, subtitlePath: '../outside.srt' },
  ]) {
    await save('external.json', edit);
    await assert.rejects(call({ path: 'external.json' }), /outside_workspace|workspace_relative_path_required/);
  }
  await save('unsafe.json', { ...original, clips: [{ color: '#000000;movie=x', duration: 1 }] });
  await assert.rejects(call({ path: 'unsafe.json' }), /invalid_input/);
  assert.deepEqual((await call({})).diff.changes, []);
});

test('SRT cues can be updated and exported without modifying the source subtitle file', async t => {
  const { root, call } = await workspace(t, { ...original, subtitlePath: '台词.srt' });
  const subtitle = path.join(root, '台词.srt');
  const text = '1\n00:00:00,100 --> 00:00:01,000\n你好\n';
  await writeFile(subtitle, text);
  const result = await call({ changes: { captions: [{ index: 1, set: { text: '你好，世界' } }] } });
  assert.deepEqual(result.edit.captions, [{ start: 0.1, end: 1, text: '你好，世界' }]);
  assert.equal(result.edit.subtitlePath, undefined);
  assert.equal(await readFile(subtitle, 'utf8'), text);
  assert.deepEqual(result.diff.changes[0].fields.text, { before: '你好', after: '你好，世界' });
});

test('preview cancellation and a redirected scratch folder cannot publish or lock a later call', async t => {
  const { root, call, cancel } = await workspace(t);
  const input = { preview: { start: 0, end: 1 } };
  const pending = call(input);
  cancel();
  await assert.rejects(pending, /video_cancelled/);

  const outside = path.join(path.dirname(root), 'other');
  await mkdir(outside);
  await symlink(outside, path.join(root, '.trylo'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(call(input), /unsafe_output_directory/);
  assert.deepEqual(await readdir(outside), []);
  assert.deepEqual((await call({})).diff.changes, []);
});

test('preview validates half-open frame intervals and cleans up failed encodes without publishing', async t => {
  const { root, call } = await workspace(t);
  for (const preview of [{ start: 0.2, end: 0.2 }, { start: 1, end: 3 }, { start: 0.01, end: 0.05 },
    { start: 0.95, end: 1, count: 2 }]) {
    await assert.rejects(call({ preview }), /preview_out_of_range|preview_insufficient_frames/);
  }
  assert.deepEqual(await readdir(root), ['project.json']);
  await assert.rejects(call({ preview: { start: 0.5, end: 1.5 } }), /ENOENT/);
  assert.deepEqual(await readdir(path.join(root, '.trylo')), ['tmp']);
  assert.deepEqual(await readdir(path.join(root, '.trylo', 'tmp')), []);
});

test('MCP JPEG samples straddle an edited cut on the final clock and can be re-exported',
  { skip: process.env.TRYLO_TEST_VIDEO !== '1' && 'Set TRYLO_TEST_VIDEO=1 for FFmpeg and FFprobe' }, async t => {
    const { root, call, runtime } = await workspace(t, original, true);
    const result = await call({
      changes: { clips: [{ index: 1, set: { duration: 1.5 } }] },
      preview: { start: 1, end: 2, count: 2 },
    });
    assert.deepEqual(result.preview.times, [1.25, 1.75]);
    const colors = [];
    for (const image of result.images) {
      assert.equal(image.mimeType, 'image/jpeg');
      const pixels = await run(runtime.ffmpeg, ['-v', 'error', '-f', 'mjpeg', '-i', 'pipe:0',
        '-vf', 'scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], { stdin: Buffer.from(image.data, 'base64') });
      colors.push(pixels[0]);
    }
    assert.equal(colors.length, 2);
    assert.ok(colors[0] < 10 && colors[1] > 245);
    assert.deepEqual(await readdir(path.join(root, '.trylo')), ['tmp']);
    assert.deepEqual(await readdir(path.join(root, '.trylo', 'tmp')), []);
    const output = await call(result.edit, 'video_edit');
    assert.equal(output.frames, 50);
    assert.deepEqual((await call({ path: output.project })).edit, result.edit);
  });
