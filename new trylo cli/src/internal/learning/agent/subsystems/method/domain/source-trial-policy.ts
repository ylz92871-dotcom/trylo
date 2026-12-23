import { METHOD_INFERENCE_POLICY } from "./inference.js";
import { isCompilationApplied } from "./compilation-review.js";
import type { ExperienceSource } from "./experience-state.js";
import type { ScopeHypothesis } from "./scope-learning.js";

/** Canonical workspace reads admitted for proactive suggestions. A tool name
 * here neither registers the tool nor changes its execution permissions. */
export const METHOD_PROACTIVE_READ_TOOLS = ["read_file", "list_files", "search_text", "glob_files"] as const;

export function isMethodProactiveReadToolList(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.length > 0 && new Set(value).size === value.length
    && value.every(item => METHOD_PROACTIVE_READ_TOOLS.some(name => name === item));
}

type TrialPolicy = "ordinary" | "research" | "explicit";

/** Research provenance does not qualify a method. An adverse decision still
 * requires a deliberate trial, and an applied compilation restores ordinary use. */
export function sourceTrialPolicy(source: ExperienceSource, scope: ScopeHypothesis): TrialPolicy {
  let trial: TrialPolicy = source.versions.some(item =>
    item.versionId === scope.versionId && item.researchDerived === true) ? "research" : "ordinary";

  for (const fact of source.facts) {
    if (fact.versionId !== scope.versionId) continue;
    if (fact.kind === "exit" && fact.mode === "stable" && (fact.scopeId === undefined || fact.scopeId === scope.scopeId)) trial = "explicit";
    if (fact.kind !== "review" || fact.scopeId !== scope.scopeId) continue;
    if (fact.review.decision === "core_invalid" || fact.review.decision === "behavior") trial = "explicit";
    else if (fact.review.score >= METHOD_INFERENCE_POLICY.modelThreshold && isCompilationApplied(source.facts, fact)) trial = "ordinary";
  }

  return trial;
}

export function sourceNeedsDeliberateTrial(source: ExperienceSource, scope: ScopeHypothesis): boolean {
  return sourceTrialPolicy(source, scope) !== "ordinary";
}
