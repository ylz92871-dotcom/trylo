import type { MethodLedger, VariantRecord } from "./contracts.js";
import { contrastHints } from "./hint-contrast.js";

/** Net accounting evidence. Exposures and self-reports never change it. */
export function scoreOf(ledger: MethodLedger): number {
  return ledger.supports - ledger.counterexamples;
}

/** Compare already applicable versions. An exposure is not a vote. Reported
 * help can break a tie, but a missing report is never a counterexample. */
export function compareEvidence(a: VariantRecord, b: VariantRecord): number {
  const left = a.ledger;
  const right = b.ledger;
  return scoreOf(right) - scoreOf(left) || left.counterexamples - right.counterexamples ||
    Number((right.helpedCount ?? 0) > 0) - Number((left.helpedCount ?? 0) > 0);
}

/** An explicit condition beats an unrestricted fallback only when actually
 * observed. The caller has already ruled out mismatching families and hooks. */
function currentFit(item: VariantRecord): number {
  const scope = item.card.appliesWhen;
  return Number(Boolean(scope.labels?.length)) + Number(scope.failureFamily !== undefined);
}

function independentNote(item: VariantRecord): boolean {
  const scope = item.card.appliesWhen;
  return !scope.tools?.length && !scope.labels?.length && !scope.failureFamily &&
    !item.card.lineage.parentVersionId && !item.ledger.counterexamples;
}

/** Only revisit an active, previously supported alternative after a newer
 * challenger also failed. One more fielded task than accounted outcomes
 * exhausts this fallback. An exposure never counts as a positive or a loss. */
function previousAlternative(peers: readonly VariantRecord[]): readonly VariantRecord[] {
  const lastFailure = Math.max(...peers.map(({ ledger }) =>
    (ledger.accountRun ?? 0) < 0 ? ledger.lastAccountSeq ?? 0 : 0));
  const candidates = peers.filter(({ ledger }) => ledger.accountRun === -1 &&
    ledger.supports > 0 && scoreOf(ledger) >= 0 && ledger.lastAccountSeq !== undefined &&
    ledger.lastAccountSeq < lastFailure);
  if (candidates.length !== 1) return peers;

  const { ledger } = candidates[0]!;
  return ledger.uses <= ledger.supports + ledger.counterexamples ? candidates : peers;
}

/** Once an alternative has been challenged, prefer a currently supported
 * version over its historical totals. Only the Board supplies cross-version
 * order. Local adapters without it keep the cumulative tie-break. */
function supportedPeers(peers: readonly VariantRecord[]): readonly VariantRecord[] {
  if (!peers.some(item => item.ledger.counterexamples > 0)) return peers;
  const supported = peers.filter(item => (item.ledger.accountRun ?? 0) > 0);
  if (supported.length === 0) return previousAlternative(peers);
  if (supported.some(item => item.ledger.lastAccountSeq === undefined)) return supported;

  const latest = Math.max(...supported.map(item => item.ledger.lastAccountSeq!));
  return supported.filter(item => item.ledger.lastAccountSeq === latest);
}

function contenders(group: readonly VariantRecord[], cue: string): readonly VariantRecord[] {
  const fit = Math.max(...group.map(currentFit));
  const applicable = group.filter(item => currentFit(item) === fit);
  const { excluded, preferred } = contrastHints(applicable, cue);
  if (applicable.every(independentNote)) return applicable.filter(item => !excluded.has(item));
  if (preferred) return [preferred];
  return basedOnHistory(applicable).filter(item => !excluded.has(item));
}

function basedOnHistory(applicable: readonly VariantRecord[]): readonly VariantRecord[] {
  const peers = supportedPeers(applicable);
  if (peers.length === 1) return peers;

  const [best, second] = [...peers].sort(compareEvidence);
  if (!best || !second || compareEvidence(best, second) === 0) return [];
  if (scoreOf(best.ledger) > 0) return [best];
  if (best.ledger.counterexamples) return [];

  // A unique alternative can replace a challenged version. If different
  // versions have already failed under indistinguishable facts, another
  // untested variant needs support or a distinguishing condition.
  const challenged = peers.filter(item => item.ledger.counterexamples > 0);
  return challenged.length > 1 ? [] : [best];
}

/** Resolve alternatives before packing so a rejected sibling cannot re-enter
 * through slot B. Keep the archive and its order intact for later requests. */
export function slotCandidates(eligible: readonly VariantRecord[], cue = ""): readonly VariantRecord[] {
  const groups = new Map<string, VariantRecord[]>();
  for (const item of eligible) {
    const group = groups.get(item.nicheId) ?? [];
    group.push(item);
    groups.set(item.nicheId, group);
  }
  return [...groups.values()].flatMap(group => contenders(group, cue));
}
