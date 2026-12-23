import { buildOrganizationRecord, readOrganizationRecords } from "../../../src/internal/learning/central/organization/records.js";
import { createMethodBoardWriter } from "../../../src/internal/learning/agent/subsystems/method/adapters/board-writer.js";
import { contentHashOf } from "../../../src/internal/learning/control/hash.js";
import { type Arm, type History, type Source, initial } from "./protocol.js";
import { type Slot, commit, select, snapshot } from "./method.js";
import { discovery } from "./cases/corpus.js";
import { controlled } from "./cases/respond.js";
import { lessons } from "./cases/lessons.js";
import { judge } from "./cases/judge.js";
import { append, at, load, scope } from "./store.js";

export function origins() {
  return new Map<string, Source>(initial.map(item => ["proposal:" + item.id, "seed"]));
}

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

// Only a training task may reach this boundary. These are controlled observations,
// not a provider's helped verdict, a learned grant, or an autonomous central decision.
async function observe(root: string, row: History, error: string | null) {
  const decisionRef = "inspect:" + row.id, sourceRefs = ["fixture:" + row.id];
  const decision = buildOrganizationRecord(scope, {
    kind: "decision", decisionRef, purposeRef: "study:" + row.family,
    context: { purpose: "Review a discovery task", conditionKeys: [row.family], known: [], residual: [] },
    program: { programRef: "controlled:review", depth: "single", timing: "now" },
    expectation: { change: "Identify a repeatable discrepancy", uncertainties: ["transfer"] },
    alternatives: [], issueRefs: [], stageRefs: [], experienceUse: null, sourceRefs,
  });
  const feedback = buildOrganizationRecord(scope, {
    kind: "feedback", decisionRef, unitRef: "history:" + row.id, supersedes: null, sourceRefs,
    result: error === null ? { kind: "progress", summary: "No discrepancy found", remaining: [], resultRefs: sourceRefs }
      : { kind: "correction", statement: row.source + " discrepancy " + error, conditions: row.condition },
  });
  await append(root, [decision, feedback], row.afterStep);
  const state = await load(root);
  const view = readOrganizationRecords(state.rewardV2Facts ?? [], scope, state.sequence);
  const read = view.feedback.find(item => item.factId === feedback.id);
  if (!read) throw new Error("lost training feedback");
  return { ref: read.factId, correction: read.value.result.kind === "correction", central: bytes(decision),
    review: bytes(feedback) };
}

async function onDisplay(root: string, row: History, slot: Slot, outcome: "supports" | "counterexamples" | null) {
  if (!slot.version || !slot.proposal || !slot.niche) return;
  const writer = createMethodBoardWriter(root), observedAt = at(row.afterStep);
  const used = await writer.recordUse({ writeId: row.id, versionId: slot.version, exposureId: "controlled:" + row.id,
    scope: slot.niche, proposalId: slot.proposal, turnId: row.id, beat: 1, requestId: "trial:" + row.id, observedAt });
  if (!used.ok) throw new Error(used.reason);
  if (outcome === null) return;
  const written = await writer.recordAccount({ writeId: row.id, evidenceId: "critique:" + row.id,
    proposalId: slot.proposal, outcome, samples: [row.id], observedAt });
  if (!written.ok) throw new Error(written.reason);
}

export const idle = { central: 0, research: 0, review: 0, maintenance: 0 };
export const historyReservation = 16000;

export async function train(state: { root: string; arm: Arm; sources: Map<string, Source> }, row: History,
    completedStep: number, available: number) {
  const { arm, root, sources } = state;
  if (row.afterStep !== completedStep || !discovery.some(h => h === row)) throw new Error("unreleased history");
  const base = { id: row.id, afterStep: completedStep, family: row.family, condition: row.condition, source: row.source };
  if (arm !== "D" && arm !== "E") return { ...base, status: "disabled", cost: idle };
  if (available < historyReservation) return { ...base, status: "unfunded", cost: idle };

  const slot = await select(root, arm, row, sources);
  const reply = controlled(structuredClone(row.input), slot.hint, null);
  const research = bytes([row.input, slot.message, reply]);
  const prior = { ...base, selected: slot.version, adoption: reply.adoption, replyHash: contentHashOf(reply) };
  // E performs the same work, but gets no user label or correction.
  if (arm === "E" && row.source === "user") {
    await onDisplay(root, row, slot, null);
    return { ...prior, status: "withheld", cost: { ...idle, research, maintenance: bytes(prior) } };
  }
  const verdict = judge(row, reply.final, "completed");
  const event = await observe(root, row, verdict.error);
  const critique = reply.adoption === "used" ? (verdict.pass ? "supports" : "counterexamples") : null;
  await onDisplay(root, row, slot, critique);

  // Candidate prose is a predeclared controlled response. Only promote a proposal
  // to the experimental archive after replay on its own past input.
  const hint = event.correction ? lessons[row.family][row.condition] : null;
  const recheck = hint && controlled(structuredClone(row.input), hint, null);
  const accepted = recheck && judge(row, recheck.final, "completed").pass;
  const version = accepted && hint ? await commit(root, { ...row, hint }, completedStep) : null;
  if (version) sources.set("proposal:" + row.id, row.source);
  const after = await snapshot(root);
  const cost = { central: event.central, research: research + (hint ? bytes([row.input, hint, recheck]) : 0),
    review: event.review + bytes(verdict), maintenance: bytes([prior, version, after]) };
  if (Object.values(cost).reduce((a, b) => a + b) > historyReservation) throw new Error("study reservation exceeded");
  return { ...prior, status: version ? "admitted" : hint ? "rejected" : "observed", event, critique,
    error: verdict.error, version, cost };
}
export type Training = Awaited<ReturnType<typeof train>>;
