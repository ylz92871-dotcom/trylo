import { type SessionRecordView } from "../../ports/session.js";
import type { CentralRuntimeSnapshot, CentralRuntimeSourcePort } from "../../learning/central/runtime/contracts.js";
import { contentHashOf } from "../../learning/control/hash.js";
import { readCentralMaterialPageRef } from "../../integration/central-learning/deliberation-material.js";
import { readSessionContentAddress, readSessionTaskAddress } from "../../integration/learning-content/sources/session.js";
import { locateSessionContent, sessionContentAddress, type SessionContentLocator } from "../../integration/learning-content/sources/session-address.js";
import { sessionContentRecordView } from "../../integration/learning-content/sources/session-decode.js";
import type { SessionContentRead } from "../../integration/learning-content/sources/session-contract.js";
import type { CliContext } from "./context.js";
import { CENTRAL_LEARNING_CONTROL_TOOLS } from "./central-learning-sources.js";
import { isNormalProviderReturnObservation, isProviderWaitObservation, providerPositiveNoteRef, providerReturnMatchesCapture, type VerifiedProviderPositiveNote } from "../../learning/central/runtime/provider-positive.js";
import { isContentValueCredentialSafe } from "../../integration/learning-content/content-confidentiality-leaf.js";

export type Source = Extract<SessionContentRead, { ok: true }>["value"];

export type Turn = { readonly turnId: string; readonly inputSequence: number; readonly through: number;
  readonly lastRef: string; readonly lastHash: string; readonly noticeRef: string };

export type Journal = { readonly sessionId: string; readonly view: SessionRecordView; readonly turns: readonly Turn[];
  readonly locators: readonly SessionContentLocator[];
  readonly providerPositiveNotes: readonly VerifiedProviderPositiveNote[] };

export type SourceQuery = NonNullable<Parameters<CentralRuntimeSourcePort["snapshot"]>[2]>;

export type Reconsider = NonNullable<CentralRuntimeSnapshot["reconsider"]>;

export type RuntimeSessionMaterialsOptions = { readonly ctx: CliContext; readonly workspaceId: string;
  readonly enabled: () => boolean; readonly secrets?: readonly string[] };

export function latestProviderPositiveNotes(notes: readonly VerifiedProviderPositiveNote[]): readonly VerifiedProviderPositiveNote[] {
  const unique = new Map<string, VerifiedProviderPositiveNote>();
  for (const note of notes) if (!unique.has(note.ref)) unique.set(note.ref, note);
  return [...unique.values()].sort((left, right) => Date.parse(right.finish.at) - Date.parse(left.finish.at)
    || right.finish.sequence - left.finish.sequence || left.ref.localeCompare(right.ref)).slice(0, 8);
}

/** Metadata is accepted only at its original producer positions in an eligible
 * normal turn. User/transcript claims and terminal text supply no evidence. */
export function normalProviderPositiveNotes(view: SessionRecordView, turns: readonly Turn[], options: RuntimeSessionMaterialsOptions): readonly VerifiedProviderPositiveNote[] {
  const normal = new Set(turns.map(turn => turn.turnId));
  const starts = new Map<string, SessionRecordView["records"][number]>(), ambiguous = new Set<string>();
  const notes: VerifiedProviderPositiveNote[] = [];

  for (const row of view.records) {
    const turnId = row.turnId;
    if (turnId === undefined || !normal.has(turnId) || !validJournalTime(row.at)) continue;

    if (row.type === "turn_start") {
      if (starts.has(turnId)) ambiguous.add(turnId);
      else starts.set(turnId, row);
      continue;
    }

    if (row.type !== "terminal" || ambiguous.has(turnId)) continue;

    const request = starts.get(turnId), capture = request?.payload.providerWaitObservation, returned = row.payload.providerReturnObservation;
    if (request === undefined || request.sequence >= row.sequence || !isProviderWaitObservation(capture)
      || !isNormalProviderReturnObservation(returned) || !providerReturnMatchesCapture(capture, returned)
      || capture.sessionId !== row.sessionId || capture.turnId !== turnId) continue;

    const body = { capture, returned, request: { sequence: request.sequence, at: request.at }, finish: { sequence: row.sequence, at: row.at } };
    const note = { ref: providerPositiveNoteRef(body), ...body };
    if (isContentValueCredentialSafe(note, options.secrets ?? [])) notes.push(note);
  }

  return latestProviderPositiveNotes(notes);
}

export function validJournalTime(at: string): boolean {
  return typeof at === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(at) && Number.isFinite(Date.parse(at));
}

export function normalTurns(view: SessionRecordView, options: RuntimeSessionMaterialsOptions, locators: readonly SessionContentLocator[]): readonly Turn[] {
  const denied = new Set(view.records.filter(row => row.type === "turn_start" && row.payload.userSourceAvailable === false).map(row => row.turnId));
  // The original locator owns tool-call/result correlation, including unnamed result envelopes.
  const eligible = new Map(locators.map(row => [row.journalSequence, row]));
  const inputs = new Map<string, number>(), turns = new Map<string, Turn>();

  for (const row of view.records) {
    const turnId = row.turnId;
    if (turnId === undefined || denied.has(turnId)) continue;

    if (!inputs.has(turnId) && (row.type === "turn_input" || row.type === "transcript_item" && row.payload.kind === "user")) inputs.set(turnId, row.sequence);

    const inputSequence = inputs.get(turnId);
    if (inputSequence === undefined) continue;

    const locator = eligible.get(row.sequence);
    if (locator === undefined) continue;

    const publicView = sessionContentRecordView(row, options.ctx.cwd, options.secrets, CENTRAL_LEARNING_CONTROL_TOOLS, locator.publicText);
    if (publicView === undefined || !publicView.record.text.trim()) continue;

    const identity = { sessionId: row.sessionId, turnId, journalSequence: row.sequence, sourceHash: publicView.original.sourceHash };

    turns.set(turnId, { turnId, inputSequence, through: row.sequence, lastRef: publicView.record.ref,
      lastHash: publicView.original.sourceHash, noticeRef: `central-business-turn:${contentHashOf(identity)}` });
  }

  return [...turns.values()];
}

export function publicHandoffRefs(journal: Journal, turn: Turn, options: RuntimeSessionMaterialsOptions): readonly string[] {
  if (journal.view.records[turn.through]?.type !== "terminal") return [];

  const locators = [...journal.locators].reverse().filter(row => row.turnId === turn.turnId && row.journalSequence <= turn.through);

  return ["assistant_text", "tool_result"].flatMap(role => {
    const latest = locators.find(locator => {
      const row = journal.view.records[locator.journalSequence]!;
      return row.type === "transcript_item" && row.payload.kind === role
        && (sessionContentRecordView(row, options.ctx.cwd, options.secrets, CENTRAL_LEARNING_CONTROL_TOOLS)?.record.text.trim().length ?? 0) > 0;
    });
    return latest === undefined ? [] : [sessionContentAddress({ sessionId: journal.sessionId, turnId: turn.turnId, journalSequence: latest.journalSequence })];
  });
}

/** The source supplies original context changes, never a semantic judgement that two tasks or goals are equivalent. */
export function originalContextChanges(journals: readonly Journal[], query: SourceQuery, options: RuntimeSessionMaterialsOptions): Reconsider {
  const consumed = new Set(query.sourceRefs), changed: Reconsider[number][] = [];

  for (const ref of query.sourceRefs) {
    const original = originalContextAddress(ref);
    if (original?.kind === "session") consumed.add(original.ref);
  }

  for (const purpose of query.purposes ?? []) {
    const anchors = new Map<Journal, number>();

    for (const ref of purpose.sourceRefs) {
      const original = originalContextAddress(ref);
      if (original === undefined) continue;

      const candidates = original.kind === "session" ? journals.filter(journal => journal.sessionId === original.sessionId)
        : journals.filter(journal => journal.turns.some(turn => turn.turnId === original.taskId));
      if (candidates.length !== 1) continue; // A task address without one original session cannot establish a relationship.

      const journal = candidates[0]!, address = original.kind === "session" ? original.ref
        : sessionContentAddress({ sessionId: journal.sessionId, turnId: original.taskId });
      const matched = locateSessionContent(address, journal.sessionId, journal.locators)
        .filter(row => row.turnId !== undefined && journal.turns.some(turn => turn.turnId === row.turnId));
      if (matched.length > 0) anchors.set(journal, Math.max(anchors.get(journal) ?? -1, ...matched.map(row => row.journalSequence)));
    }

    const refs: string[] = [];

    for (const [journal, through] of anchors) for (const row of journal.view.records) {
      if (row.sequence <= through || row.turnId === undefined || !journal.turns.some(turn => turn.turnId === row.turnId)
        || !(row.type === "turn_input" || row.type === "transcript_item" && row.payload.kind === "user")) continue;
      const source = sessionContentRecordView(row, options.ctx.cwd, options.secrets, CENTRAL_LEARNING_CONTROL_TOOLS);
      const address = sessionContentAddress({ sessionId: journal.sessionId, journalSequence: row.sequence });
      if (source !== undefined && source.record.text.trim() && !consumed.has(address) && !consumed.has(source.record.ref)) refs.push(address);
    }

    if (refs.length > 0) changed.push({ subject: purpose.subject, sourceRefs: [...new Set(refs)], reason: "original_user_context_changed" });
  }

  return changed;
}

export function originalContextAddress(ref: string, depth = 0): { readonly kind: "session"; readonly ref: string; readonly sessionId: string }
  | { readonly kind: "task"; readonly taskId: string } | undefined {
  if (depth > 4) return undefined;
  try {
    const page = readCentralMaterialPageRef(ref);
    if (page !== undefined) return originalContextAddress(page.ref, depth + 1);
    const session = readSessionContentAddress(ref);
    if (session !== undefined) return { kind: "session", ref, sessionId: session.sessionId };
    const taskId = readSessionTaskAddress(ref);
    return taskId === undefined ? undefined : { kind: "task", taskId };
  } catch { return undefined; } // Malformed and opaque identities establish no context link.
}
