import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { createInterface } from 'node:readline';
import { runVideoMcp } from '../../src/tooling/video/mcp.mjs';
import { revision } from '../../src/tooling/video/revision.mjs';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { temporaryPath } from '../../../scripts/workspace-paths.mjs';
import { findVideoRuntime, run } from '../../src/tooling/video/runtime.mjs';
import { editSchema, validate } from '../../src/tooling/video/contract.mjs';
import { edit } from '../../src/tooling/video/edit.mjs';
import { interchange } from '../../src/tooling/video/interchange.mjs';

async function planClient(t, ctx) {
  const stdin = new PassThrough(), stdout = new PassThrough();
  const replies = createInterface({ input: stdout })[Symbol.asyncIterator]();
  const server = await runVideoMcp({ projectRoot: ctx.root, ...ctx, stdin, stdout });
  t.after(() => { server.stop(); stdout.end(); });
  let id = 0;
  return async input => {
    stdin.write(JSON.stringify({ id: ++id, method: 'tools/call', params: { name: 'video_plan', arguments: input } }) + '\n');
    const reply = JSON.parse((await replies.next()).value);
    assert.equal(reply.id, id);
    if (reply.result.isError) throw new Error(reply.result.content[0].text);
    return JSON.parse(reply.result.content[0].text);
  };
}

const source = {
  width: 1280, height: 720, frameRate: '30/1', duration: 6, frames: 180, still: false,
  file: 'D:/private/runtime/location.mp4',
};
const clip = {
  path: '原始素材/纸鹤 #1%.mp4', start: 1.2, duration: 1.5, speed: 1, transition: 'cut', overlap: 0,
  count: 45, offset: 0, source,
};
const plan = {
  fps: 30, width: 1280, height: 720, frames: 45, clips: [clip],
  audio: false, tracks: [], captions: [], overlays: [], graphics: [], titles: [],
};
const folder = '飞行母版.edit';
const clock = value => ({ OTIO_SCHEMA: 'RationalTime.1', value, rate: 30 });
const range = (start, duration) => ({ OTIO_SCHEMA: 'TimeRange.1', start_time: clock(start), duration: clock(duration) });

test('OTIO V1 cuts preserve order, repeated source frames, portable relative URLs and Chinese names', () => {
  const clips = [clip, { ...clip, offset: 45, count: 18, start: 0, duration: 0.6 }, { ...clip, offset: 63 }];
  const { timeline, warnings } = interchange({ ...plan, clips, frames: 108 }, folder);
  assert.equal(timeline.OTIO_SCHEMA, 'Timeline.1');
  assert.equal(timeline.name, '飞行母版');
  assert.deepEqual(timeline.global_start_time, clock(0));
  assert.equal(timeline.tracks.OTIO_SCHEMA, 'Stack.1');
  assert.equal(timeline.tracks.children.length, 1);
  const [v1] = timeline.tracks.children;
  assert.equal(v1.OTIO_SCHEMA, 'Track.1');
  assert.equal(v1.kind, 'Video');
  assert.equal(v1.name, 'V1');
  assert.deepEqual(v1.children.map(c => c.source_range), [range(36, 45), range(0, 18), range(36, 45)]);
  for (const item of v1.children) {
    assert.equal(item.OTIO_SCHEMA, 'Clip.2');
    assert.equal(item.name, '纸鹤 #1%.mp4');
    const ref = item.media_references[item.active_media_reference_key];
    assert.equal(ref.OTIO_SCHEMA, 'ExternalReference.1');
    assert.deepEqual(ref.available_range, range(0, 180));
    assert.equal(decodeURIComponent(ref.target_url), '../../../../原始素材/纸鹤 #1%.mp4');
    assert.doesNotMatch(ref.target_url, /[:#?\\ ]/);
  }
  assert.ok(Array.isArray(warnings));
  assert.doesNotMatch(JSON.stringify(timeline), /private|D:|runtime/);
});

test('Windows paths reuse a sibling project and microsecond timestamps land on the correct frame', () => {
  const path = String.raw`.trylo\out\media\源文件.edit\第一版.mp4`;
  const entry = { ...clip, path, start: 0.033333, duration: 1.466667, count: 44 };
  const { timeline } = interchange({ ...plan, clips: [entry], frames: 44 }, folder);
  const [item] = timeline.tracks.children[0].children;
  assert.deepEqual(item.source_range, range(1, 44));
  assert.equal(decodeURIComponent(item.media_references.DEFAULT_MEDIA.target_url), '../源文件.edit/第一版.mp4');
});

test('MP4 rounding of the last sample does not move a cut or relax the source trim', () => {
  const slide = { ...clip, start: 1.333333, duration: 1.033334, count: 31,
    source: { ...source, duration: 4.833008, frames: 145 } };
  const draft = { ...plan, clips: [slide], frames: 31 };
  const [item] = interchange(draft, folder).timeline.tracks.children[0].children;
  assert.deepEqual(item.media_references.DEFAULT_MEDIA.available_range, range(0, 145));
  assert.deepEqual(item.source_range, range(40, 31));
  assert.throws(() => interchange({ ...draft, clips: [{ ...slide, start: 1.333008 }] }, folder), /frame_boundary/);
});

test('unsupported timings and non-video sources fail explicitly instead of slipping a cut', () => {
  const change = values => interchange({ ...plan, clips: [{ ...clip, ...values }] }, folder);
  assert.throws(() => change({ speed: 1.25 }), /video_otio_speed_unsupported/);
  assert.throws(() => change({ overlap: 4, transition: 'fade' }), /video_otio_transition_unsupported/);
  assert.throws(() => change({ start: 0.015 }), /video_otio_frame_boundary_required/);
  assert.throws(() => change({ duration: 1.51 }), /video_otio_frame_boundary_required/);
  assert.throws(() => change({ start: 5 }), /video_otio_source_range_mismatch/);
  assert.throws(() => change({ source: { ...source, frames: 181 } }), /video_otio_source_range_mismatch/);
  assert.throws(() => change({ source: { ...source, frameRate: '0/0' } }), /video_otio_frame_rate_required/);
  assert.throws(() => change({ source: { ...source, frameRate: '60/1', frames: 360 }, duration: 89 / 60 }),
    /video_otio_project_frame_mismatch/);
  assert.throws(() => change({ offset: 1 }), /video_otio_timeline_discontinuity/);
  assert.throws(() => change({ source: { ...source, still: true } }), /video_otio_video_source_required/);
  assert.throws(() => change({ color: '#112233', source: undefined }), /video_otio_video_source_required/);
  assert.throws(() => interchange({ ...plan, frames: 46 }, folder), /video_otio_timeline_duration_mismatch/);
});

test('a picture-only handoff warns about omissions without copying private source fields', () => {
  const secret = 'private text hidden from export';
  const input = { ...plan, clips: [{ ...clip, grade: 'warm' }], titles: [{ text: secret }], tracks: [{ file: secret }] };
  const { timeline, warnings } = interchange(input, folder);
  assert.match(warnings.join(' '), /字幕/);
  assert.match(warnings.join(' '), /调色/);
  assert.match(warnings.join(' '), /音频/);
  assert.deepEqual(timeline.metadata.Trylo.warnings, warnings);
  assert.ok(!JSON.stringify(timeline).includes(secret));
  for (const path of ['C:\\用户\\clip.mp4', '../offsite.mp4', '//other/media.mp4', 'https://host/media.mp4']) {
    assert.throws(() => interchange({ ...plan, clips: [{ ...clip, path }] }, folder), /relative_media_required/);
  }
  assert.throws(() => interchange(plan, '../other.edit'), /project_folder_required/);
});

test('OTIO requires project publication and refuses unsupported timelines before writing', async () => {
  const input = { clips: [{ color: '#123456', duration: 1 }], exportOtio: true };
  await assert.rejects(edit({}, input), /video_otio_save_project_required/);
  await assert.rejects(edit({}, { ...input, saveProject: false }), /video_otio_save_project_required/);
  await assert.rejects(edit({}, { ...input, saveProject: true }), /video_otio_video_source_required/);
  assert.throws(() => validate(editSchema, { ...input, saveProject: true, exportOtio: 'yes' }), /invalid_input/);
});

test('a 60 fps source publishes with correct 30 fps edit duration, escaped URLs and project sidecars',
  { skip: process.env.TRYLO_TEST_VIDEO !== '1' && 'Set TRYLO_TEST_VIDEO=1 for FFmpeg and FFprobe' }, async t => {
    const base = process.env.TRYLO_TEST_SCRATCH ?? temporaryPath('video-tests');
    await mkdir(base, { recursive: true });
    const root = await mkdtemp(path.join(base, 'interchange-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const runtime = await findVideoRuntime(root);
    const file = path.resolve(root, clip.path);
    await mkdir(path.dirname(file));
    await run(runtime.ffmpeg, ['-v', 'error', '-nostdin', '-f', 'lavfi', '-i',
      'testsrc2=duration=3:size=320x180:rate=60', '-c:v', 'libx264', '-threads', '2', file]);
    const input = {
      width: 320, height: 180, fps: 30, output: '飞行母版.mp4', saveProject: true, exportOtio: true,
      clips: [{ path: clip.path, start: 1, duration: 2 }, { path: clip.path, start: 0, duration: 1 }],
      captions: [{ start: 0, end: 1, text: '白鹤' }],
    };
    validate(editSchema, input);
    const ctx = { root, ...runtime };
    const plan = await planClient(t, ctx);
    await assert.rejects(plan({ ...input, saveProject: false }), /video_otio_save_project_required/);
    const unaligned = { ...input, clips: [{ path: clip.path, start: 1, duration: 89 / 60 }] };
    await assert.rejects(plan(unaligned), /video_otio_project_frame_mismatch/);
    await assert.rejects(edit(ctx, unaligned), /video_otio_project_frame_mismatch/);
    const preview = await plan(input);
    assert.equal(preview.frames, 90);
    assert.match(preview.interchangeWarnings.join(' '), /字幕/);
    assert.deepEqual(await readdir(root), ['原始素材']);
    const result = await edit(ctx, input);
    assert.equal(result.frames, 90);
    assert.deepEqual(result.interchangeWarnings, preview.interchangeWarnings);
    assert.equal(result.otio, '.trylo/out/media/飞行母版.edit/timeline.otio');
    const output = path.join(root, result.otio);
    assert.deepEqual((await readdir(path.dirname(output))).sort(), ['captions.srt', 'project.json', 'timeline.otio', '飞行母版.mp4'].sort());
    const doc = JSON.parse(await readFile(output, 'utf8'));
    assert.equal(doc.global_start_time.rate, 30);
    assert.deepEqual(doc.metadata.Trylo.warnings, result.interchangeWarnings);
    assert.match(result.interchangeWarnings.join(' '), /字幕/);
    const cuts = doc.tracks.children[0].children;
    assert.deepEqual(cuts.map(c => [c.source_range.start_time.value, c.source_range.duration.value]), [[60, 120], [0, 60]]);
    for (const cut of cuts) {
      assert.equal(cut.source_range.start_time.rate, 60);
      assert.equal(cut.source_range.duration.rate, 60);
      const ref = cut.media_references[cut.active_media_reference_key];
      assert.equal(ref.available_range.duration.value, 180);
      assert.equal(ref.available_range.duration.rate, 60);
      const resolved = fileURLToPath(new URL(ref.target_url, pathToFileURL(output)));
      assert.equal(await realpath(resolved), await realpath(file));
    }
    assert.ok(!JSON.stringify(doc).includes(root));
    await assert.rejects(edit(ctx, input), /video_output_exists/);
    const ordinary = await edit(ctx, { ...input, output: '普通.mp4', exportOtio: false });
    assert.equal(ordinary.otio, undefined);
    const [proposal] = await revision(ctx, { path: result.project,
      changes: { clips: [{ index: 1, set: { speed: 2 } }] } });
    const revised = JSON.parse(proposal.text).edit;
    assert.equal(revised.output, undefined);
    assert.equal(revised.exportOtio, undefined);
    const nextPlan = await plan(revised);
    assert.equal(nextPlan.frames, 60);
    assert.equal(nextPlan.interchangeWarnings, undefined);
    const nextEdit = await edit(ctx, revised);
    assert.equal(nextEdit.frames, 60);
    assert.equal(nextEdit.otio, undefined);
    assert.equal(ordinary.interchangeWarnings, undefined);
    assert.ok(!(await readdir(path.dirname(path.join(root, ordinary.project)))).includes('timeline.otio'));
  });
