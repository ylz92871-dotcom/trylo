import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { testScratchPath } from "../../testing/scratch.js";
import { USER_LEDGER_PROJECTION } from "./ledger-projection.js";
import { deleteUserMemory } from "./memory-delete.js";
import { deliver, openObserver } from "./testing/fixtures.js";
import { composeLearningPorts } from "./port.js";

function profile(t: TestContext) {
  const root = mkdtempSync(testScratchPath("user-corrections-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("one explanation survives new sessions and a one-off exception, then narrows and exits", async t => {
  const root = profile(t);
  const timeline: Awaited<ReturnType<typeof deliver>>[] = [];
  async function say(session: string, turn: string, text: string, workspace?: string) {
    const result = await deliver(root, session, turn, text, workspace);
    timeline.push(result);
    return result;
  }

  await say("one", "teach", "以后在这个项目写报告时，把结论放在最前面，理由留到后面。");
  const first = await say("two", "transfer", "帮我写一份阶段进度更新。");
  if (!first.output.startsWith("结论")) {
    await say("two", "repeat", "换个说法，以后写报告时先说结论，再给依据。");
  }
  await say("two", "vague", "还是有点别扭，没太大帮助。");
  await say("two", "clarify", "我的意思是把判断放在开头，后面再讲原因。");
  await say("two", "normal", "整理一份工作简报。");
  await say("two", "exception", "这次的周报请先列证据，最后再给判断。");
  await say("three", "restore", "给我写一份月报。");
  await say("other", "foreign", "给我写一份月报。", "beta");
  await say("three", "narrow", "以后这条写法只用于进展更新。");
  writeFileSync(path.join(root, USER_LEDGER_PROJECTION), "rebuild");
  await say("four", "outside", "整理一份交付说明。");
  await say("four", "inside", "请写一份周报。");
  await say("four", "revoke", "彻底撤回进展更新的这条写法。");
  await say("five", "withdrawn", "为下周准备周报。");
  await say("five", "parent", "帮我整理一份报告。");

  const expected = new Set(["transfer", "normal", "restore", "inside"]);
  const probes = timeline.filter(row => expected.has(row.turnId) ||
    ["exception", "foreign", "outside", "withdrawn", "parent"].includes(row.turnId));
  const missed = probes.filter(row => expected.has(row.turnId) && !row.output.startsWith("结论")).map(row => row.turnId);
  const leaked = probes.filter(row => !expected.has(row.turnId) && row.policy !== undefined).map(row => row.turnId);
  const metrics = { repeated: timeline.filter(row => row.turnId === "repeat").length, missed, leaked };
  for (const row of timeline) t.diagnostic(JSON.stringify(row));
  t.diagnostic(JSON.stringify(metrics));
  assert.deepEqual(metrics, { repeated: 0, missed: [], leaked: [] });
  for (const row of probes) {
    if (expected.has(row.turnId)) assert.match(row.policy ?? "", /用户明确表达/u);
    else assert.ok(row.output.startsWith(row.turnId === "exception" ? "证据" : "背景"));
  }
});

test("a session-only instruction leaves no learning evidence or new default on disk", async t => {
  const root = profile(t);
  await deliver(root, "a", "teach", "以后写周报先说结论。");
  const local = await deliver(root, "a", "local", "仅在本会话里记住，周报先说背景。");
  const next = await deliver(root, "b", "fresh", "补一份周报。");
  assert.equal(local.policy, undefined);
  assert.match(next.output, /^结论/u);
  assert.doesNotMatch(JSON.stringify(openObserver(root).records()), /仅在本会话/u);
});

test("an in-turn correction overrides the next request and a stale event cannot change it", t => {
  const root = profile(t);
  const { runtime } = openObserver(root);
  const event = (turnId: string, text: string, kind = "turn_start") =>
    runtime.capture({ kind, sessionId: "s", turnId, eventId: turnId + kind, payload: { text } });
  event("teach", "以后写周报先说结论。");
  runtime.finishTurn();
  event("current", "准备周报。");
  assert.ok(runtime.policyFor(0, { turnId: "current", beat: 1 }));
  event("current", "这回改一下，先列证据。", "user_correction");
  assert.equal(runtime.policyFor(0, { turnId: "current", beat: 2 }), undefined);
  event("current", "准备周报。");
  assert.equal(runtime.policyFor(0, { turnId: "current", beat: 3 }), undefined, "duplicate start cannot discard the correction");
  event("other", "以后周报先交代背景。", "user_correction");
  runtime.finishTurn();
  event("later", "准备周报。");
  assert.match(runtime.policyFor(0)?.text ?? "", /先给结论/u);
});

test("replaying a message cannot undo its withdrawal after recovery or count twice", async t => {
  const root = profile(t);
  const message = "以后写周报先说结论。";
  await deliver(root, "one", "original", message);
  await deliver(root, "one", "revoke", "撤回周报先说结论的偏好。");
  await deliver(root, "one", "original", message);
  const next = await deliver(root, "two", "after-replay", "整理一份周报。");
  assert.equal(next.policy, undefined);
  const source = openObserver(root).records().filter(row => row.record === "evidence" && row.evidence.source.turnId === "original");
  assert.equal(source.length, 1);
  assert.ok(deleteUserMemory(root).ok);
  assert.deepEqual(openObserver(root).records(), []);
});

test("narrowing a global preference to this workspace does not keep the old global fallback", async t => {
  const root = profile(t);
  await deliver(root, "a", "all", "以后所有项目的代码变更说明先说结论。");
  const before = await deliver(root, "b", "global", "整理合并请求摘要。", "beta");
  assert.match(before.output, /^结论/u);
  await deliver(root, "a", "here", "整理合并请求摘要。");
  await deliver(root, "a", "restrict", "以后这条偏好只在这个工作区使用。");
  const local = await deliver(root, "a2", "local", "说明本次代码改动。");
  const outside = await deliver(root, "b2", "outside", "整理合并请求摘要。", "beta");
  assert.match(local.output, /^结论/u);
  assert.equal(outside.policy, undefined);
  await deliver(root, "a2", "clear", "撤销这条偏好。");
  const gone = await deliver(root, "a3", "gone", "整理合并请求摘要。");
  assert.equal(gone.policy, undefined);
});

test("vague feedback, questions and quoted examples cannot replace a real exposure", async t => {
  const root = profile(t);
  await deliver(root, "a", "teach", "以后每次写报告先给结论。");
  await deliver(root, "a", "report", "整理阶段报告。");
  await deliver(root, "a", "feedback", "不太对，别再这样。");
  await deliver(root, "a", "question", "以后报告先说背景还是先说结论");
  await deliver(root, "a", "example", "请翻译这句话：“以后报告先说背景。”");
  const next = await deliver(root, "b", "review", "整理阶段报告。");
  assert.match(next.output, /^结论/u);
  assert.equal(openObserver(root).records().filter(row => row.record === "explicit_policy_change").length, 1);
});

test("two observers confirming the same send cannot double the receipt, and deletion invalidates pending slots", async t => {
  const root = profile(t);
  await deliver(root, "first", "teach", "以后每次写报告先给结论。");
  const warnings: string[] = [];
  const a = openObserver(root, "alpha", warning => warnings.push(warning)), b = openObserver(root);
  const start = { kind: "turn_start", sessionId: "concurrent", turnId: "same", eventId: "same:start", payload: { text: "整理一份报告。" } };
  const request = { turnId: start.turnId, beat: 1 };
  for (const owner of [a, b]) owner.runtime.capture(start);
  const sent = a.runtime.policyFor(0, request)?.receipt;
  assert.ok(sent);
  assert.deepEqual(b.runtime.policyFor(0, request)?.receipt, sent);
  const notice = { ...request, attemptId: "one-send", receipts: [sent] };
  a.runtime.recordFielding?.(notice);
  b.runtime.recordFielding?.(notice);
  const receipts = a.records().filter(row => row.record === "policy_fielding");
  assert.equal(receipts.length, 1);

  const method = composeLearningPorts({ user: a.runtime, method: {
    requestSlot: async () => {
      assert.ok(deleteUserMemory(root).ok);
      return undefined;
    },
    observe: async () => undefined, intentOn: () => false, recordFielding: async () => undefined,
    recordFeedback: async () => undefined, endTurn: async () => undefined,
  } });
  assert.ok(method);
  assert.equal(await method.requestSlot({ ...request, beat: 2, toolNames: [] }), undefined);
  assert.deepEqual(warnings, ["user_learning_degraded:ledger_generation_changed"]);
  assert.deepEqual(openObserver(root).records(), []);
});
