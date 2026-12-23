/** Isolated mechanism probes. Scripted displays, self-reports and accounting events
 * are not scored tasks or proof of adoption. All writes use the original file Board. */
import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { withBoardWriter } from "../../../src/internal/adapters/learning-store/file-event-store.js";
import { contentHashOf } from "../../../src/internal/learning/control/hash.js";
import { methodUsageOf } from "../../../src/internal/learning/control/method-usage.js";
import { createMethodBoard, type MethodArchivePort, type MethodCard } from "../../../src/internal/learning/agent/subsystems/method/index.js";
import { nicheOf } from "../../../src/internal/learning/agent/subsystems/method/domain/niche.js";
import { createMethodBoardWriter, variantsOf } from "../../../src/internal/learning/agent/subsystems/method/adapters/board-writer.js";
import { correctExperience } from "../../../src/internal/learning/agent/subsystems/method/adapters/experience-correction.js";
import { projectMethodCentralFeedbackChanges } from "../../../src/internal/learning/agent/subsystems/method/adapters/central-feedback-changes.js";
import { methodCentralFeedbackFromBoard } from "../../../src/internal/learning/agent/subsystems/method/adapters/central-history.js";
import { at, load, scope } from "./store.js";

const card: MethodCard = {
  schemaVersion: 1, hint: "Check that the resolved input path is within the workspace.",
  appliesWhen: { tools: ["read_file"] }, labels: ["containment"], family: "containment",
  lineage: { createdFrom: { turnId: "probe:origin", beat: 1, reason: "containment" } },
};
const versionId = "method:" + contentHashOf(card);
const proposalId = "proposal:revision", issueId = "issue:revision", nicheId = nicheOf(card);

async function seed(root: string) {
  await mkdir(root);
  const writer = createMethodBoardWriter(root);
  const saved = await writer.commitCard({ card, versionId, proposalId, nicheId,
    writeId: "seed:revision", evidenceId: "admission:revision", sample: "read_file:outside", observedAt: at(0) });
  if (!saved.ok) throw new Error(saved.reason + " " + saved.detail);
  return writer;
}

function service(archive: MethodArchivePort, step: number) {
  return createMethodBoard({
    archive, now: () => at(step),
    emit: (_, event) => {
      if (event.degraded) throw new Error("revision probe degraded: " + event.reason);
    },
  });
}

// Inject only the transport receipt and its self-report. The production service
// selects the actual method, derives exposure identity and settles each turn.
async function display(archive: MethodArchivePort, step: number, helped: boolean) {
  const board = service(archive, step);
  const turnId = "probe:" + step;
  const request = { turnId, beat: 1, attemptId: "attempt:" + step };
  const slot = await board.requestSlot({ turnId, beat: 1, toolNames: ["read_file"] });
  if (slot?.receipts.length !== 1 || slot.receipts[0]?.versionId !== versionId) {
    throw new Error("probe requires one matching method");
  }
  await board.recordFielding({ ...request, receipts: slot.receipts });
  await board.recordFeedback({ ...request, items: [{ versionId, helped }],
    context: { taskId: turnId, opportunityId: "use:" + step, features: { tool: "read_file" },
      situation: "Inspect the path of an input file." } });
  await board.endTurn(turnId);
}

async function reports(root: string, mode: "revised" | "direct") {
  const writer = await seed(root);
  const report = await withBoardWriter(root, board => board.apply({
    type: "coordinate_learning", commandId: "register:revision", issuedAt: at(0),
    action: { kind: "report", scope, issueId, problemKey: "scope:revision", report: {
      reportId: "report:revision", source: { subsystem: "method", taskId: "probe:origin", versionId },
      facts: ["scope:" + nicheId], evidenceRefs: ["admission:revision"],
    } },
  }));
  if (!report.ok) throw new Error(report.reason);

  await display(writer, 1, mode === "revised");
  if (mode === "revised") {
    const first = (await load(root)).feedbacks[0]?.observation;
    if (first?.outcome !== "helped") throw new Error("missing initial positive report");
    await correctExperience(root, writer, () => at(2), first.observationId, "unhelpful", "recheck:scope");
  }
  // Both histories now report exactly the same result, before any promotion.
  await display(writer, 3, true);
  await display(writer, 4, false);
  return readReports(root);
}

async function readReports(root: string) {
  const state = await load(root);
  const nativeChanges = projectMethodCentralFeedbackChanges(state, { scope });
  const frame = methodCentralFeedbackFromBoard(state, { scope, issueId, nativeChanges });
  const usage = methodUsageOf(state).get(versionId);
  const variant = variantsOf(state).find(item => item.versionId === versionId);
  if (!frame || !usage || !variant || variant.ledger.helpedCount === undefined) {
    throw new Error("missing native feedback or retention projection");
  }
  const current = frame.records.filter(row => row.kind === "method_assessment");
  const outcomes = current.map(({ factRef, exposureId, outcome, source, adoption }) =>
    ({ factRef, exposureId, outcome, source, adoption }));
  return {
    boardHash: contentHashOf(state), rawFeedback: state.feedbacks.length, fielded: usage.turns.size,
    centralCurrentHash: contentHashOf(outcomes), centralAssessments: current.length,
    centralCorrections: nativeChanges.filter(row => row.kind === "correction").length,
    centralHelped: current.filter(row => row.outcome === "helped").length,
    adopted: current.filter(row => row.adoption === "adopted").length,
    usageHelped: usage.helpedTurns.size, archiveHelped: variant.ledger.helpedCount,
    middle: Number(variant.layer === "middle"), stable: Number(variant.layer === "stable"),
  };
}

// Separate ledger path. A false self-report must never double as a counterexample.
async function accounts(root: string, initialSupport: 0 | 1) {
  const writer = await seed(root);
  const samples = [];
  for (let step = 0; step <= 6; step++) {
    if (step || initialSupport) {
      const result = await writer.recordAccount({ writeId: "record:" + step, evidenceId: "evidence:" + step,
        proposalId, outcome: step === 0 ? "supports" : "counterexamples",
        samples: step === 0 ? [] : ["read_file:outside"], observedAt: at(step + 1) });
      if (!result.ok) throw new Error(result.reason);
    }
    if (![0, 1, 2, 6].includes(step)) continue;
    const state = await load(root);
    const variant = variantsOf(state).find(item => item.versionId === versionId);
    if (!variant) throw new Error("missing accounted variant");
    const slot = await service(writer, step + 1).requestSlot({
      turnId: "selection:" + step, beat: 1, toolNames: ["read_file"],
    });
    const { supports, counterexamples } = variant.ledger;
    samples.push({ supports, counterexamples, dormant: Number(variant.ledger.state === "dormant"),
      selected: Number(slot?.receipts.some(row => row.versionId === versionId) === true),
      boardHash: contentHashOf(state) });
  }
  return samples;
}

export async function revisionProbe(root: string) {
  await mkdir(root, { recursive: true });
  if ((await readdir(root)).length) throw new Error("revision probe requires fresh scratch");
  return {
    syntheticSelfReports: {
      revised: await reports(join(root, "revised"), "revised"),
      direct: await reports(join(root, "direct"), "direct"),
    },
    syntheticAccounts: {
      unsupported: await accounts(join(root, "unsupported"), 0),
      supported: await accounts(join(root, "supported"), 1),
    },
  };
}
