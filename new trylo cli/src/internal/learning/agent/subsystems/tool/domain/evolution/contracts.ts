import type { JsonValue } from "../../../../../../protocol/envelope.js";
import type { Result } from "../../../../../../tooling/contract/result.js";
import type { ToolRuntimeDescriptor } from "../../../../../../tooling/contract/descriptor.js";

/** 本实验候选包的版本；不是通用工具掌握模型或新的激活状态机。 */
export const TOOL_EVOLUTION_SCHEMA_VERSION = 1;
export const TOOL_EVOLUTION_MAX_SAMPLES = 32;
export const TOOL_EVOLUTION_MAX_SAMPLE_BYTES = 16 * 1024;
export const TOOL_EVOLUTION_MAX_SOURCE_BYTES = 32 * 1024;
export const TOOL_EVOLUTION_MAX_CANDIDATE_BYTES = 96 * 1024;
export const TOOL_EVOLUTION_MAX_REQUEST_BYTES = 256 * 1024;
export const TOOL_EVOLUTION_MAX_JSON_DEPTH = 16;
export const TOOL_EVOLUTION_MAX_ATTEMPTS = 3;
export const TOOL_EVOLUTION_DEFAULT_GENERATION_MS = 60_000;
export const TOOL_EVOLUTION_MAX_GENERATION_MS = 300_000;
export const TOOL_EVOLUTION_MAX_MASTERY_ITEMS = 8;
export const TOOL_EVOLUTION_MAX_MASTERY_ITEM_CHARS = 500;
export const TOOL_EVOLUTION_MAX_PREVIOUS_FAILURE_CHARS = 4096;

/** Public host-supplied contract text; separate from hidden checks and diagnostics. */
export type ToolEvolutionRequirement = { readonly ref: string; readonly kind: "user_requirement" | "external_contract"; readonly text: string };

export type ToolEvolutionExpected =
  | { readonly kind: "value"; readonly value: JsonValue }
  | { readonly kind: "error"; readonly code: string };

export type ToolEvolutionSample = {
  readonly sampleId: string;
  readonly role: "source" | "variation" | "counterexample";
  readonly input: JsonValue;
  readonly expected: ToolEvolutionExpected;
};

export type ToolEvolutionRequest = {
  readonly schemaVersion: typeof TOOL_EVOLUTION_SCHEMA_VERSION;
  readonly requestId: string;
  readonly scope: string;
  readonly capability: string;
  readonly operation: "create" | "improve";
  readonly evidence: readonly ToolEvolutionSample[];
  readonly prior?: { readonly versionId: string; readonly source: string };
  readonly maxAttempts?: number;
  /** A frozen composition derives a new confined artifact; component versions grant no activation authority. */
  readonly composition?: ToolCompositionPlan;
  /** References only; approved, parent-bound corrections are resolved by the existing Board owner. */
  readonly contractRevisionRefs?: readonly string[];
};

export type ToolCompositionBinding =
  | { readonly from: "input"; readonly path: readonly string[] }
  | { readonly from: "step"; readonly stepId: string; readonly path: readonly string[] }
  | { readonly from: "literal"; readonly value: JsonValue }
  | { readonly from: "object"; readonly fields: Readonly<Record<string, ToolCompositionBinding>> };

/** A small acyclic dataflow over immutable, dependency-free JSON tools. No arbitrary host calls. */
export type ToolCompositionPlan = {
  readonly schemaVersion: 1;
  readonly steps: readonly { readonly stepId: string; readonly versionId: string; readonly input: ToolCompositionBinding }[];
  readonly output: ToolCompositionBinding;
};

export type ToolEvolutionCandidate = ToolRuntimeDescriptor & {
  /** CommonJS 模块：module.exports = function(input)；允许返回 Promise。 */
  readonly source: string;
};

export type ToolEvolutionParseFailure =
  | "invalid_json"
  | "unsupported_version"
  | "invalid_request"
  | "invalid_samples"
  | "duplicate_sample_id"
  | "insufficient_samples"
  | "invalid_prior"
  | "invalid_attempts"
  | "invalid_candidate"
  | "payload_too_large";

export type ToolEvolutionParseResult<T> = Result<T, ToolEvolutionParseFailure>;
