import { projectMaturity, type MaturityProjection, type ExperienceSource, type ScopeFact } from "./experience-state.js";
import { cueTerms, termsOf } from "./retrieval-terms.js";
import { deliveryRange } from "./research-range.js";

/** Ranking only: lexical resemblance never fills a missing predicate input or
 * qualifies an experience. Current facts must still pass exact matching. */
export function rankScopesForCue(source: ExperienceSource, scopes: readonly ScopeFact[], cue: string,
  maturity: MaturityProjection = projectMaturity(source)): readonly ScopeFact[] {
  // Names are weak evidence for a contract. Keep the suffix as an input-type cue.
  const query = cueTerms(cue);
  return scopes.map(scope => {
    const condition = maturity(scope.hypothesis)?.review.compact?.when ?? scope.description;
    const predicate = deliveryRange(source, scope.hypothesis, maturity(scope.hypothesis)).predicate;
    // Count each required dimension once. A long label or an exclusion must
    // not outvote independent cues for several present requirements.
    const terms = new Set(termsOf(condition));
    let supported = 0;
    for (const { feature, value } of predicate.all) {
      const dimension = termsOf(`${feature} ${value}`);
      if ([...dimension].some(term => query.has(term))) supported++;
      for (const term of dimension) terms.add(term);
    }
    const common = [...query].filter(term => terms.has(term)).length;
    const score = query.size === 0 || terms.size === 0 ? 0 : common / Math.sqrt(query.size * terms.size);

    return { scope, supported, score };
  }).sort((a, b) => b.supported - a.supported || b.score - a.score || b.scope.sequence - a.scope.sequence)
    .map(item => item.scope);
}
