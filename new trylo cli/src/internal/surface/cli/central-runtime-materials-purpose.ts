import type { CentralLearningIntentDraft, CentralRuntimeMaterial } from "../../learning/central/runtime/contracts.js";
import { centralTextTerms } from "../../learning/central/text-relevance.js";
import { canonicalJson, contentHashOf } from "../../learning/control/hash.js";
import type { BusinessPageSpan } from "../../integration/central-learning/runtime-business-source-frontier.js";
import { centralMaterialPageRef } from "../../integration/central-learning/deliberation-material.js";
import { readSessionPublicTurnAddress } from "../../integration/learning-content/sources/session-public-turn.js";
import { readSessionContentAddress, sessionContentAddress } from "../../integration/learning-content/sources/session-address.js";
import { sessionContentRecordView } from "../../integration/learning-content/sources/session-decode.js";
import { CENTRAL_LEARNING_CONTROL_TOOLS } from "./central-learning-sources.js";
import type { Journal, Reconsider, RuntimeSessionMaterialsOptions, SourceQuery } from "./central-runtime-session-projection.js";

type Purpose = NonNullable<SourceQuery["purposes"]>[number];
type Question = Purpose & { readonly residual: readonly string[] };

export function unresolvedQuestions(purposes: readonly Purpose[], intents: readonly CentralLearningIntentDraft[]): Question[] {
  return purposes.flatMap(purpose => {
    const intent = intents.find(row => purpose.sourceRefs.includes(row.intentId)
      && canonicalJson(row.subject) === canonicalJson(purpose.subject));
    if (intent?.continuation.kind === "ended" || intent !== undefined && intent.goal !== purpose.purpose) return [];
    return [{ ...purpose, residual: intent?.residual ?? [] }];
  });
}

type Anchor = { readonly journal: Journal; readonly turnId: string | undefined; readonly through: number; readonly purpose: Question };
type Candidate = { readonly address: string; readonly seen: boolean; readonly score: number; readonly late: boolean };
type Read = (ref: string, maximum: number) => Promise<CentralRuntimeMaterial | undefined>;

function covered(spans: readonly BusinessPageSpan[], start: number, end: number): boolean {
  let cursor = start;
  for (const span of [...spans].sort((a, b) => a.start - b.start)) {
    if (span.start > cursor) break;
    cursor = Math.max(cursor, span.end);
  }
  return cursor >= end;
}

const terms = (value: string) => centralTextTerms(value.replace(/_/gu, " "));
const generic = new Set("the and that this which for with from what where how when was were are have has not into source".split(" "));

// Overlapping public-text windows keep a match near a boundary in context.
// Rank before removing deliveries: a repeated wake cannot walk down the tail.
function bestWindow(text: string, wanted: ReadonlySet<string>, residual: ReadonlySet<string>) {
  let score = 0, start = 0;
  for (let offset = 0; offset < text.length; offset += 256) {
    const available = terms(text.slice(offset, offset + 512));
    let common = 0;
    for (const term of available) {
      if (generic.has(term)) continue;
      if (wanted.has(term)) common++;
      if (residual.has(term)) common += 2;
    }
    // Prefer a later, separate qualification to an equally strong opening.
    // Keep the leading context when adjacent windows cover the same match.
    if (common > score || common > 0 && common === score && offset >= start + 512) {
      score = common;
      start = offset;
    }
  }
  if (start > 0 && /[\uDC00-\uDFFF]/u.test(text[start]!)) start--;
  return { score, start };
}

function candidates(anchor: Anchor, options: RuntimeSessionMaterialsOptions, spans: readonly BusinessPageSpan[]) {
  const { journal, purpose, through, turnId } = anchor;
  const wanted = terms(purpose.purpose ?? "");
  const residual = new Set(purpose.residual.flatMap(value => [...terms(value)]));
  const eligible = new Set(journal.turns.map(turn => turn.turnId));
  const best = new Map<string, Candidate>();
  if (wanted.size === 0 && residual.size === 0) return [];

  for (const locator of journal.locators) {
    const row = journal.view.records[locator.journalSequence]!;
    const late = row.sequence > through;
    if (row.turnId === undefined || !eligible.has(row.turnId)) continue;
    const human = row.type === "turn_input" || row.type === "transcript_item" && row.payload.kind === "user";
    if (row.turnId !== turnId && !(late && human)) continue;
    if (!human && !(row.type === "transcript_item" && (row.payload.kind === "assistant_text" || row.payload.kind === "tool_result"))) continue;

    const view = sessionContentRecordView(row, options.ctx.cwd, options.secrets, CENTRAL_LEARNING_CONTROL_TOOLS, locator.publicText);
    if (view === undefined) continue;
    const { text, origin, ref } = view.record;
    const match = bestWindow(text, wanted, residual);
    if (!match.score) continue;

    const key = late ? "later-" + origin : origin;
    const prior = best.get(key);
    if (prior && (!late || !human) && prior.score > match.score) continue;
    const address = sessionContentAddress({ sessionId: journal.sessionId, journalSequence: row.sequence });
    const hash = contentHashOf(text);
    const shown = spans.filter(span => span.originalRef === ref && span.sourceHash === hash);
    const seen = covered(shown, match.start, Math.min(text.length, match.start + 512));
    best.set(key, { score: match.score, late, seen, address: centralMaterialPageRef(address, match.start) });
  }

  return [...best.values()].filter(row => !row.seen).sort((a, b) => Number(b.late) - Number(a.late) || b.score - a.score);
}

/** Resolve only purpose-owned deliveries. Verify a frozen prefix even after
 * newer rows have changed the current turn notice. Never trust a page label. */
async function anchors(questions: readonly Question[], spans: readonly BusinessPageSpan[], journals: readonly Journal[],
  verify: (ref: string, hash: string) => Promise<boolean>) {
  const result: Anchor[] = [];
  const verified = new Map<string, boolean>();
  const matches = async (ref: string, hash: string) => {
    const key = canonicalJson([ref, hash]);
    const previous = verified.get(key);
    if (previous !== undefined) return previous;
    const valid = await verify(ref, hash);
    verified.set(key, valid);
    return valid;
  };
  for (const purpose of questions) {
    if (!purpose.purpose?.trim()) continue;
    const selected = new Set(purpose.sourceRefs);
    const checked = new Set<string>();
    for (const span of spans) {
      if (!selected.has(span.materialRef) && !selected.has(span.originalRef) && !selected.has(span.ref)) continue;
      if (checked.has(span.originalRef)) continue;
      const frozen = readSessionPublicTurnAddress(span.originalRef);
      const address = frozen ?? readSessionContentAddress(span.ref);
      const journal = journals.find(item => item.sessionId === address?.sessionId);
      if (!journal || !address) continue;

      if (frozen) {
        if (!journal.turns.some(turn => turn.turnId === frozen.turnId) || !await matches(span.originalRef, span.sourceHash)) continue;
        const complete = covered(spans.filter(row => row.originalRef === span.originalRef), 0, span.totalChars);
        result.push({ purpose, journal, turnId: complete ? undefined : frozen.turnId, through: frozen.through });
      } else if ("journalSequence" in address && address.journalSequence !== undefined) {
        const row = journal.view.records[address.journalSequence];
        if (!row?.turnId || !journal.turns.some(turn => turn.turnId === row.turnId)) continue;
        const locator = journal.locators.find(entry => entry.journalSequence === row.sequence);
        if (!locator || !await matches(span.ref, span.sourceHash)) continue;
        result.push({ purpose, journal, turnId: row.turnId, through: row.sequence });
      } else continue;
      checked.add(span.originalRef);
    }
  }
  return result;
}

export type PurposePageInput = {
  readonly questions: readonly Question[];
  readonly spans: readonly BusinessPageSpan[];
  readonly read: Read;
  readonly pageChars: number;
  readonly totalChars: number;
};

export async function purposePages(input: PurposePageInput & {
  readonly knownRefs: readonly string[]; readonly journals: readonly Journal[];
  readonly options: RuntimeSessionMaterialsOptions; readonly verify: (ref: string, hash: string) => Promise<boolean>;
}) {
  const { questions, spans, journals, options, verify, read } = input;
  const groups = await anchors(questions, spans, journals, verify);
  const selected = new Map<string, CentralRuntimeMaterial>();
  const excluded = new Set<string>();
  const reviews = new Map<string, { subject: Purpose["subject"]; refs: Set<string> }>();
  const known = new Set(input.knownRefs);
  let remaining = input.totalChars;

  for (const group of groups) {
    const subject = group.purpose.subject, key = canonicalJson(subject);
    const review = reviews.get(key) ?? { subject, refs: new Set<string>() };
    for (const candidate of candidates(group, options, spans)) {
      // One immutable journal prefix, one page size and a decreasing allowance.
      // Other questions can share a selected page but cannot revive an exclusion.
      if (excluded.has(candidate.address)) continue;
      let page = selected.get(candidate.address);
      if (!page) {
        page = await read(candidate.address, input.pageChars);
        if (!page || known.has(page.ref) || page.text.length > remaining) {
          excluded.add(candidate.address);
          continue;
        }
        selected.set(candidate.address, page);
        remaining -= page.text.length;
      }
      review.refs.add(page.ref);
    }
    if (review.refs.size) reviews.set(key, review);
  }

  const changes: Reconsider = [...reviews.values()].map(({ subject, refs }) => ({ subject, sourceRefs: [...refs],
    reason: "Check the original fragments against this open question. Keep it open if provenance or conflicting claims remain unresolved." }));
  return { materials: [...selected.values()], changes };
}
