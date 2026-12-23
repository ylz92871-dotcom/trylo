import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { temporaryPath } from '../../../scripts/workspace-paths.mjs';
import { validate } from '../../src/tooling/video/contract.mjs';
import { findVideoRuntime, run } from '../../src/tooling/video/runtime.mjs';
import { beatsTool } from '../../src/tooling/video/beats-schema.mjs';
import { beats, trackPulses } from '../../src/tooling/video/beats.mjs';

test('beat detection has one authorized path and no filter or output options', async () => {
  const input = { path: 'piano.mp3', start: 1.25, duration: 8, fps: 24 };
  validate(beatsTool.inputSchema, input);
  for (const extra of [{ start: -1 }, { duration: 0 }, { fps: 0 }, { fps: 2.5 }, { filter: 'x' }, { output: 'test' }]) {
    assert.throws(() => validate(beatsTool.inputSchema, { ...input, ...extra }), /video_(invalid_input|unknown_field)/);
  }
  await assert.rejects(beats({}, { path: '../outside.wav' }), /workspace_relative_path/);
});

test('missing pulses are never filled and irregular transients stay unclassified', () => {
  const transient = time => ({ time, strength: 1 });
  const pulses = [0.12, 0.72, 1.32, 2.52, 3.12, 3.72, 4.32, 4.92].map(transient);
  const regular = trackPulses(pulses);
  assert.equal(regular.bpm, 100);
  assert.deepEqual(regular.beats, pulses);
  for (const times of [[], [0.4], [0.2, 0.7, 1.2], [0.11, 0.32, 1.24, 1.58, 2.37, 2.96, 4.03, 4.19]]) {
    const report = trackPulses(times.map(transient));
    assert.equal(report.bpm, null);
    assert.deepEqual(report.beats, []);
  }
});

test('a non-integer lag does not accumulate phase drift across a full song', () => {
  const pulses = Array.from({ length: 400 }, (_, i) => ({
    time: Math.round((11.1 + i * 60 / 128) * 100) / 100, strength: 1,
  }));
  const result = trackPulses(pulses);
  assert.equal(result.beats.length, pulses.length);
  assert.ok(Math.abs(result.bpm - 128) < 0.01);
});

test('accenting every other pulse does not hide the main beat behind a slower pattern', () => {
  for (const period of [0.4, 0.53, 0.58]) {
    const pulses = Array.from({ length: 21 }, (_, i) => ({ time: 0.17 + i * period, strength: 0.9 }));
    const attacks = pulses.flatMap((pulse, i) => i % 2
      ? [pulse, { time: pulse.time + period / 2, strength: 0.3 }] : [pulse]);
    const result = trackPulses(attacks);
    assert.ok(Math.abs(result.bpm - 60 / period) < 0.01);
    assert.deepEqual(result.beats, pulses);
  }
});

test('real FFmpeg extracts 120 BPM from pulses in audio and video, respects source time and rejects silence',
  { skip: process.env.TRYLO_TEST_VIDEO !== '1' && 'Set TRYLO_TEST_VIDEO=1 for FFmpeg and FFprobe' }, async t => {
    const base = process.env.TRYLO_TEST_SCRATCH ?? temporaryPath('video-tests');
    await mkdir(base, { recursive: true });
    const root = await mkdtemp(path.join(base, 'video-beats-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const ctx = { root, ...await findVideoRuntime(root) };
    const generate = (...args) => run(ctx.ffmpeg, ['-nostdin', '-v', 'error', ...args], { cwd: root });
    await generate('-f', 'lavfi', '-i', "aevalsrc='if(between(mod(t,0.5),0.15,0.19),0.4*sin(2*PI*660*t),0)':s=48000:d=8", '脉冲.wav');
    await generate('-f', 'lavfi', '-i', 'color=black:s=160x90:d=8', '-i', '脉冲.wav', '-c:v', 'libx264', '-c:a', 'aac', 'pulse.mp4');
    for (const name of ['脉冲.wav', 'pulse.mp4']) {
      const result = await beats(ctx, { path: name, start: 1, duration: 5, fps: 24 });
      assert.equal(result.status, 'steady');
      assert.ok(Math.abs(result.bpm - 120) < 1 && result.confidence > 0.75);
      assert.equal(result.beats.length, 10);
      for (const [i, pulse] of result.beats.entries()) {
        assert.ok(Math.abs(pulse.time - (1.15 + i * 0.5)) <= 0.02);
        assert.ok(pulse.strength > 0 && pulse.strength <= 1);
        assert.equal(pulse.frame, Math.round((pulse.time - 1) * 24));
      }
    }
    await generate('-f', 'lavfi', '-i', 'anullsrc=d=4', 'silence.wav');
    await generate('-f', 'lavfi', '-i', 'sine=f=440:d=4', 'tone.wav');
    const files = await readdir(root);
    for (const file of ['silence.wav', 'tone.wav']) {
      const result = await beats(ctx, { path: file });
      assert.equal(result.status, file === 'silence.wav' ? 'silence' : 'unclear');
      assert.equal(result.bpm, null);
      assert.deepEqual(result.beats, []);
      assert.ok(result.transients.every(hit => hit.time === 0), 'an abrupt file ending is not an attack');
      if (file === 'silence.wav') assert.deepEqual(result.transients, []);
    }
    await assert.rejects(beats({ ...ctx, signal: AbortSignal.abort() }, { path: 'pulse.mp4' }), { name: 'AbortError' });
    await assert.rejects(beats(ctx, { path: 'pulse.mp4', start: 10 }), /video_empty_audio|out_of_range/);
    assert.deepEqual(await readdir(root), files);
  });
