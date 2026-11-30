import { sha256Hex, shortId } from "../../learning/domains/shared/hash.js";
import { ARTIFACT_TRIAL_MS, eligibleEditPath, interpretArtifactEdit, type EditSurface } from "../../learning/domains/user/artifact-edit.js";
import type { LedgerPort } from "../../learning/domains/user/scheduler-ports.js";
import { fingerprintScopeV2 } from "../../learning/domains/user/scope-v2.js";

type Conversation = { readonly conversationId: string; readonly surface: EditSurface };
type EditRequest =
  | { readonly action: "begin"; readonly path: string }
  | { readonly action: "commit"; readonly path: string; readonly originId: string; readonly generation: string; readonly before: string };
type ReceiptRequest =
  | { readonly action: "receipt" }
  | { readonly action: "retract"; readonly receiptId: string; readonly generation: string };
export type UserPolicyRequest = Conversation & (EditRequest | ReceiptRequest);

export function runUserPolicyAction(input: {
  readonly ledger: LedgerPort;
  readonly userId: string;
  readonly workspaceId: string;
  readonly now: number;
  readonly read: (path: string) => string | undefined;
  readonly request: UserPolicyRequest;
}) {
  const { ledger, request, workspaceId, userId } = input;
  const read = ledger.read();
  if (!read.ok || read.unreadable !== 0 || read.generation === undefined) {
    return { status: "unavailable", reason: read.ok ? "ledger_unreadable" : read.reason } as const;
  }

  if (request.action === "receipt" || request.action === "retract") {
    const scope = fingerprintScopeV2({ userId, workspaceId });
    const row = read.records.filter(item => item.record === "policy_fielding"
      && item.fielding.scopeFingerprint === scope && item.fielding.recipient?.conversationId === request.conversationId
      && item.fielding.recipient.surface === request.surface
      && (request.action !== "retract" || item.fielding.receiptId === request.receiptId)).at(-1);
    if (row?.record !== "policy_fielding") return { status: "none" } as const;
    const { fielding } = row;
    const paused = new Set(read.records.flatMap(item => item.record === "policy_feedback"
      && item.feedback.scopeFingerprint === scope && item.feedback.disposition === "pause" ? item.feedback.ruleIds : []));
    if (request.action === "receipt") {
      if (fielding.ruleIds.every(id => paused.has(id))) return { status: "none" } as const;
      return { status: "sent", receiptId: fielding.receiptId, generation: read.generation, instructions: fielding.instructions ?? [],
        turnId: fielding.turnId, attemptId: fielding.attemptId } as const;
    }
    if (request.generation !== read.generation) return { status: "unavailable", reason: "ledger_generation_changed" } as const;
    if (fielding.ruleIds.every(id => paused.has(id))) return { status: "retracted" } as const;

    const eventId = shortId("user-retract", [fielding.receiptId]);
    const result = ledger.append([{ record: "policy_feedback", feedback: {
      feedbackId: eventId, sourceEventId: eventId, receiptId: fielding.receiptId, versionId: fielding.versionId,
      scopeFingerprint: scope, ruleIds: fielding.ruleIds, signal: "rollback", disposition: "pause", at: input.now,
    } }], read.generation);
    return result.ok ? { status: "retracted" } as const : { status: "unavailable", reason: result.reason } as const;
  }

  if (!eligibleEditPath(request.surface, request.path)) return { status: "none" } as const;
  if (request.action === "commit" && request.generation !== read.generation) {
    return { status: "unavailable", reason: "ledger_generation_changed" } as const;
  }

  // Check the latest origin for this path before matching the conversation. An
  // overwrite from another session invalidates a receipt opened in this one.
  const row = read.records.filter(item => item.record === "artifact_origin" && item.origin.userId === userId
    && item.origin.workspaceId === workspaceId && item.origin.path === request.path).at(-1);
  if (row?.record !== "artifact_origin" || row.origin.conversationId !== request.conversationId
    || row.origin.surface !== request.surface) return { status: "none" } as const;
  const { origin } = row;
  if (origin.at + ARTIFACT_TRIAL_MS <= input.now) return { status: "none" } as const;

  const current = input.read(request.path);
  if (current === undefined) return { status: "unavailable", reason: "artifact_unreadable" } as const;
  if (request.action === "begin") {
    return sha256Hex(current) === origin.beforeHash ? { status: "ready", originId: origin.id, generation: read.generation,
      before: current } as const : { status: "none" } as const;
  }

  if (request.originId !== origin.id) return { status: "none" } as const;
  const prior = read.records.find(item => item.record === "evidence" && item.evidence.source.artifactEdit?.origin.id === origin.id);
  if (prior?.record === "evidence") {
    const same = prior.evidence.source.artifactEdit?.afterHash === sha256Hex(current);
    return same ? { status: "recorded", evidenceId: prior.evidence.id } as const : { status: "none" } as const;
  }

  const edit = interpretArtifactEdit({ origin, editEventId: shortId("human-artifact-edit", [origin.id, sha256Hex(current)]),
    before: request.before, after: current, at: input.now });
  if (edit === undefined) return { status: "none" } as const;

  const result = ledger.append([{ record: "evidence", evidence: edit.evidence },
    { record: "learning_version", version: edit.version }], read.generation);
  return result.ok ? { status: "recorded", evidenceId: edit.evidence.id } as const
    : { status: "unavailable", reason: result.reason } as const;
}
