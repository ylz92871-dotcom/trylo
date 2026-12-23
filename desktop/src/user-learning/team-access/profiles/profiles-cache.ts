// TeamProfiles cache (Foundation spec §9.1).
//
// Module singleton over `.trylo/team-profiles.json` — the profiles
// counterpart of team-runs-cache. App loads on workspace switch and
// subscribes (useSyncExternalStore, NOT useState — Pitfall 9). IO is
// injected; no fs/React/Tauri in this module. Builtins live in code
// and are never stored here (profile-io filters them on parse).

import {
  canSaveCustomProfile,
  parseTeamProfilesFile,
  serializeTeamProfilesFile,
  teamProfilesFilePath,
} from './profile-io';
import type { TeamProfile } from './profile-types';

export interface TeamProfilesCacheIo {
  readonly readFile: (path: string) => Promise<string>;
  readonly writeFile: (path: string, body: string) => Promise<void>;
}

let io: TeamProfilesCacheIo | null = null;
let state: {
  readonly workspaceRoot: string;
  readonly workspaceId: string;
  readonly profiles: readonly TeamProfile[];
} | null = null;
/** Bumped on every list mutation; the subscribe token for useSyncExternalStore. */
let version = 0;
const listeners = new Set<() => void>();
let loadSeq = 0;
let loading: Promise<void> | null = null;
// Serialize writes to one template file without blocking a different project.
const pendingWrites = new Map<string, Promise<SaveResult>>();
/** Malformed profile file → idle hint; the file is never deleted (§10.9). */
let corrupted = false;

export function configureTeamProfilesCache(nextIo: TeamProfilesCacheIo | null): void {
  io = nextIo;
  loadSeq += 1;
  loading = null;
  state = null;
  corrupted = false;
  version += 1;
  emit();
}

function emit(): void {
  for (const listener of listeners) listener();
}

export function subscribeTeamProfiles(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Snapshot token for useSyncExternalStore (identity changes on mutation). */
export function teamProfilesVersion(): number {
  return version;
}

/** The first render after navigation precedes the new workspace's load effect. */
export function teamProfilesSnapshot(workspaceRoot: string, surface: TeamProfile['surface']): readonly TeamProfile[] {
  if (!state || state.workspaceRoot !== workspaceRoot) return [];
  return state.profiles.filter(profile => profile.surface === surface);
}

export function isTeamProfilesFileCorrupted(): boolean {
  return corrupted;
}

export function loadTeamProfilesForWorkspace(
  workspaceRoot: string,
  workspaceId: string,
): Promise<void> {
  const seq = ++loadSeq;
  state = { workspaceRoot, workspaceId, profiles: [] };
  corrupted = false;
  loading = readProfiles(workspaceRoot, workspaceId, seq);
  version += 1;
  emit();
  return loading;
}

async function readProfiles(workspaceRoot: string, workspaceId: string, seq: number): Promise<void> {
  if (!io) return;
  try {
    const path = teamProfilesFilePath(workspaceRoot);
    const pending = pendingWrites.get(path);
    if (pending) await pending;
    if (seq !== loadSeq) return;
    const text = await io.readFile(path);
    if (seq !== loadSeq) return;
    const parsed = parseTeamProfilesFile(text);
    if (!parsed.ok) {
      corrupted = true;
      version += 1;
      emit();
      return;
    }
    state = { workspaceRoot, workspaceId, profiles: parsed.profiles };
    version += 1;
    emit();
  } catch {
    // No file yet (fresh workspace) — empty list.
  }
}

type SaveResult = { readonly ok: true } | { readonly ok: false; readonly reason: string };

export async function upsertTeamProfile(profile: TeamProfile, workspaceRoot: string): Promise<SaveResult> {
  // The disk file contains both modes. Merge only after the same load has settled.
  const generation = loadSeq;
  await loading;
  if (!state || state.workspaceRoot !== workspaceRoot || generation !== loadSeq) {
    return { ok: false, reason: '工作区已切换，模板未保存。请回到原项目后重试。' };
  }
  if (corrupted) {
    return { ok: false, reason: '无法解析 .trylo/team-profiles.json，已保留原文件。请检查文件后重新打开项目。' };
  }
  const guard = canSaveCustomProfile(state.profiles, profile.id);
  if (!guard.ok) return guard;

  const others = state.profiles.filter((p) => p.id !== profile.id);
  return persist({ ...state, profiles: [...others, profile] });
}

export async function removeTeamProfile(profileId: string, workspaceRoot: string): Promise<void> {
  if (!state || state.workspaceRoot !== workspaceRoot) return;
  const profiles = state.profiles.filter(p => p.id !== profileId);
  if (profiles.length === state.profiles.length) return;
  await persist({ ...state, profiles });
}

async function persist(next: NonNullable<typeof state>): Promise<SaveResult> {
  if (!io) return { ok: false, reason: '无法写入当前工作区，模板未保存。' };
  const path = teamProfilesFilePath(next.workspaceRoot);
  const body = serializeTeamProfilesFile(next.workspaceId, next.profiles);
  const writer = io;
  const previous = pendingWrites.get(path);
  const write = async (): Promise<SaveResult> => {
    if (previous) await previous;
    try {
      await writer.writeFile(path, body);
      return { ok: true };
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn('[team-access] team-profiles persist failed:', err);
      return { ok: false, reason: '模板写入失败，当前修改仅保留在内存中。' };
    }
  };
  const pending = write();
  pendingWrites.set(path, pending);
  state = next;
  version += 1;
  emit();
  try {
    return await pending;
  } finally {
    if (pendingWrites.get(path) === pending) pendingWrites.delete(path);
  }
}
