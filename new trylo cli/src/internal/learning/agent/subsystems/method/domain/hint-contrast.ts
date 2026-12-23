import { cueTerms } from "./retrieval-terms.js";

type Hint = { readonly card: { readonly hint: string } };
type Clause = { terms: ReadonlySet<string>; named: ReadonlySet<string> };
type Statement = { positive: Clause[]; negative: Clause[] };

// Bound lexical evidence to a clause. "Use X. Do not add notes." neither
// negates X nor makes the final formatting instruction a method condition.
const boundary = /[，,。！？；;!?\n]|[.](?=\s|$)|(?=而非|而不是|改成|改用|改为|现在|但是|\b(?:but|rather than|instead of|now)\b)/iu;
const reject = /\b(?:no|not|never|without|avoid|except|exclude|neither|rather than|instead of)\b|n't|不要|不能|不再|不许|不得|不是|不用|不按|不采用|不允许|不包含|无须|无需|禁止|严禁|排除|勿|别用|避免|而非/iu;
const incidental = /示例|举例|例如|此前|原先|之前|曾经|\b(?:example|previously|former|formerly)\b/iu;

function statement(text: string): Statement {
  const result: Statement = { positive: [], negative: [] };
  const prose = text.slice(0, 1000).replace(/\{[^{}\n]*\}|\[[^[\]\n]*\]/gu, " ")
    .replace(/\bnot only\b|\bbut also\b|不仅|不但/giu, " ");
  for (const clause of prose.split(boundary)) {
    if (incidental.test(clause)) continue;
    const negation = clause.search(reject);
    if (negation >= 0) result.negative.push(termsFor(clause.slice(negation), true));
    if (negation !== 0) result.positive.push(termsFor(negation < 0 ? clause : clause.slice(0, negation), false));
  }
  return result;
}

function termsFor(clause: string, negative: boolean): Clause {
  const mixed = /\p{Script=Han}/u.test(clause);
  const quoted = new Set(Array.from(clause.matchAll(/["'“‘]([\p{L}\p{N}]+)["'”’]/gu), hit => hit[1]!.toLowerCase()));
  const forbidden = negative && clause.replace(reject, "").trim()
    .match(/^(?:(?:use|choose|select|pick)\s+)?([a-z][a-z0-9]{2,})$/iu)?.[1]?.toLowerCase();
  const terms = cueTerms(clause);
  const named = new Set<string>();
  for (const term of terms) {
    if (quoted.has(term) || term === forbidden || mixed && /^[a-z][a-z0-9]{2,}$/u.test(term)) named.add(term);
  }
  return { terms, named };
}

/** Compare wording only after structural eligibility. Negative evidence is a
 * veto, never a vote for an untested alternative. A literal identifier can
 * stand on its own; ordinary prose needs at least two distinguishing terms. */
export function contrastHints<T extends Hint>(items: readonly T[], cue: string) {
  const excluded = new Set<T>();
  if (!cue.trim() || items.length === 0) return { excluded, preferred: undefined };
  const request = statement(cue);
  const hints = items.map(item => statement(item.card.hint));
  const positives = hints.map(hint => new Set(hint.positive.flatMap(clause => [...clause.terms])));
  const counts = new Map<string, number>();
  for (const terms of positives) for (const term of terms) counts.set(term, (counts.get(term) ?? 0) + 1);
  const common = [...counts.values()].filter(count => count === items.length).length;
  const parallel = common > 0 && positives.every(terms => terms.size === common + 1);

  function strength(left: Clause[], right: Clause[], veto = false): number {
    let weight = 0;
    for (const hint of left) for (const clause of right) {
      const hit = [...hint.terms].filter(term => clause.terms.has(term) && (veto || counts.get(term) === 1));
      if (hit.some(term => clause.named.has(term) || parallel && term.length >= 3 && counts.get(term) === 1)) return 3;
      if (hit.length >= 2) weight = 2;
    }
    return weight;
  }

  let best = 0;
  let preferred: T | undefined;
  for (const [index, item] of items.entries()) {
    const hint = hints[index]!;
    if (strength(hint.positive, request.negative, true) || strength(hint.negative, request.positive, true)) {
      excluded.add(item);
      continue;
    }
    const weight = strength(hint.positive, request.positive);
    if (weight > best) {
      preferred = item;
      best = weight;
    } else if (weight === best) preferred = undefined;
  }
  return { excluded, preferred };
}
