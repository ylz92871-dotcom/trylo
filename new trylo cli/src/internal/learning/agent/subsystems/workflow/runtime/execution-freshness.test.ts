import assert from "node:assert/strict";
import { test } from "node:test";
import type { Envelope, JsonObject } from "../../../../../protocol/envelope.js";
import type { SessionRecord } from "../../../../../ports/session.js";
import type { WorkflowLearningArtifact } from "../domain/trace-contracts.js";
import { createWorkflowExecution } from "./execution.js";

const seed = { id: "seed", input: "in", output: "seed.txt", dependsOn: [], check: "node verify.mjs seed" };
const edit = { id: "edit", input: seed.output, output: "edit.txt", dependsOn: [seed.id], check: "node verify.mjs edit" };
const post = { id: "post", input: edit.output, output: "post.txt", dependsOn: [edit.id], check: "node verify.mjs post" };
const side = { id: "side", input: "meta", output: "side.txt", dependsOn: [], check: "node verify.mjs side" };
const graph: WorkflowLearningArtifact = {
  schemaVersion: 1, type: "workflow_learning", requestId: "r", scope: "project", mode: "path",
  taskFamily: { id: "build", intentClass: "compile", checkKind: "acceptance" },
  nodes: [seed, edit, post, side], recovery: [{ afterNode: post.id, goto: edit.id, lesson: "Edit again", evidenceRefs: ["retry"] }],
  positiveEvidenceRefs: ["basis"], negativeEvidenceRefs: ["retry"], traces: [],
};

type Node = WorkflowLearningArtifact["nodes"][number];
const original = "1".repeat(64), changed = "2".repeat(64);

function fixture(artifact = graph) {
  const files = new Map(artifact.nodes.map(node => [node.output, original]));
  const reads: string[] = [];
  const input = { artifact, versionId: "wfl_v1", traceId: "delivery", sessionId: "s", outputDigest(path: string) {
    reads.push(path);
    return files.get(path);
  } };
  const records: SessionRecord[] = [];
  const live = createWorkflowExecution(input), committed = createWorkflowExecution(input);

  function emit(kind: string, payload: JsonObject) {
    const sequence = records.length + 1;
    const envelope: Envelope = { protocolVersion: "0.0", eventId: `e-${sequence}`, sequence, producerSequence: sequence,
      producerId: "loop", sessionId: "s", turnId: "t", timestamp: "2026-12-12T09:00:00.000Z", kind, payload };
    records.push({ formatVersion: "1", type: "envelope", sequence, at: envelope.timestamp,
      sessionId: "s", turnId: "t", payload: { envelope } });
    live.observe(envelope);
    committed.observeCommitted(envelope);
  }

  function check(node: Node, passed = true) {
    const toolCallId = `c-${records.length}`;
    emit("tool_use", { name: "run_shell", toolCallId, arguments: { command: node.check } });
    emit("tool_result", { toolCallId, status: passed ? "succeeded" : "failed", value: { exitCode: passed ? 0 : 1 } });
  }

  async function record(node: Node, extra: JsonObject = {}) {
    const call = { name: "workflow_record_step", toolCallId: `r-${records.length}`,
      arguments: { nodeId: node.id, input: node.input, output: node.output, ...extra } };
    emit("tool_use", call);
    const result = await live.tools.execute(call, new AbortController().signal);
    emit("tool_result", result.outcome === "result" ? { toolCallId: call.toolCallId, status: "succeeded", value: result.value }
      : { toolCallId: call.toolCallId, status: "failed" });
    assert.deepEqual(live.trace(), committed.trace());
    return result.outcome === "error" ? result.code : result.outcome;
  }

  async function pass(node: Node, extra?: JsonObject) {
    check(node);
    assert.equal(await record(node, extra), "result");
  }

  function finish(reason: "cancelled" | "completed" = "cancelled") {
    emit("terminal", { reason });
    const replayed = createWorkflowExecution({ ...input, resumeRecords: records });
    assert.deepEqual(replayed.trace(), live.trace());
    assert.deepEqual(committed.trace(), live.trace());
  }

  emit("turn_start", {});
  return { files, reads, check, record, pass, finish, live, committed,
    ready: () => (live.progress().ready as JsonObject[]).map(node => node.id) };
}

test("progress suppresses stale descendants and exposes independent work without editing journal state", async () => {
  const fx = fixture();
  await fx.pass(seed);
  await fx.pass(edit);
  const prior = fx.live.trace();
  fx.files.delete(seed.output);
  assert.deepEqual(fx.ready(), [seed.id, side.id]);
  assert.deepEqual(fx.live.progress().checkpoints, []);
  assert.deepEqual(fx.live.trace(), prior);
  assert.deepEqual(fx.committed.trace(), prior);

  await fx.pass(side);
  fx.files.set(seed.output, changed);
  await fx.pass(seed);
  assert.deepEqual(fx.ready(), [edit.id]);
  await fx.pass(edit);
  await fx.pass(post);
  fx.finish("completed");
  assert.equal(fx.live.trace().outcome, "success");
});

test("record rechecks transitive dependencies even without a progress call", async () => {
  const fx = fixture();
  await fx.pass(seed);
  await fx.pass(edit);
  fx.check(post);
  fx.files.set(seed.output, changed);
  assert.equal(await fx.record(post), "workflow_dependency_unmet");
  assert.equal(fx.live.trace().steps.length, 2);
  fx.files.set(seed.output, original);
  await fx.pass(post);
  fx.finish();
});

test("a file changed after its exact check cannot take that receipt", async () => {
  const fx = fixture();
  fx.check(seed);
  fx.files.set(seed.output, changed);
  assert.equal(await fx.record(seed), "workflow_check_unverified");
  assert.equal(fx.live.trace().steps.length, 0);
  await fx.pass(seed);
  assert.equal(fx.live.trace().steps[0]?.outputDigest, changed);
  fx.finish();
});

test("a missing declared output cannot appear after the check and reuse it", async () => {
  const fx = fixture();
  fx.files.delete(seed.output);
  fx.check(seed);
  fx.files.set(seed.output, original);
  assert.equal(await fx.record(seed), "workflow_check_unverified");
  await fx.pass(seed);
});

test("restoring an input after checking the wrong bytes requires a fresh dependent check", async () => {
  const fx = fixture();
  await fx.pass(seed);
  fx.files.set(seed.output, changed);
  fx.check(edit);
  fx.files.set(seed.output, original);
  assert.equal(await fx.record(edit), "workflow_check_unverified");
  await fx.pass(edit);
  fx.finish();
});

test("checking an already bound file detects a second change at the actual path", async () => {
  const fx = fixture();
  const output = "published.csv";
  fx.files.set(output, original);
  await fx.pass(seed, { output });
  fx.check(seed);
  fx.files.set(output, changed);
  assert.equal(await fx.record(seed, { output }), "workflow_check_unverified");
  await fx.pass(seed, { output });
  fx.finish();
});

test("an actual renamed output remains usable and is checked on the next dependency", async () => {
  const fx = fixture();
  const actual = "alias.csv";
  fx.files.set(actual, changed);
  await fx.pass(seed, { output: actual });
  assert.deepEqual(fx.ready(), [edit.id, side.id]);
  fx.files.set(actual, original);
  fx.check(edit);
  assert.equal(await fx.record(edit, { input: actual }), "workflow_dependency_unmet");
  await fx.pass(seed, { output: actual });
  await fx.pass(edit, { input: actual });
  fx.finish();
});

test("temporary dependency loss never authorizes out-of-order recovery on replay", async () => {
  const fx = fixture();
  await fx.pass(seed);
  await fx.pass(edit);
  fx.check(post, false);
  assert.equal(await fx.record(post, { recoveryTo: edit.id }), "result");
  fx.files.delete(seed.output);
  assert.equal(fx.live.progress().recoveryUnresolved, true);
  assert.deepEqual(fx.ready(), []);
  fx.check(edit);
  assert.equal(await fx.record(edit), "workflow_dependency_unmet");
  fx.files.set(seed.output, original);
  assert.equal(fx.live.progress().recoveryTo, edit.id);
  assert.deepEqual(fx.ready(), [edit.id]);
  await fx.pass(edit);
  await fx.pass(post);
  fx.finish();
});

test("an unrelated shell command and an ambiguous checker cannot probe example files", () => {
  const other = { ...side, check: seed.check };
  const fx = fixture({ ...graph, nodes: [seed, edit, post, other] });
  fx.check(side);
  fx.check(seed);
  assert.deepEqual(fx.reads, []);
});
