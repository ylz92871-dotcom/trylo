// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { createToolRiskClassifier } from '../tool-risk-classifier';
import { CodePermissionRegistry } from '../../runtime/code-permission-registry';

const request = {
  toolName: 'mcp__trylo-video__video_edit', input: { clips: [{ path: 'source.mp4' }], output: 'short.mp4' },
  projectRoot: 'D:/work/project', conversationId: 'chat', profileId: 'work.core.v1',
  managedPackageIds: ['video'], permissionLevel: 'workspace_write' as const,
};

it('keeps unmounted, unknown, and external video operations outside automatic approval', () => {
  const router = createToolRiskClassifier();
  expect(router.classify({ ...request, managedPackageIds: [] })).toEqual({ behavior: 'unmanaged' });
  expect(router.classify({ ...request, toolName: 'mcp__trylo-video__exec' })).toMatchObject({ behavior: 'deny' });
  for (const path of ['../escape.mp4', 'E:/escape.mp4', '//remote/clip.mp4']) {
    expect(router.classify({ ...request, toolName: 'mcp__trylo-video__video_revision',
      input: { path: 'project.json', comparePath: path } })).toMatchObject({ behavior: 'deny' });
    for (const input of [{ overlays: [{ path }] }, { audioTracks: [{ path }] }, { subtitlePath: path }]) {
      expect(router.classify({ ...request, input: { ...request.input, ...input } })).toMatchObject({ behavior: 'deny' });
    }
    expect(router.classify({ ...request, input: { clips: [{ path }] } })).toMatchObject({ behavior: 'deny' });
    expect(router.classify({ ...request, input: { ...request.input, output: path } })).toMatchObject({ behavior: 'deny' });
  }
});

it.each(['read_only', 'ask', 'workspace_write', 'unrestricted'] as const)('respects %s for reads and MP4 creation', async permissionLevel => {
  const send = vi.fn(async () => true);
  const registry = new CodePermissionRegistry({ onChange() {}, riskClassifier: createToolRiskClassifier(), send });
  const scope = { ...request, permissionLevel, processId: 'p', projectKey: 'project' };
  for (const read of ['video_storyboard', 'video_reframe', 'video_beats', 'video_revision', 'video_inspect', 'video_frames', 'video_transcribe', 'video_highlights', 'video_plan', 'video_review']) {
    registry.handleControlFrame({ kind: 'permission', requestId: read, toolName: 'mcp__trylo-video__' + read, input: read === 'video_plan' ? request.input : { path: 'clip.mp4' } }, scope);
    expect(send).toHaveBeenLastCalledWith('p', expect.stringContaining('"behavior":"allow"'));
  }
  send.mockClear();
  registry.handleControlFrame({ kind: 'permission', requestId: 'edit', toolName: request.toolName, input: request.input }, scope);
  if (permissionLevel === 'ask') {
    expect(send).not.toHaveBeenCalled();
    expect(registry.list()).toHaveLength(1);
    await registry.respond('edit', false);
  }
  const allowed = permissionLevel === 'workspace_write' || permissionLevel === 'unrestricted';
  expect(send).toHaveBeenCalledWith('p', expect.stringContaining(allowed ? '"behavior":"allow"' : '"behavior":"deny"'));
});

it('checks every source before a batch scan or a structural edit and audits only the path zone', () => {
  const router = createToolRiskClassifier();
  const check = (name: string, input: Record<string, unknown>) =>
    router.classify({ ...request, toolName: 'mcp__trylo-video__video_' + name, input });
  const result = check('storyboard', { paths: ['a.mp4', 'private.mp4'] });
  expect(result).toMatchObject({ behavior: 'auto_allow', risk: 'read', audit: { pathZones: [{ field: 'paths', zone: 'workspace' }] } });
  expect(JSON.stringify(result)).not.toContain('private.mp4');
  for (const paths of [[], ['../a.mp4'], ['ok.mp4', 'E:/other.mp4'], ['ok.mp4', 1]]) {
    expect(check('storyboard', { paths })).toMatchObject({ behavior: 'deny' });
  }
  expect(check('storyboard', { path: 'a.mp4', paths: ['a.mp4'] })).toMatchObject({ behavior: 'deny' });
  const ranges = [{ start: 5, duration: 1.25 }];
  const project = { path: 'cut.json', ranges };
  expect(check('revision', project)).toMatchObject({ behavior: 'auto_allow', risk: 'read' });
  for (const invalid of [{ ...project, path: '../outside.json' }, { ...project, sequence: [{ index: 1 }] },
    { ...project, ranges: [{ ...ranges[0], path: 'D:/source.mp4' }] }, { ...project, ranges: [] }]) {
    expect(check('revision', invalid)).toMatchObject({ behavior: 'deny' });
  }
  const revision = (sequence: unknown[]) => check('revision', { path: 'p.json', sequence });
  expect(revision([{ index: 2 }, { path: '替补.mp4' }])).toMatchObject({ behavior: 'auto_allow',
    audit: { pathZones: [{ field: 'path', zone: 'workspace' }, { field: 'sequence', zone: 'workspace' }] } });
  for (const item of [{ path: 'C:/x' }, { index: 1, path: '../x' }, { path: '../x' }, null]) {
    expect(revision([item])).toMatchObject({ behavior: 'deny' });
  }
});
