import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryPath } from '../../../scripts/workspace-paths.mjs';
import { findVideoRuntime, run } from '../../src/tooling/video/runtime.mjs';
import { parseSrt, toSrt, subtitleScript, captionsFor } from '../../src/tooling/video/captions.mjs';
import { validate, VIDEO_TOOLS } from '../../src/tooling/video/contract.mjs';
import { chooseClips } from '../../src/tooling/video/highlights.mjs';
import { speechCaptions, transcribe } from '../../src/tooling/video/transcribe.mjs';
import { describePlan, timeline } from '../../src/tooling/video/timeline.mjs';
import { edit } from '../../src/tooling/video/edit.mjs';
import { review } from '../../src/tooling/video/review.mjs';

const cue = (start, end, text) => ({ start, end, text });
const format = { width: 320, height: 180, fps: 30 };
const schema = name => VIDEO_TOOLS.find(tool => tool.name === name).inputSchema;

test('SRT import preserves multilingual lines, and text cannot add ASS tags or events', async () => {
  const cues = parseSrt('\ufeff1\r\n00:00:00,500 --> 00:00:01,999\r\n中文\r\nTest\r\n\r\n2\r\n00:00:02.000 --> 01:00:00.000\r\nB');
  assert.deepEqual(cues, [cue(0.5, 1.999, '中文\nTest'), cue(2, 3600, 'B')]);
  assert.deepEqual(parseSrt(toSrt(cues)), cues);
  assert.throws(() => parseSrt('1\n00:00:61,000 --> 00:00:62,000\nA'), /invalid_srt/);
  await assert.rejects(captionsFor({}, { captions: cues }, 9), /caption_out_of_range/);
  const script = subtitleScript({ ...format, captions: [cue(0, 1, '{\\pos(2,2)}\rDialogue: 2')] });
  assert.doesNotMatch(script, /\\pos|\r/);
  assert.equal(script.match(/^Dialogue:/gm).length, 1);
});

test('keyword cuts respect entire cues, frame budget, duplicates and explicit order', () => {
  const list = [cue(0, 1, 'Trylo'), cue(1, 3, '设计！'), cue(4, 5, '设计'), cue(7, 9, 'Trylo 设计')];
  const input = { path: 'test.mp4', keywords: ['trylo', '设计'], margin: 0 };
  const picks = chooseClips({ ...input, targetDuration: 3 }, list, 9);
  assert.deepEqual(picks.selected.map(s => s.number), [1, 4]);
  assert.deepEqual(picks.edit.captions, [list[0], cue(1, 3, 'Trylo 设计')]);
  assert.deepEqual(chooseClips(input, list, 9).selected.map(s => s.number), [1, 2, 4]);
  assert.deepEqual(chooseClips({ ...input, select: [4, 1] }, list, 9).edit.captions,
    [cue(0, 2, 'Trylo 设计'), cue(2, 3, 'Trylo')]);
  assert.throws(() => chooseClips({ ...input, select: [2], targetDuration: 1 }, list, 9), /exceed_target/);
  assert.throws(() => chooseClips({ ...input, keywords: ['missing'] }, list, 9), /no_complete_match/);
});

test('word alignment survives reordered clips and karaoke follows speech including pauses', async () => {
  const timed = { ...cue(3, 4, '发言'), words: [cue(3, 3.1, '发'), cue(3.5, 4, '言')] };
  const input = { path: 'a.mp4', margin: 0, select: [2, 1] };
  const { edit } = chooseClips(input, [cue(0, 1, 'Intro'), timed], 4);
  validate(schema('video_edit'), edit);
  assert.equal(edit.captions[0].words[1].start, 0.5);
  const script = subtitleScript({ ...format, ...edit, captionStyle: 'karaoke' });
  assert.match(script, /\\kf10\}发.*\\k40\}.*\\kf50\}言/);
  await assert.rejects(captionsFor({}, { captions: [{ ...timed, text: 'wrong' }] }, 4), /word_alignment/);
});

test('invalid keyframes, unknown filters and offline speech prerequisites fail before rendering', async () => {
  const clips = [{ color: '#112233', duration: 1, camera: [{ at: 0, zoom: 1 }, { at: 0.8, zoom: 2 }] }];
  await assert.rejects(timeline({}, { clips }), /camera_needs_ordered/);
  assert.throws(() => validate(schema('video_plan'), { clips, audioTracks: [{ path: 'music.mp3', filter: 'x' }] }), /unknown_field/);
  assert.throws(() => validate(schema('video_transcribe'), { path: 'a.wav', model: '../local' }), /invalid_input/);
  await assert.rejects(transcribe({}, { path: 'a.wav' }), /python_missing/);
});

test('contiguous recognition fragments stay together across decoder boundaries', () => {
  const tokens = [cue(0, 1.4, '目标'), cue(2, 3.56, '拆解'), cue(4.02, 5.14, '再分配'),
    cue(5.8, 7.2, '设计和开发'), cue(7.2, 9.16, '同时进行'),
    cue(9.72, 11.46, '补充'), cue(11.96, 13.48, '要求'), cue(14, 15.34, '打开'), cue(15.88, 16.72, '看看')];
  assert.deepEqual(speechCaptions(tokens).map(c => c.text), ['目标', '拆解再分配', '设计和开发同时进行', '补充要求', '打开看看']);
  assert.deepEqual(speechCaptions(tokens, true).flatMap(c => c.words), tokens);
  assert.deepEqual(speechCaptions([]), []);
});

test('real edit joins mixed transitions, syncs sound, saves a replayable project and detects black frames',
  { skip: process.env.TRYLO_TEST_VIDEO !== '1' && 'Set TRYLO_TEST_VIDEO=1 for FFmpeg and FFprobe' }, async t => {
    const base = process.env.TRYLO_TEST_SCRATCH ?? temporaryPath('video-tests');
    await mkdir(base, { recursive: true });
    const root = await mkdtemp(path.join(base, 'video-studio-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const ctx = { root, ...await findVideoRuntime(root) };
    const generate = (...args) => run(ctx.ffmpeg, ['-v', 'error', '-nostdin', ...args], { cwd: root });
    await generate('-f', 'lavfi', '-i', 'color=black:s=320x180:r=30:d=2',
      '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo:d=2', '-c:v', 'libx264', '-c:a', 'aac', 'black.mp4');
    const black = await review(ctx, { path: 'black.mp4' });
    assert.deepEqual(black.events.map(e => e.kind).sort(), ['black', 'freeze', 'silence']);
    assert.ok(black.events.every(e => e.start === 0 && e.end > 1.9));
    await generate('-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.6', 'tone.wav');
    await generate('-f', 'lavfi', '-i', 'color=white:s=80x40', '-frames:v', '1', 'tile.png');
    const srt = '1\n00:00:00,100 --> 00:00:01,550\n片段 A\n';
    await writeFile(path.join(root, '中文.srt'), srt);
    const input = {
      ...format, output: '混剪.mp4', saveProject: true,
      clips: [
        { path: 'black.mp4', speed: 2, fit: 'cover', grade: 'warm',
          camera: [{ at: 0, zoom: 1 }, { at: 0.5, zoom: 1.3, x: 0.25 }, { at: 1, zoom: 1.7 }] },
        { color: '#121F4A', duration: 1 },
        { path: 'tile.png', duration: 1, transition: 'smoothleft', transitionDuration: 0.3 },
      ],
      overlays: [{ path: 'tile.png', start: 0.1, end: 1.5, fade: 0.1, width: 0.4, entrance: 'slide' }],
      titles: [{ text: '100%', start: 0.1, end: 1, effect: 'pop', x: 0.2, y: 0.2, size: 14, shadow: true }],
      audioTracks: [{ path: 'tone.wav', role: 'voice', start: 0.3 },
        { path: 'tone.wav', role: 'music', loop: true, fadeOut: 0.2, volume: 0.5 }],
      duckMusic: true, subtitlePath: '中文.srt', captionStyle: 'karaoke',
    };
    validate(schema('video_edit'), input);
    const plan = describePlan(await timeline(ctx, input));
    assert.deepEqual(plan.clips.map(c => c.start), [0, 1, 1.7]);
    assert.equal(plan.frames, 81);
    assert.equal(plan.subtitles, srt);
    const result = await edit(ctx, input);
    assert.equal(result.frames, 81);
    assert.equal(result.audio, 'aac');
    const report = await review(ctx, { path: result.path });
    assert.ok(report.peakDb < 0 && report.peakDb > -40);
    assert.ok(!report.events.some(e => e.kind === 'silence' || e.kind === 'black'));
    const read = file => readFile(path.join(root, file), 'utf8');
    const project = JSON.parse(await read(result.project));
    assert.equal(project.subtitlePath, undefined);
    assert.ok(!JSON.stringify(project).includes(root));
    assert.deepEqual(describePlan(await timeline(ctx, project)), plan);
    assert.equal(await read(result.subtitles), srt);
    const replay = await edit(ctx, { ...project, output: 'replay.mp4' });
    const audioHash = file => run(ctx.ffmpeg, [
      '-v', 'error', '-i', path.join(root, file), '-map', '0:a:0', '-c', 'copy', '-f', 'streamhash', '-hash', 'sha256', '-',
    ]);
    assert.deepEqual(await audioHash(replay.path), await audioHash(result.path));
    await assert.rejects(edit(ctx, project), /output_exists/);
    await assert.rejects(timeline(ctx, { ...input, overlays: [{ path: 'tile.png', start: 0, end: 3 }] }), /overlay_out_of_range/);
    assert.deepEqual(await readdir(path.join(root, '.trylo', 'tmp')), []);
  });
