import type { ToolTaskFeedback } from "./task-feedback.js";
import { correction } from "./assessment-evidence.js";
import { denied, sharedTerms, situationOf, type Situation } from "./situation-match.js";

type Observation = { readonly feedback: ToolTaskFeedback; readonly situation: Situation };

/** A named value repeated by the downstream diagnostic can narrow the
 * comparison. Free text overlap alone cannot identify the failing field. */
function diagnosticKeys(rows: readonly Observation[]): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const { feedback, situation } of rows) {
    if (!correction(feedback)) continue;

    const diagnostic = situationOf(feedback.summary);
    if (diagnostic.previous || diagnostic.fields.size !== 1) continue;
    for (const [key, values] of diagnostic.fields) {
      const prior = situation.fields.get(key);
      if (!diagnostic.negated.has(key) && prior?.size === 1 && values.size === 1 && prior.has([...values][0]!)) keys.add(key);
    }
  }
  return keys;
}

type Comparison = Observation & { readonly matches: readonly string[]; readonly differences: readonly string[] };

function compare(task: Situation, row: Observation): Comparison[] {
  const matches = [], differences = [];
  for (const [key, prior] of row.situation.fields) {
    const current = task.fields.get(key);
    if (current?.size !== 1 || prior.size !== 1) return [];
    if (current.has([...prior][0]!)) matches.push(key);
    else differences.push(key);
  }
  return matches.length && differences.length ? [{ ...row, matches, differences }] : [];
}

function partialEvidence(row: Comparison, keys: readonly string[], chinese: boolean): string {
  const { feedback, situation, differences } = row;
  const focus = (keys.length ? keys : row.matches).map(key => situation.labels.get(key)).join(", ");
  const other = differences.join(", ");
  const note = "[verifier " + feedback.feedbackId + "] " + feedback.summary;
  if (correction(feedback)) {
    return chinese ? "曾在 " + focus + " 验收未通过。差异字段 " + other + " 尚待核对，避免原样重复。" + note
      : "A prior check failed with " + focus + ". Verify differences in " + other + " before reusing. " + note;
  }
  if (keys.length) {
    return chinese ? "本工具在 " + focus + " 验收通过，反例也涉及该字段。核对差异字段 " + other + " 后可优先试用。" + note
      : "Prior success with " + focus + ". A failed check also named this field. Check differences in " + other + " before trying. " + note;
  }
  return chinese ? "历史通过记录中 " + focus + " 与本次相同。差异字段 " + other + " 尚未验证。" + note
    : "A prior success matches " + focus + ". Differences in " + other + " remain unverified. " + note;
}

function accepted(row: Observation): boolean {
  return row.feedback.outcome === "solved" && row.feedback.recommendation === "retain";
}

/** Show only evidence from this one version. A changed setting is not
 * covered by a previous success. Opposite outcomes at the same diagnostic
 * value prevent using that value to distinguish examples. */
export function conditionEvidence(task: Situation, rows: readonly Observation[]): string | undefined {
  if (task.fields.size === 0) return undefined;
  const related = rows.filter(({ situation }) => !situation.previous && situation.fields.size > 0
    && !denied(task, situation) && sharedTerms(situation, task) >= Math.max(2, situation.terms.size / 2));
  if (related.some(row => row.feedback.source === "user" && correction(row.feedback))) return undefined;

  const checked = related.filter(row => row.feedback.source === "verifier"
    && (accepted(row) || row.feedback.outcome === "unsolved" || row.feedback.outcome === "partial"));
  const chinese = /\p{Script=Han}/u.test(task.text);
  if (task.previous) {
    const prior = checked.find(row => accepted(row) && [...row.situation.fields.keys()].some(key => task.fields.has(key)));
    if (!prior) return undefined;

    const fields = [...prior.situation.labels.values()].join(", ");
    const note = "[verifier " + prior.feedback.feedbackId + "] " + prior.feedback.summary;
    return chinese ? "本次若有验收诊断，按它指出的同名字段和值选用，避免原样重试。此工具历史通过条件为 " + fields + "。" + note
      : "Match any current diagnostic by field name and value. Avoid an unchanged retry. Prior success with " + fields + ". " + note;
  }

  const partial = checked.flatMap(row => compare(task, row));
  const keys = diagnosticKeys(checked);
  const supported = partial.filter(row => row.matches.some(key => keys.has(key)));
  if (supported.some(accepted) && supported.some(row => correction(row.feedback))) return undefined;
  const best = supported[0] ?? (checked.length === 1 && partial[0] && accepted(partial[0]) ? partial[0] : undefined);
  return best && partialEvidence(best, best.matches.filter(key => keys.has(key)), chinese);
}
