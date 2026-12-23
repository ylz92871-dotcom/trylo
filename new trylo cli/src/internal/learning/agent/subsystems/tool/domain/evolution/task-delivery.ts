import type { JsonValue } from "../../../../../../protocol/envelope.js";
import { contentHashOf, sha256Hex } from "../../../../../control/hash.js";
import { isJsonValue } from "./json-shape.js";
import type { ToolProductionPlan } from "./production-plan.js";
import type { ToolTaskFeedback } from "./task-feedback.js";
import type { ToolUseRecord } from "./use.js";

type Requirement = "json" | "tool_json";
export const STRICT_JSON_DELIVERY = "strict JSON delivery";
type Verdict = "pass" | "fail" | "unknown";
type Assessment = Pick<ToolTaskFeedback, "outcome" | "attribution" | "recommendation"> & { readonly advice: string };

export type ToolTaskDelivery = {
  readonly workspaceId: string;
  readonly sessionId: string;
  readonly taskId: string;
  readonly useIds: readonly string[];
  readonly requirement: Requirement;
  readonly terminal: "delivered" | "truncated" | "interrupted" | "missing";
  readonly answer: string;
  readonly cost?: number;
  readonly schema?: { readonly digest: string; assess(value: JsonValue): "pass" | "fail" | "unavailable" };
};

/** Distinguish a host delivery from a generic assessment. The Board writer
 * reserves this verifier namespace and binds the actual calls separately. */
export function isHostToolDelivery(feedback: ToolTaskFeedback): boolean {
  return feedback.source === "verifier" && /^delivery:[a-f0-9]{64}$/.test(feedback.feedbackId)
    && /^json-requirement:[a-f0-9]{64}$/.test(feedback.evidenceRefs[0] ?? "")
    && /^delivery:[a-f0-9]{64}$/.test(feedback.evidenceRefs[1] ?? "");
}

/** Only a standalone final instruction or an explicit response schema supplies a format contract.
 * Never derive it from provider text, examples, quoted history or the tool's own description. */
export function jsonDeliveryRequirement(text: string, hasSchema: boolean): Requirement | undefined {
  const instruction = text.trim().replace(/[。！.!]$/u, "");
  const clause = instruction.split(/[。！？.!?]/u).at(-1)?.trim() ?? "";
  if (/^(?:(?:最终)?只(?:交付|返回|输出)工具返回的原始\s*JSON|return only the raw JSON (?:returned by|from) the tool)$/iu.test(clause)) return "tool_json";
  if (hasSchema || /^(?:(?:最终)?只(?:交付|返回|输出)(?:完整|纯)?\s*JSON|(?:return|output) only (?:valid |pure )?JSON|JSON only)$/iu.test(clause)) return "json";
  return undefined;
}

/** A production pass alone says nothing about this answer. Only an exact, independent
 * held-out input has a known tool value. Different batch inputs have no implied merge. */
export function knownToolOutputHash(plan: ToolProductionPlan, uses: readonly ToolUseRecord[]): string | undefined {
  if (plan.type !== "tool_production_package" || !uses.every(use => use.inputHash === uses[0]?.inputHash)) return undefined;

  const sample = plan.checks.evidence.find(item => item.role !== "source" && contentHashOf(item.input) === uses[0]?.inputHash);
  return sample?.expected.kind === "value" ? contentHashOf(sample.expected.value) : undefined;
}

function parseValue(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function inspectAnswer(input: ToolTaskDelivery, expected: string | undefined) {
  const raw = parseValue(input.answer);
  const fence = raw === undefined ? /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/iu.exec(input.answer.trim()) : undefined;
  // A fence can isolate a correct value for diagnosis. It can never repair strict delivery.
  const parsed = fence?.[1] === undefined ? raw : parseValue(fence[1]);
  // Depth and numeric limits restrict the oracle, not JSON syntax.
  const value = isJsonValue(parsed) ? parsed : undefined;
  const format = raw !== undefined ? "json" : fence ? "fenced" : "invalid";
  const schema = input.schema === undefined ? "absent" : value === undefined ? "unavailable" : input.schema.assess(value);
  const content: Verdict = input.requirement !== "tool_json" || expected === undefined || value === undefined ? "unknown"
    : contentHashOf(value) === expected ? "pass" : "fail";
  return { format, schema, content };
}

function classify(answer: ReturnType<typeof inspectAnswer>, tool: Verdict): Assessment {
  if (tool === "fail") return { outcome: answer.content === "unknown" ? "unknown" : answer.content === "pass" ? "partial" : "unsolved",
    attribution: "implementation",
    recommendation: "improve", advice: "The returned value failed the independent input check. Review the implementation." };

  if (answer.format !== "json" || answer.schema === "fail" || answer.content === "fail") {
    return { outcome: "partial", attribution: "usage", recommendation: "change_usage",
      advice: answer.format !== "json" ? "Keep the tool. For JSON-only tasks, return raw JSON without Markdown."
        : answer.schema === "fail" ? "Check the final response against the requested schema."
          : "Preserve the verified tool value in the final response." };
  }

  if (answer.content === "pass" && answer.schema !== "unavailable") return { outcome: "solved", attribution: "unknown",
    recommendation: "retain", advice: "Retain the tool for this verified input and direct JSON delivery." };

  return { outcome: "unknown", attribution: "unknown", recommendation: "unknown",
    advice: "Format alone cannot establish task correctness." };
}

export function assessToolTaskDelivery(input: ToolTaskDelivery, plan: ToolProductionPlan,
  uses: readonly [ToolUseRecord, ...ToolUseRecord[]]): ToolTaskFeedback {
  const first = uses[0];
  const useIds = uses.map(use => use.useId).sort();
  const basis = { requirement: input.requirement, schema: input.schema?.digest ?? null, contentHash: first.contentHash };
  const binding = { workspaceId: input.workspaceId, sessionId: input.sessionId, taskId: input.taskId, versionId: first.versionId, useIds };
  const expected = knownToolOutputHash(plan, uses);
  const returned = uses.every(use => use.execution === "returned");
  const tool = expected === undefined || !returned ? "unknown"
    : uses.every(use => use.outputHash === expected) ? "pass" : "fail";
  const terminal = input.terminal === "delivered" && !input.answer.trim() ? "missing" : input.terminal;
  const inspected = terminal === "delivered" ? inspectAnswer(input, returned ? expected : undefined) : undefined;
  const assessment: Assessment = inspected === undefined || !returned
    ? { outcome: "unknown", attribution: terminal === "missing" ? "unknown" : "environment", recommendation: "unknown",
      advice: "No complete delivery evidence. Do not infer an algorithm defect." }
    : classify(inspected, tool);

  const summary = `delivery=${terminal} format=${inspected?.format ?? "unknown"} schema=${inspected?.schema ?? "unknown"} `
    + `content=${inspected?.content ?? "unknown"} tool=${tool}. ${assessment.advice}`;
  return { schemaVersion: 1, feedbackId: `delivery:${contentHashOf({ binding, basis })}`, source: "verifier",
    versionId: first.versionId, sessionId: input.sessionId, taskId: input.taskId, useIds,
    situation: assessment.attribution === "implementation" ? "frozen JSON value check" : STRICT_JSON_DELIVERY,
    evidenceRefs: [`json-requirement:${contentHashOf(basis)}`, `delivery:${sha256Hex(input.answer)}`,
      ...(expected === undefined ? [] : [`frozen-checks:${contentHashOf(plan.checks)}`])],
    outcome: assessment.outcome, attribution: assessment.attribution, recommendation: assessment.recommendation, summary,
    observedMetrics: { toolCalls: useIds.length, ...(input.cost === undefined ? {} : { cost: input.cost }) } };
}
