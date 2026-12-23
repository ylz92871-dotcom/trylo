import type { JsonObject } from "../../../../../protocol/envelope.js";
import { record } from "../domain/trace-parse.js";
import { contentHashOf } from "../../../../control/hash.js";
import type { WorkflowImprovementEvidence } from "../improvement/contracts.js";
import { WORKFLOW_TOOL_EVIDENCE_WINDOW, type WorkflowImprovementReceipt } from "../runtime/improvement-contracts.js";

type IssuedReceipt = WorkflowImprovementReceipt & { readonly issuedSequence: number };
type Attempt = { readonly receipt: IssuedReceipt; readonly result?: string };
type Relation = "repeated_failure" | "success_after_failure" | "same_read_result";

function failed(receipt: IssuedReceipt) {
  return receipt.checkStatus === "failed" || receipt.outcome === "failed";
}

function relation(previous: Attempt, current: Attempt): Relation | undefined {
  const next = current.receipt;
  if (previous.receipt.sequence >= next.issuedSequence) return undefined;

  if (failed(previous.receipt)) {
    if (failed(next)) return "repeated_failure";
    if (next.outcome === "succeeded" && (next.tool !== "run_shell" || next.checkStatus === "passed")) return "success_after_failure";
  }

  if (previous.result !== undefined && previous.result === current.result) return "same_read_result";
  return undefined;
}

/** Compare complete inputs inside this projection only. Neither input hashes
 * nor hidden result bodies become reusable evidence or authority to retry. */
export function workflowOperationHistory() {
  const attempts = new Map<string, Attempt>();
  const lastSettled = new Map<string, IssuedReceipt>();
  const pairs = new Map<string, readonly string[]>();

  function observe(receipt: IssuedReceipt, args: JsonObject, payload: JsonObject) {
    const key = contentHashOf([receipt.executionId, receipt.tool, args]);
    const previous = attempts.get(key);
    const truncated = payload.truncated === true || record(payload.value) && payload.value.truncated === true;
    const read = !truncated && receipt.outcome === "succeeded" && ["read_file", "search", "search_text", "list_dir"].includes(receipt.tool)
      && (typeof payload.output === "string" || payload.value != null);
    const current = { receipt, ...(read ? { result: contentHashOf([payload.output ?? null, payload.value ?? null]) } : {}) };
    const intervening = lastSettled.get(receipt.executionId);
    lastSettled.set(receipt.executionId, receipt);
    attempts.set(key, current);

    const timing = `issued=${receipt.issuedSequence} settled=${receipt.sequence}`;
    if (previous === undefined) return timing;

    const observed = relation(previous, current);
    if (observed === undefined) return timing;

    const between = intervening !== undefined && intervening.issuedSequence > previous.receipt.sequence
      && intervening.sequence < receipt.issuedSequence ? intervening : undefined;
    pairs.set(receipt.ref, [previous.receipt.ref, ...(between ? [between.ref] : [])]);
    return `${timing} ${observed} previous=${previous.receipt.toolCallId}`
      + (between === undefined ? "" : ` lastIntervening=${between.toolCallId}`);
  }

  function select(evidence: readonly WorkflowImprovementEvidence[], executionId: string) {
    const tools = evidence.filter(item => item.kind !== "user_input");
    if (tools.length <= WORKFLOW_TOOL_EVIDENCE_WINDOW) return tools;

    // Retain the live tail and paired anomalies before filling with recent
    // successes. Only the selected view is bounded, never the checker's facts.
    const selected = new Set<string>();
    const recent = [...tools].reverse();
    const add = (refs: readonly string[]) => {
      for (const ref of refs) if (selected.size < WORKFLOW_TOOL_EVIDENCE_WINDOW) selected.add(ref);
    };
    add([recent[0]!.ref]);
    for (const item of recent) {
      if (item.executionId !== executionId) continue;
      const related = pairs.get(item.ref);
      if (related !== undefined) add([item.ref, ...related]);
      else if (item.kind === "tool_failure") add([item.ref]);
    }
    add(recent.map(item => item.ref));
    return tools.filter(item => selected.has(item.ref));
  }

  return { observe, select };
}
