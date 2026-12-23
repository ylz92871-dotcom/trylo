import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { temporaryPath } from '../../../scripts/workspace-paths.mjs';
import { runVideoMcp } from '../../src/tooling/video/mcp.mjs';
import { roughCut } from '../../src/tooling/video/inspect.mjs';
import { findVideoRuntime, mediaFile, run } from '../../src/tooling/video/runtime.mjs';
import { timeline } from '../../src/tooling/video/timeline.mjs';

async function workspace(t) {
  const base = process.env.TRYLO_TEST_SCRATCH ?? temporaryPath('video-tests');
  await mkdir(base, { recursive: true });
  const dir = await mkdtemp(path.join(base, 'video-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, '工作 区');
  await mkdir(root);
  return root;
}

async function connect(t, projectRoot, runtime) {
  const stdin = new PassThrough(), stdout = new PassThrough();
  const replies = createInterface({ input: stdout })[Symbol.asyncIterator]();
  const service = await runVideoMcp({ projectRoot, ...runtime, stdin, stdout });
  t.after(() => { service.stop(); stdout.end(); });
  let id = 0;
  function send(message) { stdin.write(JSON.stringify(message) + '\n'); }
  return {
    async call(name, args) {
      send({ id: ++id, method: 'tools/call', params: { name, arguments: args } });
      const response = JSON.parse((await replies.next()).value);
      assert.equal(response.id, id);
      return response.result;
    },
    cancel() { send({ method: 'notifications/cancelled', params: { requestId: id } }); },
  };
}

test('rough cuts retain sound handles without fabricating clips for a silent recording', () => {
  const quiet = [{ start: 0, end: 1 }, { start: 2, end: 3 }, { start: 4, end: 5 }];
  assert.deepEqual(roughCut('a.mp4', 5, quiet, 0.25), [
    { path: 'a.mp4', start: 0.75, duration: 1.5 }, { path: 'a.mp4', start: 2.75, duration: 1.5 },
  ]);
  assert.deepEqual(roughCut('a.mp4', 5, [{ start: 0, end: 5 }], 0.2), []);
  assert.deepEqual(roughCut('a.mp4', 5, [{ start: 2, end: 2.2 }], 0.2), [{ path: 'a.mp4', start: 0, duration: 5 }]);
});

test('timeline counts overlap once per join and rejects impossible edits', async () => {
  const clip = { color: '#123456', duration: 2 };
  const input = { clips: [clip, clip, clip], transition: 'fade', transitionDuration: 0.5 };
  const plan = await timeline({}, input);
  assert.deepEqual(plan.clips.map(c => c.offset), [0, 45, 90]);
  assert.equal(plan.frames, 150);
  await assert.rejects(timeline({}, { ...input, transitionDuration: 1.1 }), /transition_too_long/);
  await assert.rejects(timeline({}, { ...input, titles: [{ text: 'a', start: 1, end: 6 }] }), /title_out_of_range/);
});

test('MCP rejects command, filter, path and invalid timing inputs before execution and stays responsive', async t => {
  const root = await workspace(t);
  const api = await connect(t, root, { ffmpeg: path.join(root, 'absent'), ffprobe: path.join(root, 'absent') });
  const clips = [{ color: '#112233', duration: 1 }];
  for (const input of [
    { clips, output: '../other.mp4' }, { clips, output: 'drive:stream.mp4' },
    { clips, transition: 'fade;movie=secret' }, { clips: [{ color: 'red;movie=other', duration: 1 }] },
    { clips, width: 133 }, { clips, fps: -1 }, { clips, command: 'external' },
    { clips, titles: [{ text: 'x', start: 0, end: 1, size: '8:fontfile=other' }] },
    { clips: [{ path: '../outside.mp4' }] }, { clips: [{ path: 'https://host/path' }] },
  ]) {
    const response = await api.call('video_edit', input);
    assert.equal(response.isError, true);
    assert.match(response.content[0].text, /video_(invalid_input|unknown_field|workspace_relative_path_required)/);
  }
  assert.deepEqual(await readdir(root), []);
  assert.equal((await api.call('unknown', {})).content[0].text, 'video_unknown_tool');
});

test('workspace aliases cannot redirect inputs, new output directories or binary lookup', async t => {
  const root = await workspace(t);
  const outside = path.dirname(root);
  await writeFile(path.join(outside, 'secret.mp4'), 'test');
  await symlink(outside, path.join(root, '.trylo'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(mediaFile(root, '.trylo/secret.mp4'), /outside_workspace/);
  assert.equal(await findVideoRuntime(root, root), undefined);
  const api = await connect(t, root, { ffmpeg: process.execPath, ffprobe: process.execPath });
  const result = await api.call('video_edit', { clips: [{ color: '#123456', duration: 1 }] });
  assert.match(result.content[0].text, /unsafe_output_directory/);
  assert.deepEqual((await readdir(outside)).sort(), ['secret.mp4', '工作 区'].sort());
});

test('cancelling an active subprocess waits for exit and prevents a successful result', async () => {
  const controller = new AbortController();
  const pending = run(process.execPath, ['-e', "console.error('started'); setInterval(() => {}, 1000)"], {
    signal: controller.signal, onLine(line) { if (line === 'started') controller.abort(); },
  });
  await assert.rejects(pending, { name: 'AbortError' });
});

test('local media pipeline detects, extracts, renders and decodes real frames without replacing files',
  { skip: process.env.TRYLO_TEST_VIDEO !== '1' && 'Set TRYLO_TEST_VIDEO=1 for local FFmpeg and FFprobe' }, async t => {
    const root = await workspace(t);
    const runtime = await findVideoRuntime(root);
    assert.ok(runtime, 'FFmpeg and FFprobe required for the requested real test');
    const api = await connect(t, root, runtime);
    const file = path.join(root, '原片.mp4');
    await run(runtime.ffmpeg, [
      '-v', 'error', '-f', 'lavfi', '-i', 'color=black:s=320x180:d=1:r=30',
      '-f', 'lavfi', '-i', 'color=white:s=320x180:d=2:r=30',
      '-f', 'lavfi', '-i', 'aevalsrc=0.2*sin(2*PI*440*t)*not(between(t\\,1\\,2)):s=48000:d=3',
      '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0[v]', '-map', '[v]', '-map', '2:a', '-c:v', 'libx264', '-c:a', 'aac', file,
    ]);
    const original = await readFile(file);
    async function call(name, args) {
      const result = await api.call(name, args);
      assert.equal(result.isError, false, result.content[0].text);
      return JSON.parse(result.content[0].text);
    }
    const info = await call('video_inspect', { path: '原片.mp4', analyze: true });
    assert.deepEqual(info.scenes, [1]);
    assert.equal(info.suggestedClips.length, 2);
    assert.ok(Math.abs(info.silence[0].start - 1) < 0.01 && Math.abs(info.silence[0].end - 2) < 0.01);
    const clips = info.suggestedClips;
    const edit = { clips, width: 320, height: 180, transition: 'fade', transitionDuration: 0.2, output: '短片.mp4',
      titles: [{ text: "中文 100% %{metadata:x} ' : ;", effect: 'rise', start: 0.1, end: 1.5 }] };
    const result = await call('video_edit', edit);
    assert.equal(result.frames, 62);
    assert.equal(result.audio, 'aac');
    const output = path.join(root, result.path);
    const before = await readFile(output);
    assert.match((await api.call('video_edit', edit)).content[0].text, /output_exists/);
    assert.deepEqual(await readFile(output), before);
    assert.deepEqual(await readFile(file), original);
    await run(runtime.ffmpeg, ['-v', 'error', '-xerror', '-i', output, '-f', 'null', '-']);

    const stills = await api.call('video_frames', { path: result.path, times: [1.8, 0, 1.8] });
    const [, last, first, repeat] = stills.content;
    assert.equal(last.mimeType, 'image/jpeg');
    assert.equal(last.data, repeat.data);
    assert.notEqual(first.data, last.data);
    await writeFile(path.join(root, 'still.jpg'), Buffer.from(last.data, 'base64'));
    const mixed = await call('video_edit', { width: 180, height: 320, clips: [
      { color: '#001122', duration: 1 }, { path: 'still.jpg', duration: 1, motion: 'push_in' }, { path: '原片.mp4', duration: 1 },
    ] });
    assert.equal(mixed.frames, 90);
    assert.equal(mixed.audio, 'aac');
    const pending = api.call('video_edit', { clips: [{ color: '#102030', duration: 15 }], output: 'cancel.mp4' });
    api.cancel();
    assert.equal((await pending).content[0].text, 'video_cancelled');
    assert.deepEqual((await readdir(path.dirname(output))).sort(), ['短片.mp4', path.basename(mixed.path)].sort());
    assert.deepEqual(await readdir(path.join(root, '.trylo', 'tmp')), []);
    assert.equal((await call('video_inspect', { path: '原片.mp4' })).frames, 90);
  });
