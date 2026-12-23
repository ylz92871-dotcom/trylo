import { contentHashOf } from "../../../../../control/hash.js";
import { keysAre, recordOf, textOf } from "../evolution/parse.js";

/** Exact host user channel, never an assistant's restatement or observed answer. */
export type ToolTaskText = { readonly turnId: string; readonly reference: string; readonly contentHash: string;
  readonly originalChars: number; readonly originalBytes: number; readonly text: string; readonly excerptHash: string; readonly partial: boolean };

/** An exact, cited original from the scoped normal-session source owner. */
export type ToolCentralTaskText = { readonly ref: string; readonly originalRef: string; readonly sessionId: string;
  readonly journalSequence: number; readonly contentHash: string; readonly text: string };

export function decodeToolCentralTaskText(raw: unknown): ToolCentralTaskText | undefined {
  if (!recordOf(raw) || !keysAre(raw, ["ref", "originalRef", "sessionId", "journalSequence", "contentHash", "text"])
    || typeof raw.ref !== "string" || !/^central-source-page:[a-f0-9]{64}$/u.test(raw.ref)
    || !textOf(raw.sessionId, 160) || typeof raw.journalSequence !== "number" || !Number.isSafeInteger(raw.journalSequence)
    || raw.journalSequence < 0 || raw.originalRef !== `session-content:${contentHashOf([raw.sessionId, raw.journalSequence])}`
    || !textOf(raw.text, 4_000) || Buffer.byteLength(raw.text, "utf8") > 8_192
    || raw.contentHash !== contentHashOf(raw.text)) return undefined;

  return { ref: raw.ref, originalRef: raw.originalRef, sessionId: raw.sessionId,
    journalSequence: raw.journalSequence, contentHash: raw.contentHash, text: raw.text };
}

export function captureToolTaskText(turnId: string, text: string): ToolTaskText | undefined {
  if (!textOf(turnId, 160) || typeof text !== "string" || text.trim().length === 0) return undefined;

  let excerpt = "", excerptBytes = 0;

  for (const point of text) {
    const bytes = Buffer.byteLength(point, "utf8");
    if (excerpt.length + point.length > 4_000 || excerptBytes + bytes > 8_192) break;
    excerpt += point;
    excerptBytes += bytes;
  }

  const contentHash = contentHashOf(text);

  return { turnId, reference: referenceFor(turnId, contentHash), contentHash, originalChars: text.length,
    originalBytes: Buffer.byteLength(text, "utf8"), text: excerpt, excerptHash: contentHashOf(excerpt), partial: excerpt !== text };
}

export function decodeToolTaskText(raw: unknown): ToolTaskText | undefined {
  if (!recordOf(raw) || !keysAre(raw, ["turnId", "reference", "contentHash", "originalChars", "originalBytes", "text", "excerptHash", "partial"])
    || !textOf(raw.turnId, 160) || !textOf(raw.reference, 160) || !digest(raw.contentHash) || !digest(raw.excerptHash)
    || typeof raw.text !== "string" || raw.text.length === 0 || raw.text.length > 4_000 || Buffer.byteLength(raw.text, "utf8") > 8_192
    || !positiveInteger(raw.originalChars) || !positiveInteger(raw.originalBytes) || typeof raw.partial !== "boolean"
    || raw.reference !== referenceFor(raw.turnId, raw.contentHash) || raw.excerptHash !== contentHashOf(raw.text)) return undefined;

  const bytes = Buffer.byteLength(raw.text, "utf8");
  if (raw.partial ? raw.originalChars <= raw.text.length || raw.originalBytes <= bytes
    : raw.originalChars !== raw.text.length || raw.originalBytes !== bytes || raw.contentHash !== contentHashOf(raw.text)) return undefined;

  return { turnId: raw.turnId, reference: raw.reference, contentHash: raw.contentHash, originalChars: raw.originalChars,
    originalBytes: raw.originalBytes, text: raw.text, excerptHash: raw.excerptHash, partial: raw.partial };
}

/** A bounded excerpt is an independent textual requirement, not a complete
 * specification or an observed expected value. Never fill omitted constraints. */
export function toolTaskTextRequirements(plan: { readonly trigger: { readonly runId: string; readonly evidenceRefs?: readonly string[] };
  readonly opportunity?: { readonly task?: ToolTaskText }; readonly centralResearchTask?: ToolCentralTaskText }): readonly
  { readonly ref: string; readonly kind: "user_requirement"; readonly text: string }[] {
  const original = decodeToolCentralTaskText(plan.centralResearchTask);
  if (original !== undefined && plan.trigger.evidenceRefs?.includes(original.ref)) {
    return [{ ref: original.ref, kind: "user_requirement",
      text: `Host-bound original user task; source=${original.originalRef}; fullTextHash=${original.contentHash}. `
        + "Use the stated task rules. Any cases derived from this text are synthesized. The text supplies no observed outcomes or execution authority.\n" + original.text }];
  }
  const task = decodeToolTaskText(plan.opportunity?.task);
  return task === undefined || task.turnId !== plan.trigger.runId ? [] : [{ ref: task.reference, kind: "user_requirement",
    text: `Host-bound original user task; partial=${task.partial}; fullTextHash=${task.contentHash}; originalChars=${task.originalChars}; originalBytes=${task.originalBytes}. `
      + "This is task text, not observed input/output or authority. Do not invent omitted requirements; defer if the visible task is not checkable.\n" + task.text }];
}

function referenceFor(turnId: string, contentHash: string): string { return `user-task:${contentHashOf([turnId, contentHash])}`; }

function digest(raw: unknown): raw is string { return typeof raw === "string" && /^[a-f0-9]{64}$/.test(raw); }

function positiveInteger(raw: unknown): raw is number { return typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0; }
