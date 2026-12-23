import assert from "node:assert/strict";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { createBoardReader } from "../../../../../adapters/learning-store/file-event-store.js";
import { createFilePermissionStore } from "../../../../../adapters/permission-store/file-ledger.js";
import { contentHashOf } from "../../../../control/hash.js";
import { toolProductionScope } from "../domain/evolution/production-plan.js";
import { candidateToolName } from "../domain/evolution/use.js";
import { seedToolProduction, productionTestTime } from "../testing/production-fixtures.js";
import { activateToolProduction, reviewToolProductionActivation, stopToolProduction } from "./production-activation.js";
import { openToolProductionUse, openWorkspaceProductionTools } from "./production-use.js";
import { createDenyAllPermission } from "../../../../../surface/cli/permission.js";
import { wirePorts } from "../../../../../surface/cli/wiring.js";
import { selectToolPort } from "../../../../../surface/cli/tool-selection.js";
import { productionToolsForTurn } from "../../../../../surface/cli/tool-production-wiring.js";
import { tryAcquireRegistryLock } from "../../../../../adapters/verification-authority-store/lock.js";
import type { JsonObject } from "../../../../../protocol/envelope.js";

async function activeFixture(t: TestContext, inventory?: Parameters<typeof seedToolProduction>[1], inputSchema?: JsonObject) {
  const fx = await seedToolProduction(t, inventory, inputSchema);
  await fx.admit();
  const review = await reviewToolProductionActivation(fx.selection);
  assert.ok(review.ok);
  const permission = createFilePermissionStore({ path: path.join(fx.root, "permission.ndjson") });
  const issued = await permission.issue({ action: "activate", candidateId: review.reviewId, packageVersionId: fx.selection.versionId, scope: toolProductionScope(fx.plan), issuedAt: productionTestTime, expiry: "2026-10-31T00:01:00.000Z" });
  assert.ok(issued.ok);
  assert.ok((await activateToolProduction({ ...fx.selection, reviewId: review.reviewId, permission, token: { grantId: issued.grant.grantId }, issuedAt: productionTestTime })).ok);
  let calls = 0, ids = 0;
  const options = { ...fx.selection, sessionId: "task-one", now: () => 0, newId: () => `test-use-${++ids}`, warn: () => {},
    executor: { execute: async (_candidate: typeof fx.plan.candidate, input: unknown) => {
      calls++;
      return { kind: "value" as const, value: typeof input === "number" ? input * 2 : null };
    } } };

  return { ...fx, options, count: () => calls };
}

const manifestSchema: JsonObject = { anyOf: [{ type: "object", additionalProperties: true,
  properties: { identifiers: {}, items: {}, manifest: {}, names: {} } }, { type: "array", items: {} }, { type: "null" }] };
const items = ["  OPS_300 ", "ops_300", null, " group300 "];

test("a structured archive repairs one encoded input and records the executed value", async t => {
  const fx = await activeFixture(t, undefined, manifestSchema);
  const inputs: unknown[] = [];
  const opened = await openToolProductionUse({ ...fx.options, executePlan: async (_plan, input) => {
    inputs.push(input);
    return { kind: "value", value: input };
  } });
  assert.ok(opened.ok);
  t.after(opened.mount.close);
  const signal = new AbortController().signal, name = opened.mount.binding.name;
  const run = (toolCallId: string, input: string | { items: typeof items }) => opened.mount.tools.execute({ name, toolCallId, arguments: { input } }, signal);
  const raw = JSON.stringify({ items }), parsed = { items };
  const result = await run("encoded-object", raw);
  assert.ok(result.outcome === "result" && result.value.useRecording === "recorded");
  assert.deepEqual(result.value.result, parsed);
  assert.deepEqual(await run("encoded-object", parsed), result, "equivalent wire forms replay the same actual input");
  assert.equal((await run("encoded-object", { items: ["different"] })).outcome, "error");
  assert.equal((await run("encoded-array", JSON.stringify(items))).outcome, "result");

  for (const raw of ["{bad json", "null", '"text"', JSON.stringify(JSON.stringify(items)), "[".repeat(300) + "0" + "]".repeat(300)]) {
    const bad = await run(`invalid-${raw.length}`, raw);
    assert.ok(bad.outcome === "error");
    assert.equal(bad.code, "invalid_arguments");
    assert.match(bad.message, /input.*JSON object or array/);
  }
  assert.deepEqual(inputs, [parsed, items]);
  const loaded = await createBoardReader(fx.root).load();
  assert.ok(loaded.ok);
  assert.deepEqual(loaded.state.toolUses?.map(row => row.inputHash), [contentHashOf(parsed), contentHashOf(items)]);
});

test("valid string and unknown-schema tools keep a JSON-looking input as literal text", async t => {
  const schemas: readonly JsonObject[] = [{ type: ["object", "string"] }, { anyOf: [{ type: "array" }, {}] }, { type: "object", $ref: "#/$defs/unknown" }];
  for (const schema of schemas) {
    const fx = await activeFixture(t, undefined, schema);
    const opened = await openToolProductionUse({ ...fx.options, executePlan: async (_plan, value) => ({ kind: "value", value }) });
    assert.ok(opened.ok);
    t.after(opened.mount.close);
    const raw = JSON.stringify({ items });
    const result = await opened.mount.tools.execute({ name: opened.mount.binding.name, toolCallId: "literal",
      arguments: { input: raw } }, new AbortController().signal);
    assert.ok(result.outcome === "result");
    assert.equal(result.value.result, raw);
    const loaded = await createBoardReader(fx.root).load();
    assert.ok(loaded.ok);
    assert.equal(loaded.state.toolUses?.[0]?.inputHash, contentHashOf(raw));
  }
});

test("approved tools mount by workspace and reopen for a later task with immutable version use facts", async t => {
  const fx = await activeFixture(t), first = await openWorkspaceProductionTools(fx.options);
  assert.ok(first.ok);
  assert.equal(first.tools.snapshot().length, 1);
  const name = first.tools.snapshot()[0]!.name;
  const signal = new AbortController().signal;

  assert.equal((await first.tools.execute({ toolCallId: "one", name, arguments: { input: 7 } }, signal)).outcome, "result");
  await first.close();
  const second = await openWorkspaceProductionTools({ ...fx.options, sessionId: "task-two" });
  assert.ok(second.ok);
  t.after(second.close);
  assert.equal(second.tools.snapshot()[0]?.name, name);
  assert.equal((await second.tools.execute({ toolCallId: "two", name, arguments: { input: 8 } }, signal)).outcome, "result");
  const loaded = await createBoardReader(fx.root).load();
  assert.ok(loaded.ok);
  assert.equal(loaded.state.toolUses?.length, 2);
  assert.deepEqual(loaded.state.toolUses?.map(item => item.sessionId), ["task-one", "task-two"]);
  assert.ok(loaded.state.toolUses?.every(item => item.versionId === fx.selection.versionId && item.quality === "unverified"));
  const foreign = await openWorkspaceProductionTools({ ...fx.options, workspaceId: "foreign" });
  assert.ok(foreign.ok);
  t.after(foreign.close);
  assert.deepEqual(foreign.tools.snapshot(), []);
});

test("an explicitly selected approved tool mounts from an inventory larger than the turn limit", async t => {
  const profile = await seedToolProduction(t), root = path.join(profile.root, "learning", "board");
  const make = (index: number) => activeFixture(t, { root, harness: profile.harness, identity: `double-${index}` });
  const first = await make(1);
  let last = first;
  for (let index = 2; index <= 33; index++) {
    last = await make(index);
  }

  const overflow = await openWorkspaceProductionTools(first.options);
  assert.ok(!overflow.ok);
  assert.equal(overflow.code, "production_catalog_capacity");

  const name = candidateToolName(last.plan.candidate.identity, contentHashOf(last.plan));
  const warnings: string[] = [];
  const selected = await productionToolsForTurn({ homeDir: profile.root, env: { TRYLO_HOME: profile.root },
    now: first.options.now, newId: first.options.newId, stderr: message => warnings.push(message),
    toolProduction: { authority: first.options.authority, check: async () => assert.fail("an approved package never rechecks while mounting"),
      execute: async (plan, value) => {
        assert.ok(plan.type === "tool_production_package");
        return first.options.executor.execute(plan.candidate, value);
      } } }, { learning: "tool", toolSelection: [name], workspaceId: first.selection.workspaceId, sessionId: "selected-after-32" });
  assert.ok(selected, warnings.join("\n"));
  t.after(selected.close);
  assert.deepEqual(selected.tools.snapshot().map(binding => binding.name), [name]);
  assert.equal((await selected.tools.execute({ toolCallId: "selected-after-32", name, arguments: { input: 7 } },
    new AbortController().signal)).outcome, "result");
  const loaded = await createBoardReader(first.root).load();
  assert.ok(loaded.ok);
  assert.deepEqual(loaded.state.toolUses?.map(row => row.versionId), [last.selection.versionId]);
});

test("withdrawal refuses a mounted version including cached call replay and new task inventory", async t => {
  const fx = await activeFixture(t), opened = await openToolProductionUse(fx.options);
  assert.ok(opened.ok);
  t.after(opened.mount.close);
  const call = { toolCallId: "same", name: opened.mount.binding.name, arguments: { input: 2 } }, signal = new AbortController().signal;
  assert.equal((await opened.mount.tools.execute(call, signal)).outcome, "result");
  assert.ok((await stopToolProduction({ ...fx.selection, action: "withdraw", commandId: "withdraw", issuedAt: productionTestTime })).ok);
  assert.equal((await opened.mount.tools.execute(call, signal)).outcome, "error");
  assert.equal(fx.count(), 1);
  const later = await openWorkspaceProductionTools(fx.options);
  assert.ok(later.ok);
  t.after(later.close);
  assert.deepEqual(later.tools.snapshot(), []);
});

test("withdrawal while executing discards a late value and records the failed authority boundary", async t => {
  const fx = await activeFixture(t);
  let entered!: () => void, finish!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; }), ending = new Promise<void>(resolve => { finish = resolve; });
  const opened = await openToolProductionUse({ ...fx.options, executor: { execute: async () => {
    entered();
    await ending;
    return { kind: "value", value: 14 };
  } } });
  assert.ok(opened.ok);
  t.after(opened.mount.close);
  const pending = opened.mount.tools.execute({ toolCallId: "late", name: opened.mount.binding.name, arguments: { input: 7 } }, new AbortController().signal);

  await started;
  assert.ok((await stopToolProduction({ ...fx.selection, action: "withdraw", commandId: "withdraw-running", issuedAt: productionTestTime })).ok);
  finish();
  assert.equal((await pending).outcome, "error");
  const loaded = await createBoardReader(fx.root).load();
  assert.ok(loaded.ok);
  assert.equal(loaded.state.toolUses?.[0]?.execution, "unavailable");
  assert.equal(loaded.state.toolUses?.[0]?.outputHash, undefined);
});

test("cancelling a call during its authority read never starts the production executor", async t => {
  const fx = await activeFixture(t);
  let blocked = false, entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; }), held = new Promise<void>(resolve => { release = resolve; });
  const authority = { verify: async (...args: Parameters<typeof fx.options.authority.verify>) => {
    if (blocked) {
      entered();
      await held;
    }
    return fx.options.authority.verify(...args);
  } };
  const opened = await openToolProductionUse({ ...fx.options, authority });
  assert.ok(opened.ok);
  t.after(opened.mount.close);
  blocked = true;
  const pending = opened.mount.tools.execute({ toolCallId: "cancel-during-read", name: opened.mount.binding.name, arguments: { input: 7 } }, new AbortController().signal);

  await started;
  await opened.mount.tools.cancel("cancel-during-read");
  release();
  assert.equal((await pending).outcome, "cancelled");
  assert.equal(fx.count(), 0);
  const loaded = await createBoardReader(fx.root).load();
  assert.ok(loaded.ok);
  assert.equal(loaded.state.toolUses?.length ?? 0, 0);
});

test("periodic authority checks do not contend with the call's own final receipt read", async t => {
  const fx = await activeFixture(t);
  let slow = false, reading = false, overlaps = 0;
  const failures: string[] = [];
  const authority = { verify: async (...args: Parameters<typeof fx.options.authority.verify>) => {
    if (!slow) return fx.options.authority.verify(...args);

    if (reading) {
      overlaps++;
      const result = await fx.options.authority.verify(...args);
      if (!result.ok) failures.push(result.code);
      return result;
    }

    reading = true;
    const lock = tryAcquireRegistryLock(path.join(fx.harness.root, "receipts.ndjson.lock"));
    assert.ok(lock.ok);

    try { await new Promise(resolve => setTimeout(resolve, 1200)); }
    finally { lock.release(); }

    try { return await fx.options.authority.verify(...args); }
    finally { reading = false; }
  } };
  const opened = await openToolProductionUse({ ...fx.options, authority });
  assert.ok(opened.ok);
  t.after(opened.mount.close);
  slow = true;
  const result = await opened.mount.tools.execute({ toolCallId: "slow-authority", name: opened.mount.binding.name, arguments: { input: 7 } }, new AbortController().signal);

  assert.equal(result.outcome, "result", JSON.stringify({ result, failures }));
  assert.equal(overlaps, 0);
});

test("selection and ordinary permission denial cannot reach the production executor", async t => {
  const fx = await activeFixture(t), opened = await openWorkspaceProductionTools(fx.options);
  assert.ok(opened.ok);
  t.after(opened.close);
  const binding = opened.tools.snapshot()[0]!;

  assert.deepEqual(selectToolPort(opened.tools, []).snapshot(), []);
  const denied = await selectToolPort(opened.tools, []).execute({ toolCallId: "hidden", name: binding.name, arguments: { input: 1 } }, new AbortController().signal);
  assert.equal(denied.outcome, "unknown");
  const wiring = wirePorts({ providerId: "fixture", model: "test", endpoint: "", apiKey: undefined, workspaceRoot: fx.root, additionalTools: opened.tools,
    permission: { ...createDenyAllPermission(), isDenied: name => name === binding.name } });
  assert.ok(!("code" in wiring));
  t.after(wiring.close);
  const result = await wiring.ports.tools.execute({ toolCallId: "denied", name: binding.name, arguments: { input: 1 } }, new AbortController().signal);

  assert.equal(result.outcome, "error");
  if (result.outcome === "error") assert.equal(result.code, "permission_denied");

  assert.equal(fx.count(), 0);
});
