export type { CollaborationSurface } from './team/team-types';

export interface CollaborationViewScope {
  readonly workspaceKey: string;
  readonly mode: 'code' | 'work';
  readonly conversationId: string | null;
}

export function collaborationViewKey(scope: CollaborationViewScope): string {
  return JSON.stringify([scope.workspaceKey, scope.mode, scope.conversationId]);
}
