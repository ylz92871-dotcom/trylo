import type { CentralLearningIntentDraft, CentralRuntimeMaterial } from "../../learning/central/runtime/contracts.js";
import type { CentralRuntimeRead } from "../../learning/central/runtime/records.js";
import { CENTRAL_RUNTIME_LIMITS, isCentralRuntimeMaterial } from "../../learning/central/runtime/validation.js";
import { centralTextRelevance, centralTextTerms } from "../../learning/central/text-relevance.js";
import { canonicalJson, contentHashOf } from "../../learning/control/hash.js";
import type { TaskSourcePage } from "../learning-content/task-source-pages.js";
import { readSessionPublicTurnAddress } from "../learning-content/sources/session-public-turn.js";
import { centralResearchSourcePage } from "./research-intake-episode-sources.js";
import { centralBusinessSourceDirectory, type CentralBusinessSourceDirectory } from "./deliberation-business-sources.js";
import { centralArchivedPageNavigation } from "./deliberation-navigation.js";
import type { createCentralRuntimeStore } from "./runtime-store.js";
import { centralJudgmentControlRefs, isCentralJudgmentContextMaterial } from "../../learning/central/runtime/judgment.js";

/** Extra old context is bounded independently of the current source preview.
 * The existing final quote/packing still decides whether either body fits. */
const OLD_CONTEXT_CHARS = 2048;
const genericTerms = new Set("the and or for from with this that these those into only please task request requested input output file files json read write your you are was were have has been not do does its then than can could should would original source session workspace turn".split(" "));
// Match identifier boundaries across field spellings without changing the
// shared historical scorer or rewriting any source bytes.
function meaning(text: string): string {
  const fields = text.slice(0, 8192).replace(/_/gu, " ").replace(/([A-Z])([A-Z][a-z])/gu, "$1 $2");
  return [...centralTextTerms(fields)].filter(term => !genericTerms.has(term)).join(" ");
}

function bestMatch(queries: readonly string[], fields: readonly string[]): number {
  let score = 0;
  for (const query of queries) {
    for (const field of fields) {
      score = Math.max(score, centralTextRelevance(query, field));
      if (score === 1) return score;
    }
  }
  return score;
}

const pageRef = (ref: string) => /^central-source-page:[a-f0-9]{64}$/.test(ref);

function businessPage(material: CentralRuntimeMaterial, scope: string): TaskSourcePage | undefined {
  if (material.kind !== "source" || !pageRef(material.ref)) return undefined;

  // This optional recall must not revalidate unrelated board/domain pages.
  // Their normal readers may add provenance or use a compatible source scope.
  // Only an outer session-page claim enters the strict original-page validator.
  let header: unknown;

  try { header = JSON.parse(material.text); } catch { return undefined; } // Unknown objects confer no business eligibility.

  if (typeof header !== "object" || header === null || !("role" in header)
    || header.role !== "actual_source_fragment_not_full_source" || !("owner" in header) || header.owner !== "session") return undefined;

  const page = centralResearchSourcePage(material, scope);

  return page?.owner === "session" ? page : undefined;
}

function sessionOf(page: TaskSourcePage): string {
  return (readSessionPublicTurnAddress(page.ref) ?? readSessionPublicTurnAddress(page.originalRef))?.sessionId ?? page.coordinate.runId;
}

function bodyTexts(page: TaskSourcePage): readonly string[] {
  const collection = readSessionPublicTurnAddress(page.ref) ?? readSessionPublicTurnAddress(page.originalRef);
  if (collection === undefined) return [page.text];

  // A partial collection may end inside a row. Its JSON envelope is never a
  // semantic query; only a complete authored collection exposes row texts.
  if (page.start !== 0 || page.end !== page.totalChars || contentHashOf(page.text) !== collection.sourceHash) return [];

  let value: unknown;

  try { value = JSON.parse(page.text); } catch { throw new Error("central_runtime_comparison_source_invalid"); }

  if (typeof value !== "object" || value === null || !("header" in value) || !("records" in value)
    || typeof value.header !== "object" || value.header === null || !("role" in value.header)
    || value.header.role !== "source_owned_public_turn_collection_not_independent_evidence" || !Array.isArray(value.records)) {
    throw new Error("central_runtime_comparison_source_invalid");
  }

  return value.records.map((row: unknown) => {
    if (typeof row !== "object" || row === null || !("text" in row) || typeof row.text !== "string") {
      throw new Error("central_runtime_comparison_source_invalid");
    }
    return row.text;
  });
}

function directoriesOf(materials: readonly CentralRuntimeMaterial[]) {
  return materials.flatMap(material => {
    const directory = centralBusinessSourceDirectory(material);
    return directory === undefined ? [] : [directory];
  });
}

function textsFor(page: TaskSourcePage, directories: readonly CentralBusinessSourceDirectory[]) {
  const body = bodyTexts(page);
  if (body.length > 0) return body;

  const frozen = readSessionPublicTurnAddress(page.ref) ?? readSessionPublicTurnAddress(page.originalRef);
  if (frozen === undefined) return [];
  return directories.filter(row => row.sessionId === frozen.sessionId && row.turnId === frozen.turnId && row.through === frozen.through)
    .flatMap(row => row.taskPreview === undefined ? [] : [row.taskPreview.text]);
}

/** Navigate by already verified purpose metadata only. An ended row can still
 * exist after the purpose reopened, so its latest same-scope head must agree.
 * The goal ranks lookup addresses, never the returned source bodies. */
function* purposePages(cursor: CentralRuntimeRead, intent: CentralLearningIntentDraft | null,
  sources: ReadonlySet<string>, queries: readonly string[]) {
  const heads = new Map(cursor.history.purposeHeads?.map(row => [row.intentId, row]));
  const subject = intent === null ? undefined : canonicalJson(intent.subject);
  const terms = new Set(queries.flatMap(query => [...centralTextTerms(query)]));
  const ranked = cursor.history.endedIntents.flatMap(row => {
    const head = heads.get(row.intentId);
    if (head?.kind !== "ended" || head.scope !== cursor.state.scope || head.factRef !== row.factRef
      || head.goalState !== row.goalState || (row.goalState !== "answered" && row.goalState !== "open")
      || row.subject.plane === "user" || !row.sourceRefs?.some(pageRef)) return [];

    const direct = row.sourceRefs.some(ref => sources.has(ref)) || subject !== undefined && subject === canonicalJson(row.subject);
    // Do not re-score every live field against an unrelated goal.
    const goal = row.goal === undefined ? "" : meaning(row.goal);
    const score = goal.split(" ").some(term => terms.has(term)) ? bestMatch(queries, [goal]) : 0;
    return direct || score > 0 ? [{ direct, score, refs: row.sourceRefs }] : [];
  });

  ranked.sort((a, b) => Number(b.direct) - Number(a.direct) || b.score - a.score);
  for (const row of ranked) yield* row.refs;
}

/** Only called inside an already selected thought. Archive membership proves
 * known bytes, not past model delivery or reading. These original candidates
 * neither create source positions nor wake the owner or authorize a paid call. */
export async function recallCentralComparisonContext(input: {
  readonly cursor: CentralRuntimeRead;
  readonly materials: readonly CentralRuntimeMaterial[];
  readonly intent: CentralLearningIntentDraft | null;
  readonly store: Pick<ReturnType<typeof createCentralRuntimeStore>, "lookupMany">;
  /** Reuse the driver's already verified Board prefix; archive lookup adds no new owner. */
  readonly projectMaterials?: (materials: readonly CentralRuntimeMaterial[]) => readonly CentralRuntimeMaterial[];
}): Promise<readonly CentralRuntimeMaterial[]> {
  const { cursor } = input, scope = cursor.state.scope;
  const currentJudgments = centralJudgmentControlRefs([...input.materials, ...cursor.state.materials]);
  const current = input.materials.flatMap(material => {
    if (isCentralJudgmentContextMaterial(material, currentJudgments)) return [];
    const page = businessPage(material, scope);
    return page === undefined ? [] : [{ material, page }];
  });
  const intent = input.intent?.continuation.kind === "ended" ? null : input.intent;
  if (current.length === 0 && intent === null) return [];

  const recent = [...cursor.state.completed].reverse().filter(row => row.operation.kind === "think" && row.outcome === "returned");
  const direct = intent === null ? [] : [...intent.sourceRefs, ...(intent.derivation?.parentRefs ?? []),
    ...intent.knowledge.flatMap(row => row.sourceRefs)];
  const existing = new Set([...input.materials, ...cursor.state.materials].map(row => row.ref));
  const archived = new Map(cursor.history.materials.map(row => [row.ref, row]));
  const visibleDirectories = directoriesOf([...input.materials, ...cursor.state.materials]);
  const queryTerms = (directories: readonly CentralBusinessSourceDirectory[]) =>
    [...current.flatMap(row => textsFor(row.page, directories)), ...(intent === null ? [] : [intent.goal,
      ...intent.conditions, ...intent.residual, intent.commitment.purpose])].map(meaning).filter(Boolean);

  // A failed or interrupted thought does not make known original bytes
  // ineligible for comparison. Recall still requires current semantic relevance.
  const available = (ref: string) => pageRef(ref) && !existing.has(ref) && archived.has(ref);
  const candidatesByRef = new Set([...direct, ...recent.flatMap(row => row.operation.sourceRefs), ...[...archived.keys()].reverse()]);
  const pages = [...candidatesByRef].filter(available);
  if (pages.length === 0) return [];

  const limit = CENTRAL_RUNTIME_LIMITS.materials;
  const ordinary = new Set(pages.slice(0, limit));
  let refs = [...ordinary];
  if (pages.length > limit && cursor.history.endedIntents.length > 0) {
    const sources = new Set([...direct, ...current.flatMap(row => [row.material.ref, row.page.originalRef])]);
    const selected = new Set(direct.filter(available));
    if (selected.size < limit) {
      for (const ref of purposePages(cursor, intent, sources, queryTerms(visibleDirectories))) {
        if (available(ref)) selected.add(ref);
        if (selected.size === limit) break;
      }
      refs = [...new Set([...selected, ...ordinary])].slice(0, limit);
    }
  }

  // Directory previews can guide recall of a partial turn collection, but are
  // never substituted for its unread rows or used as source-body evidence.
  const catalogRefs = [...cursor.history.materials].reverse().filter(row => row.ref.startsWith("central-business-catalog:")
    && !existing.has(row.ref)).slice(0, Math.max(0, CENTRAL_RUNTIME_LIMITS.materials - refs.length));
  const queries = [...refs.map(ref => ({ kind: "material" as const, ref, factRef: archived.get(ref)!.factRef })),
    ...catalogRefs.map(row => ({ kind: "material" as const, ref: row.ref, factRef: row.factRef }))];
  const found = await input.store.lookupMany(scope, queries);
  if (found.length !== queries.length) throw new Error("central_runtime_source_missing");

  const originals = found.map((row, index) => {
    const query = queries[index]!;
    if (row.status !== "found" || row.factRef !== query.factRef || !isCentralRuntimeMaterial(row.value)
      || row.value.ref !== query.ref) throw new Error("central_runtime_source_missing");
    return row.value;
  });
  const projected = input.projectMaterials?.(originals) ?? originals;
  const judgmentRefs = centralJudgmentControlRefs([...input.materials, ...cursor.state.materials, ...projected]);
  const directories = [...visibleDirectories, ...directoriesOf(projected)];
  const queriesText = queryTerms(directories);
  if (queriesText.length === 0) return [];

  const currentSessions = new Set(current.map(row => sessionOf(row.page)));
  const candidates = originals.slice(0, refs.length).flatMap((material, order) => {
    if (isCentralJudgmentContextMaterial(material, judgmentRefs)) return [];
    const page = businessPage(material, scope);
    if (page === undefined) return [];
    const score = bestMatch(queriesText, textsFor(page, directories).map(meaning).filter(Boolean));
    if (score === 0 && (!ordinary.has(material.ref) || !currentSessions.has(sessionOf(page)))) return [];
    return [{ material, score, order }];
  }).sort((a, b) => b.score - a.score || a.order - b.order);
  // Preserve space for comparable bodies first. Only a positive match can
  // offer an oversized page as unread navigation. Session alone is a fallback.
  const matches = candidates.filter(row => row.score > 0);
  const selected: CentralRuntimeMaterial[] = [];
  let remaining = OLD_CONTEXT_CHARS;
  const offer = (material: CentralRuntimeMaterial) => {
    if (material.text.length > remaining || existing.has(material.ref)) return;
    selected.push(material);
    remaining -= material.text.length;
  };

  for (const { material } of matches.length > 0 ? matches : candidates) offer(material);
  for (const { material } of matches) {
    if (material.text.length > OLD_CONTEXT_CHARS) offer(centralArchivedPageNavigation(material));
  }

  return selected;
}
