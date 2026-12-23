import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type PublicInput, discovery, tasks } from "./cases/corpus.js";
import { arms, controls, planFor, verifySplit } from "./protocol.js";
import { roots } from "./evidence.js";
import { train, origins } from "./learning.js";
import { attemptTask, execute } from "./runner.js";
import { initialize, snapshot } from "./method.js";
import { debit, local, absent } from "./transport.js";
import { isolation } from "./checks.js";
import { quote, provider } from "./future.js";

test("no scoring payload, future event or changed plan can enter the learner", async () => {
  assert.throws(() => verifySplit(tasks, [{ ...discovery[0]!, input: tasks[0]!.input }]), /overlap/);
  const state = { root: "unused", sources: origins(), arm: "D" as const };
  await assert.rejects(train(state, discovery[0]!, 0, 1), /unreleased/);
  await assert.rejects(train(state, { ...discovery[0]!, input: tasks[0]!.input }, discovery[0]!.afterStep, 1), /unreleased/);
  const plan = planFor();
  plan.tasks.reverse();
  await assert.rejects(execute(plan, local, { dir: "unused", workspace: "unused" }), /registration/);
});

test("isolated homes, no answer feedback, identical A/B first input, only the user channel removed", async t => {
  const dir = mkdtempSync(join(roots().scratch, "test-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const plan = planFor(), seen = new Map<string, PublicInput>();
  const batch = await execute(plan, { ...local, async send(prompt) {
    assert.deepEqual(Object.keys(prompt).sort(), ["hint", "input", "previous"]);
    assert.deepEqual(Object.keys(prompt.input).sort(), ["instruction", "work"]);
    const input = JSON.stringify(prompt.input);
    seen.set(input, prompt.input);
    return local.send(prompt);
  } }, { dir, workspace: dir });
  assert.equal(seen.size, tasks.length);
  assert.ok(discovery.every(item => !seen.has(JSON.stringify(item.input))));
  const audit = await isolation(batch.rows, dir);
  assert.equal(audit.workspaces, arms.length * tasks.length);
  const firstUser = discovery.find(item => item.source === "user")!.afterStep;
  for (const row of plan.tasks) {
    const block = batch.rows.filter(r => r.id === row.id);
    assert.deepEqual(block.map(r => r.arm), row.order);
    const byArm = (arm: string) => block.find(r => r.arm === arm)!;
    assert.deepEqual(byArm("A").attempts[0], byArm("B").attempts[0]);
    assert.equal(byArm("C").before.boardHash, audit.audits[0]?.initialHash);
    if (row.step <= firstUser) assert.deepEqual(byArm("D").before, byArm("E").before);
    if (row.family !== "preference") assert.deepEqual(byArm("D").attempts, byArm("E").attempts);
    if (!discovery.some(h => h.afterStep === row.step)) assert.ok(block.every(r => r.before.boardHash === r.after.boardHash));
  }
  assert.notEqual(audit.audits[3]!.finalHash, audit.audits[4]!.finalHash);
  assert.doesNotMatch(readFileSync(join(dir, "E/learning/board/board-events.ndjson"), "utf8"), /user discrepancy/);
});

test("an adversarial training change cannot mutate a second file Board", async t => {
  const root = mkdtempSync(join(roots().scratch, "sentinel-"));
  t.after(() => rmSync(root, { recursive: true }));
  const one = join(root, "one"), two = join(root, "two");
  const a = await initialize(one), b = await initialize(two);
  assert.deepEqual(a, b);
  const prior = discovery[0]!;
  await train({ root: one, arm: "D", sources: origins() }, prior, prior.afterStep, controls.perTask);
  assert.notDeepEqual(await snapshot(one), a);
  assert.deepEqual(await snapshot(two), b);
});

test("rework never gets a new wallet, missing cost holds capacity and reported overflow is rejected", async () => {
  const slot = { version: null, proposal: null, niche: null, hint: null, message: null, source: "none", why: "off" } as const;
  const transport = { ...local, async send() {
    return { ...absent("unknown"), final: "{}", retryRequested: true, terminal: "completed" as const, delivery: "accepted" as const };
  } };
  const limited = await attemptTask(tasks[0]!, slot, transport, "B", controls.perTask - 1);
  assert.equal(limited.attempts.length, 1);
  assert.equal(limited.spent, controls.attempt);
  assert.equal(limited.attempts[0]?.held, controls.attempt);
  const full = await attemptTask(tasks[0]!, slot, transport, "B", controls.total);
  assert.equal(full.spent, controls.perTask);
  assert.equal(full.attempts.length, 2);
  const exhausted = await attemptTask(tasks[0]!, slot, transport, "B", 0);
  assert.equal(exhausted.terminal, "not_started");
  assert.throws(() => debit({ ...absent("failed"), usage: { input: 10, output: controls.output + 1 } }), /reservation/);
  assert.throws(() => debit({ ...absent("timeout"), adoption: "used" }), /exposure/);
});

test("future gateway adapter is tested only with a local function, no socket or real credentials", async () => {
  assert.throws(() => quote(0), /integer/);
  assert.equal(quote(50000).calls, 432);
  assert.equal(quote(50000).totalMicroUSD, 21600000);
  let message = "";
  const config = { name: "frozen-model", url: "https://invalid.example/fixture", microUSD: 50000, key: () => "fixture" };
  const mock = provider(config, async (_url, options) => {
    message = String(options?.body);
    const headers = new Headers(options?.headers);
    assert.equal(headers.get("x-max-total-tokens"), "16000");
    assert.equal(headers.get("x-max-microusd"), "50000");
    return Response.json({ model: config.name, choices: [{ message: { content: "{}" }, finish_reason: "stop" }] });
  });
  const prompt = { input: tasks[0]!.input, previous: null, hint: "method" };
  const reply = await mock.send(prompt);
  assert.equal(reply.adoption, "unknown");
  assert.equal(reply.usage, null);
  assert.equal(debit(reply).held, controls.attempt);
  assert.doesNotMatch(message, /history-|taskId|verdict|condition|expected|data-1|fixture/);
  const interrupted = provider(config, async () => { throw new Error("disconnected"); });
  assert.equal((await interrupted.send(prompt)).terminal, "unknown");
  assert.throws(() => provider({ ...config, url: "http://invalid.example" }), /HTTPS/);
});
