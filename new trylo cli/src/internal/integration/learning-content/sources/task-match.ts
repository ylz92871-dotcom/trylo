import type { BoardState } from "../../../learning/control/state.js";
import type { LearningAssetVersion } from "../../../learning/control/contracts.js";

/** Ephemeral search fields. Neither proposal internals nor scores become prompt data. */
export interface ReferenceFields {
  readonly claims: readonly string[];
  readonly conditions: readonly string[];
  readonly exceptions?: readonly string[];
  readonly verification?: "supported" | "contradicted" | "unknown";
}

function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
  return [];
}

export function assetFields(asset: LearningAssetVersion, board: BoardState): ReferenceFields {
  const content = asset.content;
  const fields = typeof content === "object" && content !== null ? Object.entries(content) : [];
  const claims = strings(content), conditions: string[] = [], exceptions: string[] = [];
  for (const [name, value] of fields) {
    if (name === "exceptions" || name === "unless") exceptions.push(...strings(value));
    else if (name === "conditions" || name === "when" || name === "appliesWhen") conditions.push(...strings(value));
    else claims.push(...strings(value));
  }

  // Evidence is proposal-scoped. A recorded pass is a tie-breaker, never a benefit estimate.
  const receipts = board.evidence.filter(row => row.proposalId === asset.createdFromProposalId && row.receipt !== undefined
    && row.kinds.some(kind => kind === "external_verifier" || kind === "execution_fact" || kind === "user_feedback"));
  const verification = receipts.some(row => row.externalVerdict === "fail") ? "contradicted"
    : receipts.some(row => row.externalVerdict === "pass") ? "supported" : "unknown";
  return { claims, conditions, exceptions, verification };
}

export function normalized(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/[^\S\n]+/gu, " ").trim();
}

const negation = /(?:不要|不得|禁止|无需|不应|不能|请勿|请别|勿|不再|不|(?<!\p{Script=Han})别|\b(?:do not|don't|never|without|not|no)\b) */gu;
const deniedClause = new RegExp(negation.source + "([^，。！？；,;!?\\n.]*)", "gu");

// In a stored condition, a bare colon denotes a field list or a trailing
// assignment. Prose also uses colons for headings, citations and identifiers.
const scalar = /(?<![\p{L}\p{N}_-])["']?([\p{L}_][\p{L}\p{N}_-]*)["']? *([=:]) *(?:"([^"\n]+)"|'([^'\n]+)'|([\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)*))/gu;

function conditionParts(text: string, source: "task" | "condition") {
  const fieldList = source === "task" || !text.includes(":") || /^[\s,;。{}.]*$/u.test(text.replace(scalar, ""));
  const bindings = new Map<string, Set<string>>();
  let start = 0, purpose = "";
  for (const match of text.matchAll(scalar)) {
    const [whole, key, operator, double, single, bare] = match;
    const end = match.index! + whole.length, value = double ?? single ?? bare;
    const trailingField = end === text.length && text[match.index! - 1] === " ";
    if (!key || !value || (operator === ":" && bare && !fieldList && !trailingField)) continue;

    const values = bindings.get(key) ?? new Set<string>();
    values.add(value);
    bindings.set(key, values);
    if (source === "condition") purpose += text.slice(start, match.index) + " ";
    start = end;
  }
  if (source === "task") return { bindings, purpose: text };
  return { bindings, purpose: (purpose + text.slice(start)).replace(/^[\s,;{}]+|[\s,;{}。]+$/gu, "") };
}

/** Keep the positive and excluded clauses separate. Index the user's text once,
 * even for a long document and many potential references. */
function clauses(text: string) {
  const denied = new Set<string>();
  const bareNegatives = new Set<string>(), affirmations = new Set<string>();
  const positive = text.replace(/[^，。！？；,;!?\n.]+/gu, (clause: string, offset: number) => {
    const denial = clause.matchAll(deniedClause).next().value;
    if (!denial) {
      if (!/[?？]/u.test(text[offset + clause.length] ?? "") && /\p{Script=Han}/u.test(clause)) {
        const statement = clause.trim();
        affirmations.add(statement);
        affirmations.add(statement.replace(/^(?:请|务必|必须|应当|须)\s*/u, ""));
      }
      return clause;
    }

    const subject = clause.slice(0, denial.index), predicate = denial[1]!.trim();
    if (predicate.length >= 2) {
      // A bare 不 can describe a conditional outcome. A mention of the action
      // alone within a longer question or topic is not an instruction to do it.
      if (denial[0].slice(0, denial[0].length - denial[1]!.length).trim() === "不" && /\p{Script=Han}/u.test(predicate)) {
        bareNegatives.add(predicate);
        bareNegatives.add((subject + predicate).trim());
      } else denied.add(predicate);
    }
    return subject + " ";
  });
  return { positive, denied, bareNegatives, affirmations };
}

/** Keep mutually exclusive claims out when the task itself has not resolved them. */
export function unresolvedClaims(candidates: readonly { id: string; claims: readonly string[] }[]) {
  const groups = new Map<string, { positive: Set<string>; negative: Set<string> }>();
  for (const { id, claims } of candidates) {
    for (const claim of claims) {
      const sentence = normalized(claim).replace(/[。.！!]+$/u, "");
      const marker = sentence.matchAll(negation).next().value;
      const key = marker?.index === 0 ? sentence.slice(marker[0].length) : sentence;
      if (!key) continue;
      const group = groups.get(key) ?? { positive: new Set<string>(), negative: new Set<string>() };
      (marker?.index === 0 ? group.negative : group.positive).add(id);
      groups.set(key, group);
    }
  }
  const unresolved = new Set<string>();
  for (const { positive, negative } of groups.values()) {
    if (positive.size && negative.size) for (const id of [...positive, ...negative]) unresolved.add(id);
  }
  return unresolved;
}

// Compare the same predicate under explicit negation. Unaligned prose is unknown.
function opposite(left: ReturnType<typeof clauses>, right: ReturnType<typeof clauses>): boolean {
  for (const predicate of left.denied) if (right.positive.includes(predicate)) return true;
  for (const predicate of left.bareNegatives) if (right.affirmations.has(predicate)) return true;
  return false;
}

function hasException(field: string, positive: string): boolean {
  for (const clause of field.split(/[;。,\n]/u)) {
    const marker = /^(?:不含|不包括|排除|except |excluding )(.+)$|^(.+?)(?:除外|不适用|例外)$/u.exec(clause.trim());
    const excluded = marker?.[1] ?? marker?.[2];
    if (excluded && positive.includes(excluded)) return true;
  }
  return false;
}

/** Recognize explicit short purpose restrictions. Leave an explanation with
 * examples, citations or alternative cases available for partial matching. */
function restrictionOf(field: string): string | undefined {
  const restriction = /^(?:only (?:for|when|if)\b|仅限于?|仅适用于|仅用于)\s*([\p{L}\p{N}_ -]+)[.]?$/u.exec(field)
    ?? /^(?:仅在|只在)([^;。,:()]+?)时/u.exec(field)
    ?? /^([\w-]+(?: [\w-]+)?) only[.]?$/u.exec(field);
  return restriction?.[1]?.trim();
}

export function taskContext(task: string) {
  const context = clauses(task);
  const current = conditionParts(context.positive, "task");
  const words = " " + current.purpose.replace(/[^\w-]+/gu, " ") + " ";

  function missingRestriction(field: string) {
    const target = restrictionOf(field);
    if (!target) return false;
    return /^[\w -]+$/u.test(target) ? !words.includes(" " + target + " ") : !current.purpose.includes(target);
  }

  function conflict(fields: ReferenceFields, conditions: readonly ReturnType<typeof conditionParts>[]) {
    if (fields.verification === "contradicted") return "contrary_evidence";
    if (fields.exceptions?.some(text => normalized(text) && task.includes(normalized(text)))) return "exception";

    // Each answer keeps its own scope. A record carrying two answers cannot transfer
    // eligibility from one to the other just because their field names agree.
    for (const condition of conditions) {
      if (hasException(condition.purpose, current.purpose)) return "exception";
      for (const [key, values] of condition.bindings) {
        const actual = current.bindings.get(key);
        if (!actual) return "condition_unknown";
        if (![...actual].every(value => values.has(value))) return "condition_mismatch";
      }
    }
    for (const text of [...fields.claims, ...fields.conditions]) {
      const claim = clauses(normalized(text));
      if (opposite(claim, context) || opposite(context, claim)) return "opposite";
    }
    return undefined;
  }

  function assess(fields: ReferenceFields) {
    const conditions = fields.conditions.map(text => conditionParts(normalized(text), "condition"));
    return { reason: conflict(fields, conditions), conditions };
  }
  return { positive: current.purpose, assess, missingRestriction };
}
