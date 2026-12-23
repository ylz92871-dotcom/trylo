import { shortId } from "../../../../domains/shared/hash.js";
import { canonicalCardJson, DEFAULT_METHOD_GRANT } from "../domain/contracts.js";
import { bounded } from "../domain/experience-facts.js";
import { archived, effectivePredicate, hasScopeHistory, projectMaturity, scopeEnabled, scopesOf,
  type ScopeFact, type MaturityProjection } from "../domain/experience-state.js";
import { matchesScope, scopePosteriorOf, scopePredicateKey, unresolvedScopeConditions, type ScopePredicate } from "../domain/scope-learning.js";
import { slotCandidates } from "../domain/slot-evidence.js";
import { contrastHints } from "../domain/hint-contrast.js";
import { renderExperience } from "../domain/experience-render.js";
import { rankScopesForCue } from "../domain/scope-retrieval.js";
import { deliveryRange, renewedRead, sourceHasException } from "../domain/research-range.js";
import { isMethodProactiveReadToolList, sourceNeedsDeliberateTrial, sourceTrialPolicy } from "../domain/source-trial-policy.js";
import { compilationBlockFor, renderCompilationBlock } from "../domain/compilation-block.js";
import { MAX_SCOPE_CAPTION_CHARS, scopeCaption } from "../domain/scope-description.js";
import { adoptionWindowClosed } from "../domain/adoption-window.js";
import type { ExperienceContext, ExperienceConditionRequest, ExperienceSelection, ExperienceSourceTrial } from "../experience-port.js";
import { methodMessage, type FieldedHint, type MethodSlotDelivery } from "../port.js";
import type { ExperienceView } from "./experience-runtime.js";
import { isCentralResearchMethodOrigin, methodOriginTaskId } from "../domain/research-origin.js";

/** Pure task-context selection and bounded presentation. Runtime bindings,
 * persistence and request delivery remain with experience-runtime. */
export const ADOPTION_INSTRUCTION = "\n[method adoption] 本机会尚未记录采用/偏离。业务工具执行前，先调用method_context(operation=adopt)，versionId与scopeId使用context返回的真实ID，reason写实际采用原因；不适用则deviate。完成实际执行后，回答末尾按本槽m引用报告helped true/false；未知或未采用不报告。";

type TrialPresentation = "explicit" | "proactive_read";

export function selectedDelivery(source: ExperienceView, selected: readonly ExperienceSelection[], context: ExperienceContext,
  requestBoundarySequence?: number, availableChars = DEFAULT_METHOD_GRANT.slotChars): MethodSlotDelivery {
  const available = availableForDelivery(source, selected, context.taskId);
  if (available.length === 0) return { message: { role: "system", content: selected.length > 0 ?
    "[method context] 本父任务已结算业务但未预先采用，采用窗口已关闭。正常继续，不补adopt或方法帮助反馈；仍可记录deviate/block。" :
    "[method context] 无匹配经验；正常分析。新子任务或关键条件改变时，探索前先调用method_context更新情境。" }, receipts: [] };

  const contextKey = canonicalCardJson(context);
  const firstPending = available.findIndex(item => !source.facts.some(fact => fact.kind === "decision" &&
    fact.versionId === item.versionId && fact.decision.scopeId === item.scopeId &&
    fact.decision.compilationId === (item.stable ? item.compilationId : undefined) && canonicalCardJson(fact.context) === contextKey));

  const fielded = available.map((item, index) => fieldedHint(source.variants.find(variant => variant.versionId === item.versionId)!.proposalId,
    item, context, index, requestBoundarySequence));

  // Trim only whole trailing entries, keeping the same refs and instructions
  // for the remaining prefix. The Board diagnoses a first item that cannot fit.
  const render = (count: number): MethodSlotDelivery => {
    const delivery = methodMessage({ fielded: fielded.slice(0, count), intent: false, vocabulary: { known: [], pending: [] } })!;
    if (firstPending < 0 || firstPending >= count) return delivery;
    return { ...delivery, message: { role: "system", content: delivery.message.content + ADOPTION_INSTRUCTION } };
  };
  let delivery = render(fielded.length);
  for (let count = fielded.length - 1; count > 0 && delivery.message.content.length > availableChars; count--) {
    delivery = render(count);
  }
  return delivery;
}

/** A reserved report can assess a real execution without reopening this task's planning or tools. */
export function feedbackOnlyDelivery(source: ExperienceView, selected: readonly ExperienceSelection[], context: ExperienceContext,
  requestBoundarySequence?: number): MethodSlotDelivery | undefined {
  const contextKey = canonicalCardJson(context);
  const executed = new Set(source.facts.flatMap(fact => fact.kind === "execution" ? [fact.trace.exposureId] : []));
  const fielded = availableForDelivery(source, selected, context.taskId).flatMap((item, index) => {
    const variant = source.variants.find(candidate => candidate.versionId === item.versionId);
    const previous = source.fieldings?.find(row => row.exposureId !== undefined && executed.has(row.exposureId)
      && row.versionId === item.versionId && row.turnId === context.taskId && row.scope === item.scopeId
      && row.binding !== undefined && row.binding.compilationId === (item.stable ? item.compilationId : undefined)
      && canonicalCardJson(row.binding.context) === contextKey);
    return previous === undefined || variant === undefined ? []
      : [fieldedHint(variant.proposalId, item, context, index, requestBoundarySequence, variant.card.hint)];
  });

  return methodMessage({ fielded, feedbackOnly: true, intent: false, vocabulary: { known: [], pending: [] } });
}

function availableForDelivery(source: ExperienceView, selected: readonly ExperienceSelection[], taskId: string) {
  return selected.filter(item => !item.adoptionWindowClosed && !adoptionWindowClosed(source.facts,
    { versionId: item.versionId, taskId, ...(item.stable ? { compilationId: item.compilationId } : {}) }));
}

function fieldedHint(proposalId: string, item: ExperienceSelection, context: ExperienceContext, index: number,
  requestBoundarySequence?: number, hint = item.compact): FieldedHint {
  return { receipt: { ref: `m${index + 1}`, versionId: item.versionId,
    proposalId,
    nicheId: item.scopeId, binding: { context: { ...context, features: { ...context.features } },
      ...(requestBoundarySequence === undefined ? {} : { requestBoundarySequence }),
      ...(item.stable ? { compilationId: item.compilationId } : {}) } }, hint };
}

export function hookInstructions(catalog: string): string {
  return "[method context hook] 新任务、子任务或关键条件改变时，探索前调用method_context(operation=context)，" +
    "用situation、opportunityId及features说明目标产物、输入类型、约束和前提。以当前指令为准，按all和exclude的feature填实际值，未知不猜。文件同名不代表契约相同。" +
    "稳定匹配为默认起点。见方法槽后、业务执行前adopt，偏离用deviate说明。受阻立即block并恢复正常分析。" +
    "未见方法槽则正常分析，不补报采用。同一机会沿用绑定，普通工具结果无需重查。" +
    "只读研究建议未验证，仅供本次试用。sourceTrialRequired须显式trial，可用trial:{versionId,scopeId}试用原方法。" +
    "需要原方法/例外时expand。反馈只报实际帮助，未知不要猜。\n" + catalog;
}

export function contextCatalog(source: ExperienceView, toolNames?: readonly string[], cue = "", taskId?: string,
  availableChars = DEFAULT_METHOD_GRANT.slotChars): string {
  const header = hookInstructions("").length;
  const limit = DEFAULT_METHOD_GRANT.slotChars - header;
  const lines: string[] = [];
  let used = 0;
  const maturity = projectMaturity(source);
  const ranked = [...rankScopesForCue(source, usableScopes(source, toolNames), cue, maturity)];
  const learnedVersions = new Set(source.variants.filter(item => taskId !== undefined
    && methodOriginTaskId(item.card.lineage.createdFrom) === taskId).map(item => item.versionId));
  const learnedHere = (scope: ScopeFact) => learnedVersions.has(scope.versionId);

  ranked.sort((a, b) => Number(learnedHere(b)) - Number(learnedHere(a)) || (learnedHere(a) && learnedHere(b) ? b.sequence - a.sequence : 0));

  for (const scope of ranked.slice(0, 24)) {
    const mature = maturity(scope.hypothesis);
    const range = deliveryRange(source, scope.hypothesis, mature);
    // A stable index describes applicability, never re-injects its original method.
    const proactive = allowsProactiveReadTrial(source, scope, toolNames);
    const unresolved = range.contrast?.status === "unresolved" && !(proactive && renewedRead(source, scope.hypothesis));
    const identity = { versionId: scope.versionId, scopeId: scope.hypothesis.scopeId,
      condition: scopeCaption(mature?.review.compact?.when ?? scope.description, MAX_SCOPE_CAPTION_CHARS),
      ...(unresolved || dormant(source, scope) ? { sourceTrialRequired: true }
        : proactive ? { proactiveReadTrial: true }
        : sourceTrialPolicy(source, scope.hypothesis) !== "ordinary" ? { sourceTrialRequired: true } : {}) };
    const complete = JSON.stringify({ ...identity, predicate: range.predicate });
    // Oversize predicates remain discoverable. context() will return their
    // exact missing facts; no partial predicate is shown as a complete scope.
    const line = complete.length + 1 <= limit ? complete : JSON.stringify({ ...identity, predicateDeferred: true });
    if (used + line.length + 1 > limit) continue;
    // Never truncate JSON or let a shorter, less relevant condition replace
    // the first entry. The outer slot gate checks the final message length.
    if (lines.length > 0 && header + used + line.length > availableChars) break;

    lines.push(line);
    used += line.length + 1;
  }

  return lines.join("\n");
}

export function selectExperiences(source: ExperienceView, context: ExperienceContext, disabled: ReadonlySet<string>, toolNames?: readonly string[],
  trial?: ExperienceSourceTrial): readonly ExperienceSelection[] {
  return planExperiences(source, context, disabled, toolNames, trial).selected;
}

export function planExperiences(source: ExperienceView, context: ExperienceContext, disabled: ReadonlySet<string>,
  toolNames?: readonly string[], trial?: ExperienceSourceTrial, cue = "") {
  const overhead = methodMessage({ fielded: [{ receipt: { ref: "m1", versionId: "", proposalId: "", nicheId: "" }, hint: "" }],
    intent: false, vocabulary: { known: [], pending: [] } })!.message.content.length;
  const maxTextChars = DEFAULT_METHOD_GRANT.slotChars - overhead - ADOPTION_INSTRUCTION.length - 8;
  const maturity = projectMaturity(source);
  const matches = matchingScopes(source, context, maturity, { disabled, toolNames, trial, cue });
  const candidates = matches.flatMap(({ scope, predicate }) => {
    const presentation = trial !== undefined ? "explicit" : allowsProactiveReadTrial(source, scope, toolNames) ? "proactive_read" : undefined;
    const item = selectionForScope(source, scope, context, maturity, presentation, maxTextChars);
    // Repeated exclusions on a single feature do not make a method more specific.
    const specificity = new Set([...predicate.all, ...predicate.exclude].map(literal => literal.feature)).size;
    return item === undefined ? [] : [{ item, specificity, hypothesisId: scope.hypothesis.id }];
  });
  // Posterior weights update online even when no review call is made. They rank
  // hypotheses for one method, never manufacture reliability across versions.
  const weights = new Map<string, number>();

  for (const versionId of new Set(candidates.map(candidate => candidate.item.versionId))) {
    const updated = scopePosteriorOf(scopesOf(source, versionId).map(item => item.hypothesis), source.observations);
    for (const item of updated.hypotheses) weights.set(item.hypothesisId, item.posteriorWeight);
  }

  candidates.sort(({ item: a, specificity: aFacts, hypothesisId: aId }, { item: b, specificity: bFacts, hypothesisId: bId }) =>
    Number(a.adoptionWindowClosed ?? false) - Number(b.adoptionWindowClosed ?? false) ||
    Number(b.stable) - Number(a.stable) ||
    Number(a.proactiveReadTrial === true) - Number(b.proactiveReadTrial === true) ||
    (b.sourceVersionIds?.length ?? 1) - (a.sourceVersionIds?.length ?? 1) ||
    bFacts - aFacts || (weights.get(bId) ?? 0) - (weights.get(aId) ?? 0));
  // Charge the complete delivered message, including identity/header/feedback
  // instructions. The old card-only budget cannot hide an unbounded catalog.
  let chars = overhead + ADOPTION_INSTRUCTION.length;
  const seen = new Set<string>();

  let omittedByBudget = 0;
  const selected = candidates.map(candidate => candidate.item).filter(item => {
    const sources = item.sourceVersionIds ?? [item.versionId];
    if (sources.some(id => seen.has(id))) return false;
    if (chars + item.compact.length + 8 > DEFAULT_METHOD_GRANT.slotChars ||
      seen.size >= DEFAULT_METHOD_GRANT.slotCards || !bounded(item.compact, 1600)) {
      omittedByBudget++;
      return false;
    }
    for (const id of sources) seen.add(id);
    chars += item.compact.length + 8;
    return true;
  });
  return { selected, matchedScopes: candidates.length, omittedByBudget };
}

function selectionForScope(source: ExperienceView, scope: ScopeFact, context: ExperienceContext, maturity: MaturityProjection,
  trial: TrialPresentation | undefined, maxTextChars: number): ExperienceSelection | undefined {
  const variant = source.variants.find(item => item.versionId === scope.versionId);
  if (variant === undefined) return undefined;

  const mature = trial === undefined ? maturity(scope.hypothesis) : undefined;
  const compact = mature?.review.compact;
  const text = compact === undefined ? renderTrialHint(variant.card.hint, trial === "proactive_read" ? variant.card.appliesWhen.tools : undefined)
    : renderExperience({ compact, ...(mature?.review.procedure === undefined ? {} : { procedure: mature.review.procedure }) });
  const reminder = mature === undefined ? "" : renderCompilationBlock(compilationBlockFor(source.facts,
    { versionId: scope.versionId, scopeId: scope.hypothesis.scopeId, compilationId: mature.factId }, context.features), maxTextChars - text.length);

  return { versionId: variant.versionId, scopeId: scope.hypothesis.scopeId,
    ...(trial === "proactive_read" ? { proactiveReadTrial: true } : {}),
    ...(adoptionWindowClosed(source.facts, { versionId: variant.versionId, taskId: context.taskId,
      ...(mature === undefined ? {} : { compilationId: mature.factId }) }) ? { adoptionWindowClosed: true } : {}),
    ...(mature?.review.procedure === undefined ? {} : { procedureStepIds: mature.review.procedure.steps.map(step => step.id) }),
    sourceVersionIds: mature?.review.sources ?? [variant.versionId],
    compilationId: mature?.factId ?? variant.versionId, compact: text + reminder, stable: compact !== undefined };
}

function renderTrialHint(hint: string, tools: readonly string[] | undefined): string {
  return tools === undefined ? `[试用方法] ${hint}`
    : `[本次只读试用，未验证] 仅使用已允许的 ${tools.join("、")}。不适用时继续正常分析。${hint}`;
}

export function allowsProactiveReadTrial(source: ExperienceView, scope: ScopeFact, toolNames?: readonly string[]): boolean {
  const tools = source.variants.find(item => item.versionId === scope.versionId)?.card.appliesWhen.tools;
  return toolNames !== undefined && isMethodProactiveReadToolList(tools) && tools.every(name => toolNames.includes(name))
    && effectivePredicate(source, scope.hypothesis).all.length > 0 && sourceTrialPolicy(source, scope.hypothesis) === "research";
}

export function selectionPredicate(source: ExperienceView, scope: ScopeFact, maturity: MaturityProjection, trial?: ExperienceSourceTrial,
  readContext?: ExperienceContext) {
  const range = deliveryRange(source, scope.hypothesis, trial ? undefined : maturity(scope.hypothesis));
  if (trial || range.contrast?.status !== "unresolved") return range.predicate;
  return readContext && !maturity(scope.hypothesis) && renewedRead(source, scope.hypothesis, readContext) ? range.predicate : undefined;
}

function dormant(source: ExperienceView, scope: ScopeFact): boolean {
  return source.variants.some(item => item.versionId === scope.versionId && item.ledger.state === "dormant");
}

function canSelectScope(source: ExperienceView, scope: ScopeFact, toolNames?: readonly string[], trial?: ExperienceSourceTrial): boolean {
  if (trial) return trial.versionId === scope.versionId && trial.scopeId === scope.hypothesis.scopeId;
  return !dormant(source, scope) && (sourceTrialPolicy(source, scope.hypothesis) === "ordinary" ||
    allowsProactiveReadTrial(source, scope, toolNames));
}

type SelectionOptions = {
  readonly cue?: string;
  readonly disabled: ReadonlySet<string>;
  readonly toolNames: readonly string[] | undefined;
  readonly trial: ExperienceSourceTrial | undefined;
};

export function legacyUseFeature(versionId: string): string {
  return `use_${shortId("s", [versionId])}`;
}

/** A generated per-version opt-in is still required to match. It is not a
 * distinguishing business condition once two opt-ins have both matched. */
function competitionKey(scope: ScopeFact, predicate: ScopePredicate): string {
  const [only] = predicate.all;
  if (scope.hypothesis.scopeId === "base" && predicate.all.length === 1 && !predicate.exclude.length &&
    only?.feature === legacyUseFeature(scope.versionId) && only.value === "yes") return "legacy";
  return scopePredicateKey(predicate);
}

/** The hook, delivery refresh and locked adoption all use this same view.
 * Compare only equivalent ordinary source scopes. Independent research
 * suggestions and compiled procedures can complement one another. */
export function matchingScopes(source: ExperienceView, context: ExperienceContext, maturity: MaturityProjection,
  { disabled, toolNames, trial, cue = "" }: SelectionOptions) {
  const matches = usableScopes(source, toolNames).flatMap(scope => {
    if (disabled.has(scope.versionId) || !canSelectScope(source, scope, toolNames, trial)) return [];
    const predicate = selectionPredicate(source, scope, maturity, trial,
      allowsProactiveReadTrial(source, scope, toolNames) ? context : undefined);
    if (!predicate || !matchesScope(predicate, context.features)) return [];
    if (!trial && !maturity(scope.hypothesis) && sourceHasException(source, scope.hypothesis, context.features)) return [];
    return [{ scope, predicate }];
  });
  if (trial || !cue && matches.length < 2) return matches;

  const groups = new Map<string, Set<string>>();
  const keys = new Map<ScopeFact, string>();
  for (const { scope, predicate } of matches) {
    if (maturity(scope.hypothesis) || source.versions.some(item => item.versionId === scope.versionId && item.researchDerived)) continue;
    const key = competitionKey(scope, predicate);
    keys.set(scope, key);
    const ids = groups.get(key) ?? new Set<string>();
    ids.add(scope.versionId);
    groups.set(key, ids);
  }
  // Fielding precedes adoption. Count earlier tasks for the retry limit, so
  // today's exposure cannot revoke its own decision during the locked check.
  const current = new Set(source.fieldings?.filter(item => item.turnId === context.taskId).map(item => item.versionId));
  for (const [key, ids] of groups) {
    const peers = source.variants.filter(item => ids.has(item.versionId));
    if (ids.size < 2 || !peers.some(item => item.ledger.counterexamples || item.card.lineage.parentVersionId)) {
      for (const item of contrastHints(peers, cue).excluded) ids.delete(item.versionId);
      continue;
    }
    const prior = peers.map(item => !current.has(item.versionId) ? item :
      { ...item, ledger: { ...item.ledger, uses: Math.max(0, item.ledger.uses - 1) } });
    groups.set(key, new Set(slotCandidates(prior, cue).map(item => item.versionId)));
  }
  return matches.filter(({ scope }) => {
    const key = keys.get(scope);
    return key === undefined || groups.get(key)?.has(scope.versionId);
  });
}

export function usableScopes(source: ExperienceView, toolNames?: readonly string[]): readonly ScopeFact[] {
  return scopesOf(source).filter(scope => scopeEnabled(source, scope.hypothesis) &&
    source.variants.some(item => item.versionId === scope.versionId && item.retention !== "evicted" && item.ledger.state !== "archived" &&
      (toolNames === undefined || (item.card.appliesWhen.tools ?? []).every(name => toolNames.includes(name)))));
}

/** A context-free fallback cannot establish the applicable range of a restricted method. */
export function legacySuppressedVersions(view: ExperienceView): ReadonlySet<string> {
  const suppressed = new Set<string>();
  for (const variant of view.variants) {
    const scopes = scopesOf(view, variant.versionId);
    const rangeRestricted = view.facts.some(fact => fact.versionId === variant.versionId &&
      (fact.kind === "restriction" || fact.kind === "scope_retired" || fact.kind === "exit" && fact.mode === "scope"));
    if (archived(view, variant.versionId) || rangeRestricted ||
      isCentralResearchMethodOrigin(variant.card.lineage.createdFrom) && scopes.length === 0 ||
      scopes.some(scope => sourceNeedsDeliberateTrial(view, scope.hypothesis) || sourceHasException(view, scope.hypothesis)) ||
      hasScopeHistory(view, variant.versionId) && !scopes.some(scope => scopeEnabled(view, scope.hypothesis))) {
      suppressed.add(variant.versionId);
    }
  }
  return suppressed;
}

export function contextConditions(source: ExperienceView, context: ExperienceContext, disabled: ReadonlySet<string>,
  toolNames?: readonly string[], trial?: ExperienceSourceTrial): readonly ExperienceConditionRequest[] {
  const candidates = usableScopes(source, toolNames).filter(scope => !disabled.has(scope.versionId) && canSelectScope(source, scope, toolNames, trial));
  const maturity = projectMaturity(source);

  return rankScopesForCue(source, candidates, context.situation, maturity).flatMap(scope => {
    const predicate = selectionPredicate(source, scope, maturity, trial);
    if (!predicate) return [];
    const missing = unresolvedScopeConditions(predicate, context.features);
    if (missing.length === 0) return [];
    return [{ versionId: scope.versionId, scopeId: scope.hypothesis.scopeId,
      condition: scopeCaption(maturity(scope.hypothesis)?.review.compact?.when ?? scope.description, MAX_SCOPE_CAPTION_CHARS), missing }];
  }).slice(0, 4);
}
