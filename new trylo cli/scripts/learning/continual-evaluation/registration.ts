import { centralPursuitTreatmentRef } from "../../../src/internal/learning/control/decision/pursuit-resource-model.js";
import { contentHashOf } from "../../../src/internal/learning/control/hash.js";
import { centralResponseRegistrationsOf, createCentralResponseWindowDraft } from "../../../src/internal/integration/learning-allocation/response-registration.js";
import { createCentralPursuitObservationDraft, readCentralPursuitObservations } from "../../../src/internal/integration/learning-allocation/pursuit-observations.js";
import { buildCentralResponseHistoryFromBoard } from "../../../src/internal/integration/learning-allocation/response-source.js";
import { type Plan, controls } from "./protocol.js";
import { append, load, scope } from "./store.js";

const target = { key: "policy:D-vs-B", utilityUnit: "first-complete", referenceKey: "heldout:continual",
  baselineRuleKey: "fixed:ordinary-rework", windowRef: "window:one-task", estimand: "learning_policy_response" } as const;

// This Board is owned by the evaluator. It never becomes an arm's learning input.
function pair(row: Plan["tasks"][number], registration: string) {
  const unitId = row.id, conditionRef = contentHashOf({ row, registration });
  const offer = { offerId: "offer:" + unitId, owner: { plane: "agent", domain: "prompt" },
    policyRef: "continuous:" + registration, reserve: { tokens: controls.perTask, calls: 2, steps: 2 },
    maxPromptChars: controls.slotChars } as const;
  const grantId = "planned:" + unitId, stageRef = "stage:" + unitId;
  const initial = createCentralPursuitObservationDraft({
    scope, unitId, conditionRef, grantId, stageRef, sourceRef: "plan:" + registration, revisionRef: "pending:" + unitId,
    treatmentRef: centralPursuitTreatmentRef(offer), outcome: "pending",
    objective: { instanceId: "check:" + unitId, criterion: "checker_verified", definitionRef: "first-complete",
      familyRef: row.family, familySourceRef: "plan:" + registration },
  });
  if (initial.status !== "ready") throw new Error(initial.reason);
  const window = createCentralResponseWindowDraft({
    unitId, grantId, measurementIds: ["pair:" + unitId],
    comparison: { kind: "learning_policy_vs_frozen_baseline", assignmentRef: initial.value.id,
      registrationRef: "plan:" + registration, baselineRuleKey: target.baselineRuleKey },
    opportunity: { opportunityId: "opportunity:" + unitId, scope, targetRef: target.key,
      instanceRef: stageRef, sourceRef: "input:" + row.inputHash, stage: "initial", conditionRef,
      baselineRef: "B:" + registration, windowRef: target.windowRef, offer },
  }, target, { scope, experimentRef: "continual:" + registration, experimentVersion: "1", conditionHash: conditionRef,
    utilityUnit: target.utilityUnit, deltaBounds: { minimum: -1, maximum: 1, sourceRef: "binary:pass" },
    policyFamilyRef: "method:continuous", familySourceRef: "plan:" + registration });
  if (window.status !== "ready") throw new Error(window.reason);
  return [window.value, initial.value];
}

export async function register(root: string, plan: Plan) {
  const facts = plan.tasks.flatMap(row => pair(row, plan.registration));
  await append(root, facts, 0);
  const board = await load(root);
  const records = centralResponseRegistrationsOf(board, scope);
  const pending = readCentralPursuitObservations(board, scope);
  if (records.status !== "ready") throw new Error(records.reason);
  if (pending.status !== "ready") throw new Error(pending.reason);
  if (records.value.length !== plan.tasks.length || pending.heads.length !== plan.tasks.length) {
    throw new Error("missing assignment");
  }
  const windows = records.value.map(({ factId, window, protocol }, i) => {
    const assignment = pending.observations[i];
    if (!assignment || assignment.unitId !== plan.tasks[i]?.id || window.unitId !== assignment.unitId ||
        assignment.sequence <= window.registeredAtSequence || assignment.outcome !== "pending" ||
        window.comparison.kind !== "learning_policy_vs_frozen_baseline" ||
        window.comparison.assignmentRef !== pending.heads[i]?.factId || !protocol) throw new Error("assignment binding");
    // Deliberately no fabricated grant, deployment, provider bill or production measurement.
    const read = buildCentralResponseHistoryFromBoard({ board, target, windows: [window], measurementPolicy: {
      scope, utilityUnit: target.utilityUnit, experimentRef: protocol.experimentRef,
      experimentVersion: protocol.experimentVersion, conditionHash: protocol.conditionHash,
    } });
    return { id: window.unitId, factId, assignment: window.comparison.assignmentRef,
      registered: window.registeredAtSequence, assigned: assignment.sequence,
      productionHistory: read.status === "ready" ? "ready" : read.reason };
  });
  return { contrast: target, sequence: board.sequence, windows };
}
