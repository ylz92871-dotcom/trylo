import { collaborationViewKey, type CollaborationViewScope } from '../../types';
import type { TeamProfile } from '../team-profile-types';
import { draftFromProfile, type ComposerDraft } from './composer-store';

interface ComposerSnapshot {
  readonly draft: ComposerDraft | null;
  readonly launchError: string | null;
  readonly launching: boolean;
  readonly dismissedRunId: string | null;
}

/** Keep pending work with its original conversation, even when Team unmounts. */
export class TeamComposerSession {
  private readonly listeners = new Set<() => void>();
  private snapshot: ComposerSnapshot = {
    draft: null, launchError: null, launching: false, dismissedRunId: null,
  };

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  readonly getSnapshot = (): ComposerSnapshot => this.snapshot;

  private update(patch: Partial<ComposerSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const listener of this.listeners) listener();
  }

  open(profile: TeamProfile, goal = ''): void {
    this.edit(draftFromProfile(profile, { goal }));
  }

  edit(draft: ComposerDraft): void {
    this.update({ draft, launchError: null });
  }

  dismiss(runId: string): void {
    this.update({ dismissedRunId: runId });
  }

  /** A late failure or success must never overwrite a newer edit. */
  reportError(draft: ComposerDraft | null, message: string): void {
    if (this.snapshot.draft === draft) this.update({ launchError: message });
  }

  started(draft: ComposerDraft): void {
    this.update({
      dismissedRunId: null,
      ...(this.snapshot.draft === draft ? { draft: null, launchError: null } : {}),
    });
  }

  async launch(start: (goal: string) => void | Promise<void>): Promise<void> {
    const { draft, launching } = this.snapshot;
    if (!draft || launching) return;
    this.update({ launching: true, launchError: null });
    try {
      await start(draft.goal);
    } catch (error) {
      this.reportError(draft, error instanceof Error ? error.message : '团队未能启动，请重试。');
    } finally {
      this.update({ launching: false });
    }
  }
}

// This registry holds unsaved work only in memory. Person/Team share one entry.
const sessions = new Map<string, TeamComposerSession>();

export function teamComposerFor(scope: CollaborationViewScope): TeamComposerSession {
  const key = collaborationViewKey(scope);
  let session = sessions.get(key);
  if (!session) {
    session = new TeamComposerSession();
    sessions.set(key, session);
  }
  return session;
}

export function forgetTeamComposer(scope: CollaborationViewScope): void {
  sessions.delete(collaborationViewKey(scope));
}

export function resetComposerDraftForTests(): void {
  sessions.clear();
}
