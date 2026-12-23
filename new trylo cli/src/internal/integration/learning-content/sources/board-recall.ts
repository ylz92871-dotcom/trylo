import type { ContentRecallCandidate } from "./board-contract.js";
import { normalized, taskContext, unresolvedClaims, type ReferenceFields } from "./task-match.js";

export interface RecallEntry {
  readonly description: ContentRecallCandidate;
  readonly fields?: ReferenceFields;
}

/** Conditions have their own index, independent of catalog previews and source length. */
export function taskRecall(entries: readonly RecallEntry[], purpose: string, mode: "local" | "semantic") {
  const task = normalized(purpose), { positive, assess, missingRestriction } = taskContext(task);
  const terms = recallTerms(task), contextTerms = task === positive ? terms : recallTerms(positive);
  const skipped = new Map<string, string>();
  const scored = entries.flatMap(({ description, fields }) => {
    const view = fields ?? { claims: [description.description], conditions: [] };
    const { reason, conditions: parts } = assess(view);
    if (reason) {
      skipped.set(description.id, reason);
      return [];
    }
    const purposes = parts.map(part => part.purpose);
    if (mode === "local" && parts.some(({ purpose, bindings }) => missingRestriction(purpose) || missingLabel(purpose, positive)
      || (bindings.size > 0 && purpose.length > 0 && overlap(contextTerms, [purpose]).size === 0))) {
      skipped.set(description.id, "purpose_unknown");
      return [];
    }
    // Matching a region or a format alone says nothing about the requested operation.
    const scopeHits = overlap(contextTerms, purposes), claimHits = overlap(terms, view.claims);
    if (mode === "local" && !scopeHits.size && !claimHits.size) {
      skipped.set(description.id, "no_overlap");
      return [];
    }
    if (mode === "local" && !parts.some(part => part.bindings.size > 0)
      && incidentalPair(scopeHits, claimHits, [...purposes, ...view.claims])) {
      skipped.set(description.id, "weak_overlap");
      return [];
    }
    const conditions = scopeHits.size, matches = claimHits.size;
    return [{ description, id: description.id, claims: view.claims, conditions, matches, supported: Number(view.verification === "supported") }];
  });
  for (const id of unresolvedClaims(scored)) skipped.set(id, "unresolved_conflict");
  scored.sort((a, b) => b.conditions - a.conditions || b.matches - a.matches || b.supported - a.supported
    || b.description.sequence - a.description.sequence || a.description.id.localeCompare(b.description.id));
  return { ranked: scored.filter(row => !skipped.has(row.id)).map(row => row.description), skipped };
}

const filler = new Set("the an to of in for it and or this that is are as with from on by at do not no please 请帮 帮我 一个 这个 需要 不要".split(" "));

function missingLabel(field: string, positive: string): boolean {
  // A plain list of scope tags is conjunctive. Commas, examples in parentheses,
  // explanations and citations are prose, not a list of mandatory exact phrases.
  if (!/^\p{Script=Han}+(?: +\p{Script=Han}+)+$/u.test(field)) return false;
  return field.split(" ").some(label => !filler.has(label) && !positive.includes(label));
}

// A single Han bigram generated inside a longer sentence is weak evidence. Retain
// a complete two-character label or action if that is all the author supplied.
function incidentalPair(scope: ReadonlySet<string>, claims: ReadonlySet<string>, fields: readonly string[]): boolean {
  if (scope.size > 1 || claims.size > 1) return false;
  const hits = new Set([...scope, ...claims]);
  const [term] = hits;
  return hits.size === 1 && term !== undefined && /^\p{Script=Han}{2}$/u.test(term) && !fields.some(field => normalized(field) === term);
}

function overlap(terms: ReadonlySet<string>, fields: readonly string[]): ReadonlySet<string> {
  const hits = new Set<string>();
  for (const field of fields) {
    for (const term of recallTerms(normalized(field))) if (!filler.has(term) && terms.has(term)) hits.add(term);
  }
  return hits;
}

/** Cheap candidate recall only; shared words never establish that two questions are the same. */
export function rankContentRecall(candidates: readonly ContentRecallCandidate[], taskPurpose: string): readonly ContentRecallCandidate[] {
  const terms = recallTerms(taskPurpose.slice(0, 8192)), score = (candidate: ContentRecallCandidate): number => {
    const available = recallTerms(candidate.description.slice(0, 8192));
    return [...terms].reduce((sum, term) => sum + (available.has(term) ? 1 : 0), 0);
  };
  const scores = new Map(candidates.map(candidate => [candidate.id, score(candidate)]));

  return [...candidates].sort((a, b) => (scores.get(b.id) ?? 0) - (scores.get(a.id) ?? 0)
    || Number(b.active) - Number(a.active) || b.sequence - a.sequence || a.id.localeCompare(b.id));
}

function recallTerms(text: string): ReadonlySet<string> {
  const normalized = text.toLowerCase(), terms = new Set<string>();
  for (const [term] of normalized.matchAll(/[\p{L}\p{N}_]{2,}/gu)) terms.add(term);
  for (const [run] of normalized.matchAll(/\p{Script=Han}{2,}/gu)) {
    for (let index = 0; index + 1 < run.length; index++) terms.add(run.slice(index, index + 2));
  }
  return terms;
}
