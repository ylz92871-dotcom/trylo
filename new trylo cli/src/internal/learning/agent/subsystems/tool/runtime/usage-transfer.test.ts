import assert from "node:assert/strict";
import test from "node:test";
import type { ToolTaskFeedback } from "../domain/evolution/task-feedback.js";
import { assessToolUsageLessons, toolFeedbackGuidance, toolUsageLessonAdvice,
  type ToolUsageAssessment, type ToolUsageLesson } from "../domain/evolution/usage-learning.js";

const lesson: ToolUsageLesson = { decisionVersionId: "revision:one", toolVersionId: "version:one", toolId: "load", order: 1,
  usage: "Use the importer's native row labels.", situations: ["archive import"], exclusions: ["synthetic labels"], evidenceRefs: ["sample:one"] };

function observed(order: number, situation: string, changes: Partial<ToolTaskFeedback> = {}): ToolUsageAssessment {
  return { order, feedbackVersionId: "record-" + order, observedLessonRefs: [lesson.decisionVersionId],
    feedback: { schemaVersion: 1, feedbackId: "receipt-" + order, versionId: lesson.toolVersionId, sessionId: "local",
      taskId: "task-" + order, useIds: ["call-" + order], situation, source: "verifier", evidenceRefs: ["import:" + order],
      outcome: "solved", recommendation: "retain", attribution: "usage", summary: "Accepted the imported records.", ...changes } };
}

const rejected = { outcome: "unsolved", recommendation: "change_usage", summary: "Wrong conversion." } as const;
const guidance = (rows: ToolUsageAssessment[], task: string) => toolFeedbackGuidance(rows, task).join("\n");

test("one independent success transfers to a new batch ahead of another format's recent failure", () => {
  const prior = observed(2, "merge an archive batch format=parquet source=west");
  const negative = observed(3, "merge an archive batch format=orc source=west", rejected);
  const rows = [prior, negative];

  assert.match(guidance(rows, "Source=WEST format=Parquet merge archive batch tomorrow"), /Accepted the imported/);
  assert.doesNotMatch(guidance(rows, "merge an archive batch format=orc source=west"), /Accepted the imported/);
  assert.equal(guidance(rows, "merge an archive batch source=west"), "", "which format is needed is not observable");
  assert.equal(guidance(rows, "merge an archive batch format=avro source=west"), "", "neither format applies");
});

test("a single failure carries across versions of the request, not unrelated activities or denied conditions", () => {
  const failure = observed(2, "nightly inventory reconciliation", rejected);
  const opposite = observed(3, "print inventory labels");

  assert.match(guidance([failure, opposite], "reconciliation for the nightly inventory"), /Wrong conversion/);
  assert.equal(guidance([failure, opposite], "generate a visitor schedule"), "");
  assert.equal(guidance([failure], "skip nightly inventory reconciliation"), "");
  assert.equal(guidance([opposite], "order afternoon tea"), "");
});

test("a missing discriminator suspends a transfer, including when the surrounding task is in Chinese", () => {
  const rows = [observed(2, "合并快递台账，保留前缀"), observed(3, "合并快递台账，删除前缀", rejected)];

  assert.match(guidance(rows, "今天的快递台账合并后要保留前缀"), /Accepted the imported/);
  assert.match(guidance(rows, "快递台账合并，删除前缀后交付"), /Wrong conversion/);
  assert.equal(guidance(rows, "今天合并快递台账"), "");
});

test("a user's correction survives late grading of the same calls without erasing either observation", () => {
  const correction = observed(2, "archive import", { source: "user", ...rejected, recommendation: "avoid" });
  const old = observed(3, "archive import", { useIds: correction.feedback.useIds, taskId: correction.feedback.taskId });
  const entries = [correction, old];
  const standing = assessToolUsageLessons([lesson], entries)[0]!;

  assert.deepEqual(standing.assessmentRefs, ["record-2", "record-3"]);
  assert.equal(standing.standing, "withdrawn");
  assert.match(guidance(entries, "archive import"), /Wrong conversion/);
  assert.equal(assessToolUsageLessons([lesson], [...entries, observed(4, "archive import")])[0]?.standing, "supported",
    "a new verified call that actually saw the advice is independent evidence");
});

test("an explicit exclusion and a contradicted condition cannot earn a lesson exposure", () => {
  const conditional = { ...lesson, situations: ["archive import mode=direct"] };
  const assessed = assessToolUsageLessons([conditional], []);

  assert.equal(toolUsageLessonAdvice(assessed, "archive import mode=direct using synthetic labels").length, 0);
  assert.equal(toolUsageLessonAdvice(assessed, "archive import mode=slow").length, 0);
  assert.equal(toolUsageLessonAdvice(assessed, "archive import mode=direct").length, 1);
  assert.equal(toolUsageLessonAdvice(assessed, "inspect the map").length, 0);
});

test("an unverified conjecture never becomes a new task's assessment and long exceptions stay intact", () => {
  const guess = observed(2, "archive import", { ...rejected, source: "model" });
  const verbose = observed(3, "archive import", { summary: "Apply everywhere. " + "Details. ".repeat(50) + "Except current records." });

  assert.equal(guidance([guess], "archive import"), "");
  assert.equal(guidance([verbose], "archive import"), "", "no clipped directive in the provider description");
});

test("an unrelated measured overrun can be inspected without carrying the old instructions forward", () => {
  const overrun = observed(2, "ledger exports", { ...rejected, outcome: "solved",
    observedMetrics: { rework: 3, toolCalls: 6 }, baselineMetrics: { rework: 1, toolCalls: 4 } });
  const summary = guidance([overrun], "print a timetable");

  assert.match(summary, /situation=ledger exports/);
  assert.match(summary, /rework=3/);
  assert.doesNotMatch(summary, /Wrong conversion|change_usage/);
  assert.equal(guidance([observed(3, "ledger exports", { ...rejected,
    observedMetrics: { rework: 1 }, baselineMetrics: { rework: 3 } })], "print a timetable"), "");
});

test("a single verified transfer offers a trial, a prior error calls for a change and neither verifies new data", () => {
  const input = "合并物流清单并核验金额";
  const example = "物流清单合并，核验金额";
  const yes = guidance([observed(2, example)], input);
  const no = guidance([observed(2, example, rejected)], input);

  assert.match(yes, /同条件.*优先试用/);
  assert.match(no, /同条件.*换用|同条件.*调整/);
  assert.doesNotMatch(no, /优先试用/);
  assert.doesNotMatch(yes, /本次已通过/);
});

test("an opaque identifier with a separator can transfer, while a different identifier cannot", () => {
  const rows = [observed(2, "weekly records for AXL-204"), observed(3, "weekly records for AXL-801", rejected)];
  assert.match(guidance(rows, "process weekly records using AXL204"), /Accepted the imported/);
  assert.equal(guidance(rows, "process weekly records using AXL250"), "");
});

test("negated evidence, explicit identifiers and withdrawn situations do not leak into similar advice", () => {
  assert.equal(guidance([observed(2, "Import shipment CSV")], "Import shipment JSON, not CSV"), "");
  assert.equal(guidance([observed(2, "导入订单采用文本")], "导入订单，不要采用文本，使用整数"), "");
  assert.equal(guidance([observed(2, "import sku=A-42")], "import sku=A42"), "");
  assert.equal(guidance([observed(2, "Export sheet region=EU")], "Export sheet not region=EU"), "");
  assert.match(guidance([observed(2, "Export sheet format=xlsx")], "Export sheet format=xlsx."), /Accepted/);
  const multi = { ...lesson, situations: ["Import shipment CSV", "Import shipment JSON"] };
  const prior = observed(2, "Import shipment JSON");
  const correction = observed(3, "import shipment json", { ...rejected, source: "user", attribution: "unknown" });
  const assessed = assessToolUsageLessons([multi], [prior, correction]);
  assert.deepEqual(assessed[0]?.effectiveSituations, ["Import shipment CSV"]);
  assert.equal(toolUsageLessonAdvice(assessed, "Import shipment JSON").length, 0);
  assert.equal(toolUsageLessonAdvice(assessed, "Import shipment CSV").length, 1);
});

test("field order and a swapped value must not turn an old example into a matching instruction", () => {
  const task = "导出账单，currency 为 EUR，display 为 GBP。";
  const old = observed(2, "导出账单，display 为 EUR，currency 为 GBP。");
  assert.equal(guidance([old], task), "");
  const supported = observed(3, "导出账单，display 为 GBP，currency 为 EUR。");
  const advice = guidance([old, supported], task);
  assert.match(advice, /EUR/);
  assert.doesNotMatch(advice, /currency 为 GBP/);
  const mismatched = observed(4, "Export receipts; currency is EUR, display is GBP.");
  assert.equal(guidance([mismatched], "Export receipts; currency is GBP, display is EUR."), "");
});

test("a diagnostic that identifies the failing field can distinguish a successful use from a neighboring failure", () => {
  const rows = [observed(2, "处理夜间导出，币种 currency 为 EUR，展示单位 display 为 GBP。"),
    observed(3, "处理夜间导出，币种 currency 为 JPY，展示单位 display 为 EUR。",
      { ...rejected, summary: "入账结果不符，币种 currency 为 JPY。" })];
  const advice = guidance(rows, "处理夜间导出，展示单位 display 为 CAD，币种 currency 为 EUR。");
  assert.match(advice, /EUR/);
  assert.doesNotMatch(advice, /JPY/);
  assert.equal(guidance(rows, "处理夜间导出，展示单位 display 为 GBP。"), "");
});

test("prior conditions are not instructions to repeat the previous option", () => {
  const old = observed(2, "导出账单，currency 为 EUR，display 为 GBP。");
  const text = guidance([old], "导出账单，上次 currency 为 EUR，display 为 GBP。本次待核对。");
  assert.doesNotMatch(text, /优先试用/);
});

test("a rejected delivery changes the next attempt but does not turn a return into a tool error", () => {
  const prior = observed(2, "Normalize ledger balances", rejected);
  const exact = guidance([prior], prior.feedback.situation);
  assert.match(exact, /unchanged/i);
  assert.match(exact, /Wrong conversion/);
  assert.doesNotMatch(exact, /tool error|implementation failed/i);

  const accepted = observed(3, prior.feedback.situation);
  assert.doesNotMatch(guidance([prior, accepted], prior.feedback.situation), /unchanged|Wrong conversion/i);
  const expensive = observed(4, prior.feedback.situation, { ...rejected, outcome: "solved" });
  assert.doesNotMatch(guidance([expensive], prior.feedback.situation), /failed|rejected/i);
});

test("a matched diagnostic marks the supported field and separates remaining differences", () => {
  const pass = observed(2, "Import records delimiter=Tab label=red");
  const fail = observed(3, "Import records delimiter=Pipe label=green", { ...rejected, summary: "Rejected rows for delimiter=Pipe" });
  const yes = guidance([pass, fail], "Import records delimiter=Tab label=green");
  assert.match(yes, /delimiter=Tab/);
  assert.match(yes, /differ[^.]*label/i);
  assert.doesNotMatch(yes, /label=red|Pipe/);
  const no = guidance([pass, fail], "Import records delimiter=Pipe label=red");
  assert.match(no, /Rejected rows/);
  assert.doesNotMatch(no, /try first|Accepted/i);
  assert.equal(guidance([pass, fail], "Import records label=green"), "");
  assert.equal(guidance([pass, fail], "Import records delimiter=Tab delimiter=Pipe label=orange"), "");
});

test("a single partial match can expose a fact without treating a change as covered", () => {
  const example = observed(2, "Export city totals region=EU preview=East");
  const clue = guidance([example], "Export city totals region=EU preview=West");
  assert.match(clue, /region=EU/);
  assert.match(clue, /preview/);
  assert.doesNotMatch(clue, /try first|already verified|East/i);
  assert.equal(guidance([example], "Export city totals region=EU"), "");
  assert.equal(guidance([example], "Export city totals region=West preview=EU"), "");
  assert.equal(guidance([example], "Do not export city totals region=EU preview=West"), "");
});

test("a disputed field cannot earn a partial recommendation when accepted and rejected uses agree on its value", () => {
  const pass = observed(2, "Import records delimiter=Tab label=red");
  const failure = observed(3, "Import records delimiter=Tab label=green", { ...rejected, summary: "Rejected rows for delimiter=Tab" });
  assert.equal(guidance([pass, failure], "Import records delimiter=Tab label=blue"), "");
});

test("quoted assignments and current clauses keep the latest explicit condition separate from old values", () => {
  const prior = observed(2, "Create catalog entries format=plain");
  const next = observed(3, "Create catalog entries format=packed", rejected);
  const rows = [prior, next];
  assert.match(guidance(rows, 'Create catalog entries. Previously format=packed. Now "format": "plain".'), /Accepted/);
  assert.doesNotMatch(guidance(rows, "Create catalog entries. Previously format=plain. Now format=packed."), /Accepted/);
  assert.match(guidance(rows, "Create catalog entries with format: packed"), /Wrong conversion/);
  assert.equal(guidance(rows, 'Create catalog entries "format": "other"'), "");
});

test("matching field names and values cannot connect unrelated activities", () => {
  const prior = observed(2, "Translate brochure locale=ca region=west");
  assert.equal(guidance([prior], "Reconcile invoices locale=ca region=west"), "");
  assert.equal(guidance([prior], "Reconcile invoices locale=ca region=east"), "");
});

test("a solved use that required extra work does not prove a failed field", () => {
  const prior = observed(2, "Export summary country=IE zone=west");
  const slow = observed(3, "Export summary country=PL zone=east",
    { ...rejected, outcome: "solved", summary: "country=PL required a second attempt." });
  const text = guidance([prior, slow], "Export summary country=PL zone=north");
  assert.doesNotMatch(text, /failed|rejected/i);
});

test("the previous setting never overrules a new diagnosis, including if no current value was supplied", () => {
  const prior = observed(2, "导入每日工单，area=South，label=North。");
  const text = guidance([prior], "导入每日工单，上一轮 area=South，label=North。本次待核对。");
  assert.match(text, /诊断/);
  assert.match(text, /原样/);
  assert.doesNotMatch(text, /优先试用/);
});
