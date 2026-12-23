import assert from "node:assert/strict";
import test from "node:test";
import type { CentralRuntimeMaterial } from "../../../../central/runtime/contracts.js";
import { canonicalJson, contentHashOf } from "../../../../control/hash.js";
import { prepareMethodResearchEnvelope } from "./central-research-capacity.js";
import { METHOD_RESEARCH_INSTRUCTION } from "./central-research-model.js";
import { methodResearchPromptContext } from "./central-research-prompt.js";

const material: CentralRuntimeMaterial = { ref: "source:record", kind: "source", text: "A source record", sourceRefs: ["source:business"] };
const feedback: CentralRuntimeMaterial = { ref: "feedback:record", kind: "feedback", text: "A limitation", sourceRefs: [material.ref] };
const packet = (materials: readonly CentralRuntimeMaterial[]) => ({ type: "central_runtime_learning_signal", schemaVersion: 1,
  intent: { goal: "Compare conditions" }, operation: { purpose: "Review known sources" }, materials, original: null });
const contextAt = (text: string) => ({ ref: `central-runtime-context:${contentHashOf(text)}`, text });

test("ordered exact material pointers restore the complete original packet and retain a distinct role", () => {
  const differentRole = { ...material, kind: "knowledge" as const };
  const value = packet([feedback, differentRole, material]);
  const context = contextAt(canonicalJson(value));
  const compact = methodResearchPromptContext(context, [material, feedback]);

  assert.ok(compact !== null && "value" in compact);
  assert.equal(compact.ref, context.ref);
  assert.deepEqual(compact.value.materials, [{ $ref: "#/request/materials/1" }, differentRole, { $ref: "#/request/materials/0" }]);
  const restored = { ...compact.value, materials: [feedback, differentRole, material] };
  assert.equal(canonicalJson(restored), context.text);
});

test("free-form, stale and noncanonical external context use their original encoding", () => {
  const free = contextAt("A different public prerequisite");
  const noncanonical = contextAt(JSON.stringify(packet([material]), null, 2));
  const stale = { ...contextAt(canonicalJson(packet([material]))), text: canonicalJson(packet([feedback])) };

  for (const context of [free, noncanonical, stale]) assert.deepEqual(methodResearchPromptContext(context, [material]), context);
  assert.equal(methodResearchPromptContext(undefined, [material]), null);
});

test("removing an exact duplicate admits the same original operation allowance", () => {
  const source = { ...material, text: 'Retain the exact quoted value "policy" and its newline.\n'.repeat(120) };
  const request = { materials: [source] }, context = contextAt(canonicalJson(packet([source])));
  const provider = { stream: () => assert.fail("preparation never sends a model request") };
  const prepare = (currentPurpose: unknown) => prepareMethodResearchEnvelope({ provider, tokens: 48000, maxPromptChars: 14000,
    messages: [{ role: "system", content: METHOD_RESEARCH_INSTRUCTION },
      { role: "user", content: canonicalJson({ request, currentPurpose }) }] });

  assert.equal(prepare(context).status, "unavailable");
  const compact = prepare(methodResearchPromptContext(context, request.materials));
  assert.ok(compact.status === "ready");
  assert.equal(compact.maxTokens, 48000);
});
