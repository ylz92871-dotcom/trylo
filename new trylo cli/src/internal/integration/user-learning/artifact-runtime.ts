import { sha256Hex, shortId } from "../../learning/domains/shared/hash.js";
import { editFamilyFor, editTargets, eligibleEditPath, matchesEditContext, WORK_OUTPUT_DIRECTORY, type ArtifactOrigin,
  type EditSurface } from "../../learning/domains/user/artifact-edit.js";
import type { JournalEvent } from "../../learning/domains/user/evidence-signal.js";
import type { UserLearningRecord } from "../../learning/domains/user/scheduler-ports.js";

export type ArtifactLearningHost = {
  readonly surface: EditSurface;
  readonly conversationId?: string;
  readonly taskId?: string;
  readonly readArtifact: (path: string) => string | undefined;
};

export function relativeEditEventPath(event: JournalEvent): string | undefined {
  return typeof event.payload.path === "string" ? event.payload.path.replaceAll("\\", "/").replace(/^\.\//u, "") : undefined;
}

export function observeArtifactOrigin(input: {
  readonly host: ArtifactLearningHost;
  readonly event: JournalEvent;
  readonly taskText: string;
  readonly userId: string;
  readonly workspaceId: string;
  readonly at: number;
}): ArtifactOrigin | undefined {
  const { host, event, taskText, at, userId, workspaceId } = input;
  if (event.kind !== "file_write" || event.sessionId === undefined || event.turnId === undefined || event.attemptId === undefined
    || !["created", "overwritten", "patched"].includes(String(event.payload.mode))) return undefined;
  const family = editFamilyFor(host.surface, taskText);
  const path = relativeEditEventPath(event);
  if (family === undefined || path === undefined || !eligibleEditPath(host.surface, path)) return undefined;
  const targets = editTargets(taskText);
  const named = targets.length === 1 && targets[0] === path;
  const defaultWorkOutput = targets.length === 0 && host.surface === "work" && path.startsWith(WORK_OUTPUT_DIRECTORY);
  if (!named && !defaultWorkOutput) return undefined;
  const bytes = host.readArtifact(path);
  if (bytes === undefined) return undefined;

  return { id: shortId("artifact-origin", [event.eventId, path]), userId, workspaceId, family, path, surface: host.surface,
    conversationId: host.conversationId ?? event.sessionId, sessionId: event.sessionId, taskId: host.taskId ?? event.turnId,
    turnId: event.turnId, attemptId: event.attemptId, eventId: event.eventId, beforeHash: sha256Hex(bytes), at };
}

export function artifactPolicyFor(input: {
  readonly records: readonly UserLearningRecord[];
  readonly scope: string;
  readonly surface: EditSurface;
  readonly task: string;
  readonly at: number;
}) {
  const version = input.records.filter(item => item.record === "learning_version" && item.version.editContext !== undefined
    && item.version.scopeFingerprint === input.scope && matchesEditContext(item.version.editContext, input.surface, input.task, input.at)).at(-1);
  if (version?.record !== "learning_version") return undefined;

  const paused = new Set(input.records.flatMap(item => item.record === "policy_feedback" && item.feedback.scopeFingerprint === input.scope
    && item.feedback.disposition === "pause" ? item.feedback.ruleIds : []));
  const policies = version.version.policies.filter(item => !paused.has(item.rule.id));
  return policies.length === 0 ? undefined : { ...version.version, policies };
}
