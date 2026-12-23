import { namedFields, type NamedFields } from "./related-fields.js";

/** Textual evidence for a single frozen tool, never a new task tag or permission.
 * A shared topic can retrieve one example. If outcomes disagree on that topic,
 * require evidence for the distinguishing part of the chosen example. */
export type Situation = NamedFields & {
  readonly text: string;
  readonly terms: ReadonlySet<string>;
  readonly topic: ReadonlySet<string>;
  readonly negated: ReadonlySet<string>;
};

const glue = new Set(["the", "and", "for", "with", "from", "this", "that", "into", "only", "please"]);

/** Identity is stricter than lexical retrieval. A-42 and A42 can refer to
 * different records, even when similar spellings are helpful search cues. */
export function situationKey(value: string): string {
  return value.normalize("NFKC").toLowerCase().trim().replace(/\s+/gu, " ");
}

export function situationOf(value: string): Situation {
  const text = situationKey(value);
  const negated = new Set<string>();
  for (const match of text.matchAll(/(?:\b(?:no|not|without|skip|except|avoid)\s+|不要|不用|不含|不再|排除|禁止|取消|跳过)([^,;。!?\n]+)/gu)) {
    for (const term of termsOf(match[1]!)) negated.add(term);
  }
  const { subject, ...named } = namedFields(value);
  const terms = termsOf(text), topic = named.fields.size === 0 ? terms : termsOf(subject);
  return { text, ...named, terms, topic, negated };
}

function termsOf(text: string): ReadonlySet<string> {
  const terms = new Set<string>();
  const searchable = text.replace(/\b([a-z]+)[_-](\d+)\b/gu, "$1$2");
  for (const [part] of searchable.matchAll(/\p{Script=Han}+|(?:(?!\p{Script=Han})[\p{L}\p{N}])+/gu)) {
    if (/^\p{Script=Han}/u.test(part)) {
      const characters = [...part];
      for (let i = 1; i < characters.length; i++) terms.add(characters[i - 1]! + characters[i]!);
    } else if (part.length > 1 && !glue.has(part)) terms.add(part);
  }

  return terms;
}

function includesPhrase(task: Situation, condition: Situation): boolean {
  const index = task.text.indexOf(condition.text);
  if (index < 0 || !condition.text) return false;
  const word = /[\p{Script=Latin}\p{N}_]/u;
  return !(word.test(condition.text.charAt(0)) && word.test(task.text.charAt(index - 1)))
    && !(word.test(condition.text.slice(-1)) && word.test(task.text.charAt(index + condition.text.length)));
}

function missingField(task: Situation, condition: Situation): boolean {
  for (const [key, expected] of condition.fields) {
    const actual = task.fields.get(key);
    if (actual === undefined || actual.size !== 1 || expected.size !== 1 || !expected.has([...actual][0]!)) return true;
  }

  return false;
}

export function denied(task: Situation, condition: Situation): boolean {
  for (const term of condition.terms) {
    if (task.negated.has(term) !== condition.negated.has(term)) return true;
  }
  const index = task.text.indexOf(condition.text);
  return index > 0 && /(?:\b(?:no|not|without|skip|except|avoid)|不要|不用|不含|不再|排除|禁止|取消|跳过)\s*$/u.test(task.text.slice(0, index));
}

export function sharedTerms(left: Situation, right: Situation): number {
  // Matching parameters can occur in wholly unrelated activities.
  if (left.fields.size && left.topic.size && ![...left.topic].some(term => right.topic.has(term))) return 0;
  let count = 0;
  for (const term of left.terms) if (right.terms.has(term)) count++;
  return count;
}

/** Prefer exact labels and contiguous conditions to bag-of-words similarity.
 * Single shared words in two longer sentences don't establish relevance. */
export function matchSituation(task: Situation, condition: Situation): number {
  if (!condition.text || !task.text) return 0;
  if (task.text === condition.text) return 3;
  if ((task.previous && condition.fields.size > 0) || missingField(task, condition) || denied(task, condition)) return 0;
  if (includesPhrase(task, condition)) return 2;

  const shared = sharedTerms(condition, task);
  if (shared < 2 || shared * 2 < condition.terms.size) return 0;
  return shared / condition.terms.size;
}

export function distinguishes(task: Situation, chosen: Situation, opposite: Situation): boolean {
  if (sharedTerms(chosen, opposite) < 2) return true;

  for (const term of chosen.terms) {
    if (!opposite.terms.has(term) && task.terms.has(term)) return true;
  }
  return false;
}
