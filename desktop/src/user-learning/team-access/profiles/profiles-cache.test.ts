import { afterEach, expect, it, vi } from 'vitest';
import {
  configureTeamProfilesCache,
  loadTeamProfilesForWorkspace,
  subscribeTeamProfiles,
  teamProfilesSnapshot,
  upsertTeamProfile,
} from './profiles-cache';
import { serializeTeamProfilesFile } from './profile-io';
import type { TeamProfile } from './profile-types';

afterEach(() => configureTeamProfilesCache(null));

const profile: TeamProfile = {
  id: 'personal-template', schemaVersion: 1, origin: 'custom', surface: 'code',
  title: '项目 A', createdAt: 1, updatedAt: 1, members: [],
};
const data = serializeTeamProfilesFile('a', [profile, { ...profile, id: 'work-template', surface: 'work' }]);

it('filters saved templates by current project and compatible mode before the next load starts', async () => {
  configureTeamProfilesCache({ readFile: async () => data, writeFile: vi.fn() });
  await loadTeamProfilesForWorkspace('project-a', 'a');
  expect(teamProfilesSnapshot('project-b', 'code')).toEqual([]);
  expect(teamProfilesSnapshot('project-a', 'code').map(item => item.id)).toEqual(['personal-template']);
  expect(teamProfilesSnapshot('project-a', 'work').map(item => item.id)).toEqual(['work-template']);
});

it('publishes an empty list immediately when a new workspace has no profiles and ignores late loads', async () => {
  let resolveOld!: (text: string) => void;
  const old = new Promise<string>(resolve => { resolveOld = resolve; });
  configureTeamProfilesCache({ readFile: async path => {
    if (path.startsWith('project-a/')) return data;
    if (path.startsWith('slow/')) return old;
    throw new Error('missing');
  }, writeFile: vi.fn() });
  await loadTeamProfilesForWorkspace('project-a', 'a');
  const updates = vi.fn();
  const unsubscribe = subscribeTeamProfiles(updates);
  try {
    const loading = loadTeamProfilesForWorkspace('slow', 's');
    expect(updates).toHaveBeenCalled();
    await loadTeamProfilesForWorkspace('empty', 'e');
    resolveOld(data);
    await loading;
    expect(teamProfilesSnapshot('empty', 'code')).toEqual([]);
  } finally {
    unsubscribe();
  }
});

it('preserves saved templates when a user saves a draft before the workspace finishes loading', async () => {
  let resolve!: (text: string) => void;
  const read = new Promise<string>(done => { resolve = done; });
  const writeFile = vi.fn(async (_path: string, _body: string) => {});
  configureTeamProfilesCache({ readFile: () => read, writeFile });
  const loading = loadTeamProfilesForWorkspace('project-a', 'a');
  const saving = upsertTeamProfile({ ...profile, id: 'new-template' }, 'project-a');
  expect(writeFile).not.toHaveBeenCalled();
  resolve(data);
  await Promise.all([loading, saving]);
  expect(teamProfilesSnapshot('project-a', 'code').map(item => item.id)).toEqual(['personal-template', 'new-template']);
  expect(writeFile).toHaveBeenCalledTimes(1);
  expect(writeFile).toHaveBeenCalledWith('project-a/.trylo/team-profiles.json', expect.stringContaining('work-template'));
});

it('does not let a stale save write a different project', async () => {
  const writeFile = vi.fn();
  configureTeamProfilesCache({ readFile: async () => data, writeFile });
  await loadTeamProfilesForWorkspace('project-b', 'b');
  await upsertTeamProfile(profile, 'project-a');
  expect(writeFile).not.toHaveBeenCalled();
});

it.each(['{', '{"schemaVersion":2,"profiles":[]}'])('preserves an unreadable template file (%s)', async text => {
  const writeFile = vi.fn();
  configureTeamProfilesCache({ readFile: async () => text, writeFile });
  await loadTeamProfilesForWorkspace('project-a', 'a');
  const saved = await upsertTeamProfile(profile, 'project-a');
  expect(saved.ok).toBe(false);
  expect(writeFile).not.toHaveBeenCalled();
  expect(teamProfilesSnapshot('project-a', 'code')).toEqual([]);
});

it('keeps the newest template list after two saves and a quick return to the workspace', async () => {
  let disk = data;
  let unblock!: () => void;
  const firstWrite = new Promise<void>(done => { unblock = done; });
  const writeFile = vi.fn(async (_path: string, body: string) => {
    if (!body.includes('second-template')) await firstWrite;
    disk = body;
  });
  configureTeamProfilesCache({ readFile: async () => disk, writeFile });
  await loadTeamProfilesForWorkspace('project-a', 'a');
  const first = upsertTeamProfile({ ...profile, id: 'first-template' }, 'project-a');
  const second = upsertTeamProfile({ ...profile, id: 'second-template' }, 'project-a');
  await vi.waitFor(() => expect(teamProfilesSnapshot('project-a', 'code')).toHaveLength(3));
  await loadTeamProfilesForWorkspace('project-b', 'b');
  const reload = loadTeamProfilesForWorkspace('project-a', 'a');
  unblock();
  await Promise.all([first, second, reload]);
  expect(disk).toContain('second-template');
  expect(teamProfilesSnapshot('project-a', 'code').map(item => item.id))
    .toEqual(['personal-template', 'first-template', 'second-template']);
  expect(teamProfilesSnapshot('project-a', 'work')).toHaveLength(1);
});
