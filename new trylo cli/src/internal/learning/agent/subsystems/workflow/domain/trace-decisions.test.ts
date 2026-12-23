import assert from "node:assert/strict";
import test from "node:test";
import { contentHashOf } from "../../../../control/hash.js";
import type { WorkflowLearningRequest, WorkflowStep, WorkflowTrace } from "./trace-contracts.js";
import { learnWorkflow, replayPreviousWorkflow } from "./trace-learn.js";
import { parseWorkflowLearningArtifact, parseWorkflowLearningRequest } from "./trace-parse.js";
import { windowWorkflowHistory } from "./trace-window.js";

const task = { scope: "project:report", taskFamily: { id: "report", intentClass: "assemble", checkKind: "acceptance" as const } };
const checked = ["inspect", "prepare", "verify"];
const reordered = ["prepare", "inspect", "verify"];
const shortcut = ["prepare", "verify"];

function observation(traceId: string, order: readonly string[], outcome: "success" | "failure" = "success", format = "csv"): WorkflowTrace {
  return { ...task, traceId, schemaVersion: 1, source: "imported", outcome, conditions: { format }, conditionEvidenceRefs: [traceId + ":input"],
    steps: order.map((nodeId, index) => ({ nodeId, input: nodeId === "verify" ? "draft" : "raw",
      output: nodeId === "prepare" ? "draft" : "report", dependsOn: nodeId === "verify" ? ["prepare"] : [],
      status: outcome === "failure" && index === order.length - 1 ? "failed" : "passed",
      check: "node check-" + nodeId, evidenceRefs: [traceId + ":" + index] })) };
}

function request(traces: readonly WorkflowTrace[], maxRounds = 4): WorkflowLearningRequest {
  return { ...task, requestId: "trace-decisions", collect: true, subsystem: "workflow", traces,
    budget: { maxEpisodes: 16, maxSteps: 100, maxTokens: 32000, maxRounds } };
}

function learn(input: WorkflowLearningRequest) {
  const parsed = parseWorkflowLearningRequest(input);
  assert.ok(parsed.ok, JSON.stringify(parsed));
  const learned = learnWorkflow(parsed.value);
  assert.ok(learned.ok, JSON.stringify(learned));
  assert.deepEqual(parseWorkflowLearningArtifact(learned.value), learned);
  return learned.value;
}

test("a failed sequence penalizes the observed order while preserving the alternate failure lesson", () => {
  const result = learn(request([observation("first", checked), observation("late", reordered, "failure"), observation("last", reordered)]));
  assert.deepEqual(result.nodes.map(node => node.id), checked);
  assert.equal(result.branches?.[0]?.statistics.failures, 0);
  assert.deepEqual(result.negativeEvidenceRefs, ["late"]);
  assert.ok(result.recovery.some(item => item.evidenceRefs.includes("late:2")));
});

test("independent successful orders protect the same checkpoints without pooling execution costs or inventing a path", () => {
  const a = observation("one", checked), b = observation("two", reordered);
  const trial = observation("fast", shortcut);
  for (const rounds of [1, 4]) {
    const elected = learn(request([a, b, trial], rounds));
    assert.deepEqual(elected.nodes.map(node => node.id), reordered);
    assert.deepEqual(elected.positiveEvidenceRefs, ["two"]);
    assert.equal(elected.branches?.[0]?.statistics.samples, 1);
  }

  const oneFailed = learn(request([a, b, observation("refuted", checked, "failure"), trial]));
  assert.deepEqual(oneFailed.nodes.map(node => node.id), reordered);
  assert.equal(oneFailed.branches?.[0]?.statistics.failures, 0);
  assert.deepEqual(oneFailed.negativeEvidenceRefs, ["refuted"]);
});

test("a receipt alias, changed input, or shared write cannot corroborate an alternate order", () => {
  const a = observation("one", checked), b = observation("two", reordered);
  const change = (trace: WorkflowTrace, id: string, updates: Partial<WorkflowStep>) => ({ ...trace,
    steps: trace.steps.map(step => step.nodeId === id ? { ...step, ...updates } : step) });
  const alternative = observation("fast", shortcut);
  const pairs = [
    [a, change(b, "inspect", { evidenceRefs: ["one:0"] })],
    [a, change(b, "inspect", { input: "different generation" })],
    [change(a, "inspect", { output: "draft" }), change(b, "inspect", { output: "draft" })],
    [change(a, "inspect", { input: "draft" }), change(b, "inspect", { input: "draft" })],
  ];
  for (const pair of pairs) {
    assert.deepEqual(learn(request([...pair, alternative])).nodes.map(node => node.id), shortcut);
  }
});

test("the history window retains alternate-order corroboration when a shortcut competes", () => {
  const history = [observation("first", checked), observation("second", reordered)];
  const nomination = request([observation("fast", shortcut)]);
  const window = windowWorkflowHistory({ request: { ...nomination, budget: { ...nomination.budget, maxEpisodes: 2 } },
    parentVersionId: "parent", history, supportedTraceIds: ["first"] });
  assert.equal(window.ok, false);
  if (!window.ok) assert.equal(window.code, "waiting_evidence_budget");
});

function renamedObservation() {
  const previous = observation("second", checked);
  return { ...previous, steps: previous.steps.map(step => ({ ...step, input: "next/" + step.input, output: "next/" + step.output })) };
}

test("same-order observations retain support across actual file names", () => {
  const history = [observation("first", checked), renamedObservation()];
  const fast = observation("fast", shortcut);
  for (const rounds of [1, 4]) {
    const elected = learn(request([...history, fast], rounds));
    assert.deepEqual(elected.nodes.map(node => node.id), checked);
    assert.deepEqual(elected.positiveEvidenceRefs, ["first", "second"]);
  }
});

test("a renamed same-order witness is still mandatory beside a competing shortcut", () => {
  const history = [observation("first", checked), renamedObservation()];
  const explicit = request([observation("fast", shortcut)]);
  const result = windowWorkflowHistory({ request: { ...explicit, budget: { ...explicit.budget, maxEpisodes: 2 } },
    parentVersionId: "parent", history, supportedTraceIds: ["first"] });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, "waiting_evidence_budget");
});

test("a secondary input overwritten before its consumer cannot corroborate a swapped order", () => {
  const joined = (id: string, order: readonly string[]) => {
    const trace = observation(id, order);
    return { ...trace, steps: trace.steps.map(step => {
      if (step.nodeId === "inspect" || step.nodeId === "replace") return { ...step, output: "catalog" };
      if (step.nodeId === "verify") return { ...step, dependsOn: ["prepare", "inspect"], inputBindings: { prepare: "draft", inspect: "catalog" } };
      return step;
    }) };
  };
  const first = joined("first", ["prepare", "inspect", "verify", "replace"]);
  const shadowed = joined("second", ["prepare", "inspect", "replace", "verify"]);
  const result = learn(request([first, shadowed, observation("trial", shortcut)]));
  assert.deepEqual(result.nodes.map(node => node.id), shortcut);
});

const verifyCorrection = { nodeId: "verify", reason: "Keep the final check", check: "node check-verify", when: { format: "csv" } };

test("a failing corrected order cannot corroborate another order's trial", () => {
  const traces = [observation("first", checked), observation("second", reordered),
    observation("failure", reordered, "failure"), observation("trial", shortcut)];
  const result = learn({ ...request(traces), parentVersionId: "parent", correction: verifyCorrection });
  assert.deepEqual(result.nodes.map(node => node.id), shortcut);
  assert.deepEqual(result.negativeEvidenceRefs, ["failure"]);
});

test("a correction keeps the parent and counterexample without reserving a discredited alternate witness", () => {
  const history = [observation("first", checked), observation("second", reordered), observation("failure", reordered, "failure")];
  const explicit = request([observation("trial", shortcut)]);
  const result = windowWorkflowHistory({ request: { ...explicit, correction: verifyCorrection, budget: { ...explicit.budget, maxEpisodes: 3 } },
    parentVersionId: "parent", history, supportedTraceIds: ["first"] });
  assert.ok(result.ok, JSON.stringify(result));
  assert.deepEqual(result.value.traces.map(trace => trace.traceId), ["first", "failure", "trial"]);
});

test("an optional corrected witness never outlives its failure just because a different check failed later", () => {
  const first = observation("first", checked), second = observation("second", reordered);
  const refuted = observation("refuted", reordered, "failure");
  const unrelated = observation("unrelated", ["audit"], "failure");
  const explicit = request([observation("trial", shortcut)]);
  const result = windowWorkflowHistory({ request: { ...explicit, correction: verifyCorrection, budget: { ...explicit.budget, maxEpisodes: 4 } },
    parentVersionId: "parent", history: [first, refuted, second, unrelated], supportedTraceIds: ["first"] });
  assert.ok(result.ok, JSON.stringify(result));
  const learned = learnWorkflow(result.value);
  assert.ok(learned.ok);
  assert.deepEqual(learned.value.nodes.map(node => node.id), shortcut);
  assert.deepEqual(learned.value.negativeEvidenceRefs, ["refuted", "unrelated"]);
});

test("a frozen V2 decision remains readable as a whole, never mixed with current coverage", () => {
  const input = request([observation("one", checked), observation("two", reordered), observation("fast", shortcut)]);
  const previous = replayPreviousWorkflow(input, "ordered_only");
  assert.ok(previous.ok);
  assert.equal(contentHashOf(previous.value), "3d76c7cf90c8e285f7fb2082c5d1bec588c13109c6ba0e5ef59c043273179a0b");
  assert.deepEqual(parseWorkflowLearningArtifact(previous.value), previous);
  const next = learn(input);
  assert.equal(parseWorkflowLearningArtifact({ ...previous.value, nodes: next.nodes }).ok, false);
});

test("one cheap shortcut cannot drop a repeated checkpoint even in one round, or by aliasing receipts", () => {
  const stable = [observation("one", checked), observation("two", checked)];
  const trial = observation("shortcut", shortcut);
  for (const rounds of [1, 4]) {
    for (const alternatives of [[trial], [trial, { ...trial, traceId: "alias" }]]) {
      const result = learn(request([...stable, ...alternatives], rounds));
      assert.deepEqual(result.nodes.map(node => node.id), checked);
    }
  }

  const confirmed = learn(request([...stable, trial, observation("another", shortcut)]));
  assert.deepEqual(confirmed.nodes.map(node => node.id), shortcut);
  const refuted = learn(request([...stable, trial, observation("failure", checked, "failure")]));
  assert.deepEqual(refuted.nodes.map(node => node.id), shortcut);
});

test("a shorter competing path cannot suppress an explicit correction of an omitted check", () => {
  const corrected = learn({ ...request([observation("seed", checked), observation("quick", shortcut)]), parentVersionId: "base",
    correction: { nodeId: "inspect", reason: "Check the owner", check: "node check-owner", when: { format: "csv" } } });
  assert.equal(corrected.nodes.find(node => node.id === "inspect")?.check, "node check-owner");
  assert.deepEqual(corrected.positiveEvidenceRefs, []);
});

function retries(outcome: "success" | "failure"): WorkflowTrace {
  const trace = observation("retry", [...checked, "verify", "prepare", "verify"], outcome);
  const steps = trace.steps.map((step, index): WorkflowStep => {
    if (index === 2) return { ...step, status: "failed", recoveryTo: "verify" };
    if (index === 3) return { ...step, status: "failed", recoveryTo: "prepare" };
    return step;
  });
  return { ...trace, steps };
}

test("a failed self-retry cannot outrank a later successful repair and fresh check", () => {
  const learned = learn(request([retries("success")]));
  const edge = learned.recovery.find(item => item.afterNode === "verify");
  assert.equal(edge?.goto, "prepare");
  assert.ok(edge.evidenceRefs.includes("retry:3") && edge.evidenceRefs.includes("retry:4") && edge.evidenceRefs.includes("retry:5"));
  assert.ok(learned.recovery.some(item => item.evidenceRefs.includes("retry:2") && item.goto === undefined));
  assert.equal(learned.branches?.[0]?.statistics.reworkSteps, 3);
});

test("failed retries remain lessons without turning a demonstrated dead end into mandatory recovery", () => {
  const result = learn(request([observation("good", checked), retries("failure")]));
  assert.ok(result.recovery.some(item => item.afterNode === "verify"));
  assert.equal(result.recovery.some(item => item.goto !== undefined), false);
  assert.deepEqual(result.negativeEvidenceRefs, ["retry"]);
});

test("repeated non-check failures break a tie without replaying the failed command", () => {
  const wasteful = { ...observation("wasteful", reordered), otherFailures: ["a", "b"].map(toolCallId => ({
    command: "node retry-operation", evidenceRef: "failed:" + toolCallId, toolCallId })) };
  const result = learn(request([observation("clean", checked), wasteful]));
  assert.deepEqual(result.nodes.map(node => node.id), checked);
  assert.deepEqual(result.negativeEvidenceRefs, ["wasteful"]);
  assert.doesNotMatch(JSON.stringify(result.recovery), /retry-operation/);
});

test("another condition's chosen topology cannot displace this branch's support in a tight window", () => {
  const history = [observation("csv", checked), observation("json", shortcut, "success", "json"), observation("csv-trial", shortcut)];
  const nomination = request([]);
  const window = windowWorkflowHistory({ request: { ...nomination, budget: { ...nomination.budget, maxEpisodes: 2 } },
    parentVersionId: "prior", history, supportedTraceIds: ["csv", "json"] });
  assert.ok(window.ok);
  assert.deepEqual(window.value.traces.map(trace => trace.traceId), ["csv", "json"]);
});

test("V2 reads the original bytes of the failed-first recovery but derives a new immutable repair", () => {
  const input = request([retries("success")]);
  const previous = learnWorkflow(input, "legacy_correction");
  assert.ok(previous.ok);
  const hash = "f92a3a0c14a69743363365149d191c7f74db4a311c5f703a5bddeb27224dbd26";
  assert.equal(contentHashOf(previous.value), hash);
  assert.deepEqual(parseWorkflowLearningArtifact(previous.value), previous);

  const repaired = learn(input);
  assert.notEqual(contentHashOf(repaired), hash);
  assert.equal(parseWorkflowLearningArtifact({ ...repaired, branches: previous.value.branches }).ok, false);
});

test("window pressure cannot manufacture a tie between a singleton and a repeatedly supported parent", () => {
  const history = [observation("first", checked), observation("second", checked)];
  const nomination = request([observation("csv-trial", shortcut)]);
  const window = windowWorkflowHistory({ request: { ...nomination, budget: { ...nomination.budget, maxEpisodes: 2 } },
    parentVersionId: "prior", history, supportedTraceIds: ["first", "second"] });
  assert.equal(window.ok, false);
  if (!window.ok) assert.equal(window.code, "waiting_evidence_budget");
});

test("a correction cannot route failure to a checkpoint that needs the failed output", () => {
  const result = learnWorkflow({ ...request([observation("base", checked)]), parentVersionId: "prior",
    correction: { nodeId: "prepare", reason: "inspect", check: "node check-prepare", recoveryTo: "verify" } });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, "invalid_correction");
});

test("a changed check cannot inherit a tie-break from repeated old non-check failures", () => {
  const failures = ["x", "y"].map(toolCallId => ({ toolCallId, command: "node retry", evidenceRef: "old:" + toolCallId }));
  const corrected = (index: number) => learn({
    ...request([observation("one", checked), observation("two", reordered)]
      .map((trace, i) => i === index ? { ...trace, otherFailures: failures } : trace)),
    parentVersionId: "base", correction: { nodeId: "verify", reason: "New check", check: "node check-owner" },
  });
  assert.deepEqual(corrected(0).nodes, corrected(1).nodes);
});

test("an unbound failure with no ordered checkpoints supplies lessons but no path-specific failure", () => {
  const missing: WorkflowTrace = { ...observation("no-steps", [], "failure"),
    otherFailures: [{ toolCallId: "read", command: "node read", evidenceRef: "read:failure" }] };
  const result = learn(request([observation("good", checked), missing]));
  assert.equal(result.branches?.[0]?.statistics.failures, 0);
  assert.deepEqual(result.negativeEvidenceRefs, ["no-steps"]);
  assert.ok(result.recovery.some(lesson => lesson.evidenceRefs.includes("read:failure")));
});
