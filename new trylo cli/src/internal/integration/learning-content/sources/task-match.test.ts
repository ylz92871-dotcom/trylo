import assert from "node:assert/strict";
import { test } from "node:test";
import { taskRecall } from "./board-recall.js";
import type { ReferenceFields } from "./task-match.js";

function recall(task: string, claim: string, extra: Partial<ReferenceFields> = {}) {
  const description = { id: "rule", kind: "public_content" as const, subsystem: "method" as const,
    active: false, sequence: 1, description: claim, descriptionOmittedChars: 0, sourceRefs: ["source"] };
  const result = taskRecall([{ description, fields: { claims: [claim], conditions: [], ...extra } }], task, "local");
  return result.ranked.length === 1 ? "retained" : result.skipped.get(description.id);
}

test("a question or topic mentioning a negative rule's predicate does not reverse the rule", () => {
  assert.equal(recall("馆藏展品外借有哪些限制？", "馆藏展品不外借。"), "retained");
  assert.equal(recall("请核对车间检修的停机安排。", "车间检修时不停机。"), "retained");
  assert.equal(recall("按质检规范判断是否复检，列出理由。", "质检规范中，封装完好则不复检。"), "retained");
  assert.equal(recall("校刊稿件，转载？", "校刊稿件不转载。"), "retained");
  assert.equal(recall("冷库的除霜计划怎么定？", "记录冷库温度。", { conditions: ["冷库夜间不除霜"] }), "retained");
});

test("an aligned affirmation or direct instruction still reverses a bare negative", () => {
  assert.equal(recall("馆藏展品外借。", "馆藏展品不外借。"), "opposite");
  assert.equal(recall("车间检修，务必停机。", "车间检修时不停机。"), "opposite");
  assert.equal(recall("校刊稿件，转载。", "校刊稿件不转载。"), "opposite");
  assert.equal(recall("不删除附件", "请删除附件。"), "opposite");
});

test("explicit prohibitions, scoped conditions and exceptions remain independent", () => {
  assert.equal(recall("请立即删除附件。", "请勿删除附件。"), "opposite");
  assert.equal(recall("不要拆开包装。", "交接前拆开包装。"), "opposite");
  assert.equal(recall("Copy release tags", "Do not copy release tags."), "opposite");
  assert.equal(recall("馆藏展品外借流程 kind=copy", "馆藏展品不外借。", { conditions: ["kind=original"] }), "condition_mismatch");
  assert.equal(recall("馆藏展品外借流程", "馆藏展品不外借。", { conditions: ["kind=original"] }), "condition_unknown");
  assert.equal(recall("馆藏展品外借流程，复制品", "馆藏展品不外借。", { exceptions: ["复制品"] }), "exception");
});
