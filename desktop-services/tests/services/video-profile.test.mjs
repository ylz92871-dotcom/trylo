import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { temporaryPath } from '../../../scripts/workspace-paths.mjs';
import { createToolProfileService } from '../../src/tooling/tool-profile-service.mjs';

async function setup(t, videoRuntime) {
  const base = process.env.TRYLO_TEST_SCRATCH ?? temporaryPath('video-tests');
  await mkdir(base, { recursive: true });
  const root = await mkdtemp(path.join(base, 'video-profile-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const service = createToolProfileService({
    storageRoot: root, catalog: { get: () => undefined, list: () => [] },
    hostEntrypoint: 'host.mjs', videoRuntime,
  });
  return { root, resolve: surface => service.resolve({ surface, projectRoot: root, conversationId: 'one', computerUse: false }) };
}

test('Code and Work mount local video with the same scoped registry, names and host approval', async t => {
  const { root, resolve } = await setup(t, async () => ({ ffmpeg: 'encoder', ffprobe: 'probe' }));
  for (const surface of ['code', 'work']) {
    const result = await resolve(surface);
    assert.equal(result.ok, true);
    const registry = JSON.parse(await readFile(result.spawnEnv.TRYLO_MCP_RUNTIME_REGISTRY, 'utf8'));
    const server = registry.servers.find(item => item.name === 'trylo-video');
    assert.deepEqual(server?.args, ['host.mjs', '--video-mcp', root, 'encoder', 'probe']);
    const health = result.packageHealth.find(item => item.id === 'video');
    assert.equal(health?.available, true);
    assert.deepEqual(health.expectedTools, ['video_storyboard', 'video_reframe', 'video_beats', 'video_revision', 'video_inspect', 'video_frames', 'video_transcribe', 'video_highlights', 'video_plan', 'video_edit', 'video_review']);
    const settings = JSON.parse(await readFile(result.permissionSettingsPath, 'utf8'));
    assert.ok(settings.permissions.ask.includes('mcp__trylo-video__*'));
  }
});

test('Missing local codecs leave the conversation usable', async t => {
  const { resolve } = await setup(t, async () => undefined);
  const result = await resolve('work');
  assert.equal(result.ok, true);
  assert.ok(!result.serverNames.includes('trylo-video'));
  assert.ok(result.unavailableCapabilities.some(item => item.reasonCode === 'video_ffmpeg_missing'));
});
