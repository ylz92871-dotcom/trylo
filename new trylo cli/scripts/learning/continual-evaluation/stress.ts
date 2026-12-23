import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import { isDeepStrictEqual } from "node:util";
import { loadReaders, replayArchive } from "../central-replay.mjs";
import { createBoardReader } from "../../../src/internal/adapters/learning-store/file-event-store.js";
import { readBoardLog, type BoardReplayReport } from "../../../src/internal/adapters/learning-store/board-replay.js";
import { contentHashOf, sha256Hex } from "../../../src/internal/learning/control/hash.js";
import { readOrganizationRecords, retrieveOrganizationExperience } from "../../../src/internal/learning/central/organization/index.js";
import type { CentralDeliberationRequest, CentralRuntimeMaterial } from "../../../src/internal/learning/central/runtime/contracts.js";
import {
  centralOrganizationQueryRef, deliveredOrganizationRecallPacket, readCentralOrganizationMemory,
} from "../../../src/internal/integration/central-learning/runtime-organization-memory.js";
import { centralDeliberationMessages } from "../../../src/internal/integration/central-learning/deliberation-prompt.js";
import { stageHistory, stressScope, type StressSize } from "./stress-history.js";

export { stressSizes } from "./stress-history.js";

const purpose = "manifest";

/** Only render the production messages. No transport, funding, exposure or receipt. */
function prepareMessages(organization: readonly CentralRuntimeMaterial[], boardSequence: number, recallRef: string) {
  const capacity = { tokens: 32000, calls: 1, steps: 1 };
  const budgetId = "budget:stress";
  const request: CentralDeliberationRequest = {
    schemaVersion: 1, scope: stressScope, budgetId, boardSequence,
    configuration: { schemaVersion: 1, configurationRef: "configuration:synthetic", authorizationRef: "authorization:synthetic",
      allowance: { schemaVersion: 2, unit: "total_model_tokens", maxTokens: capacity.tokens, maxCalls: capacity.calls,
        maxSteps: capacity.steps, maxPromptChars: 100000 } },
    resources: { boardSequence, budgetId, limits: capacity, occupied: { tokens: 0, calls: 0, steps: 0 },
      available: capacity, status: "available", holdReason: null },
    stateRef: "state:synthetic", state: { schemaVersion: 1, scope: stressScope, intents: [],
      completed: [], running: [], materials: [], consumedSourceRefs: [] },
    opportunities: [], materials: [], organization,
    operation: { kind: "think", operationId: "operation:synthetic", purpose,
      expectedChange: "Check current batch conditions", sourceRefs: [recallRef] },
  };
  return centralDeliberationMessages(request, []);
}

async function coldRead(root: string, size: StressSize) {
  const reports: BoardReplayReport[] = [];
  const result = await createBoardReader(root, { observeReplay: report => reports.push(report) }).load();
  if (!result.ok) throw new Error(result.reason);
  const report = reports[0];
  if (report?.mode !== "cold" || report.reducedRecords !== size || result.state.sequence !== size) {
    throw new Error("incomplete cold stress replay");
  }
  return { facts: result.state.rewardV2Facts ?? [], report };
}

async function diagnostic(root: string, size: StressSize, sha256: string, readers: Awaited<ReturnType<typeof loadReaders>>) {
  const reports: BoardReplayReport[] = [];
  const summary = await replayArchive(root, { ...readers,
    createBoardReader: () => createBoardReader(root, { observeReplay: report => reports.push(report) }) });
  const report = reports[0];
  const { decisions, historyCount, distinctUnits } = summary.organization;
  if (!report || summary.logSha256 !== sha256 || summary.discardedTornLogTail || summary.boardSequence !== size
    || decisions * 5 !== size || historyCount !== decisions * 3 || distinctUnits.correction !== decisions || distinctUnits.cost !== decisions) {
    throw new Error("stress diagnostic history mismatch");
  }
  return { report, decisions, historyCount, distinctUnits };
}

/** These are overlapping probes, not additive stages. A reader-cold Board may
 * be in the OS cache. The native source read repeats validation and retrieval. */
export async function runStress(size: StressSize, scratchRoot: string, now = () => performance.now()) {
  const readers = await loadReaders(fileURLToPath(new URL("../../../src/", import.meta.url)));
  const { root, sha256, logBytes } = await stageHistory(size, scratchRoot);
  const rawStart = now();
  const raw = await readBoardLog(root);
  const rawRead = now() - rawStart;
  if (raw.length !== logBytes || sha256Hex(raw.toString("utf8")) !== sha256) throw new Error("stress log mismatch");

  const start = now();
  const { facts, report } = await coldRead(root, size);
  const loaded = now();
  const projection = readOrganizationRecords(facts, stressScope, size);
  const projected = now();
  const materials = await readCentralOrganizationMemory({ boardRoot: root, scope: stressScope, enabled: () => true },
    centralOrganizationQueryRef(purpose), new AbortController().signal);
  const retrieved = now();
  const body = materials?.find(row => row.ref.startsWith("organization-recall:"));
  if (!materials || !body) throw new Error("missing native recall material");
  const packet = deliveredOrganizationRecallPacket(body, stressScope, materials);
  if (!packet || packet.query.purpose !== purpose) throw new Error("invalid native recall material");
  const bound = now();
  const selected = retrieveOrganizationExperience(projection, packet.query);
  const filtered = now();
  const messages = prepareMessages(materials, size, packet.recallRef);
  const packed = now();
  const replay = await diagnostic(root, size, sha256, readers);
  const replayed = now();

  const wire: unknown = JSON.parse(messages.find(message => message.role === "user")?.content ?? "null");
  if (!isDeepStrictEqual(packet, selected) || !wire || typeof wire !== "object" || !("organization" in wire)
    || !isDeepStrictEqual(wire.organization, materials)) throw new Error("inconsistent prepared recall material");

  return {
    size, sha256, logBytes, cold: report, replay, scoredTasks: 0, providerRequests: 0,
    knowledge: projection.knowledge.length, query: packet.query, recallRef: packet.recallRef,
    selected: packet.entries.map(entry => entry.factId), remaining: packet.navigation?.remainingEntries ?? null,
    correctedHeads: packet.entries.filter(entry => entry.evidenceRevisions.some(revision =>
      entry.evidence.some(row => row.factId === revision.effectiveFactId && row.value.supersedes === revision.citedFactId))).length,
    materialChars: body.text.length, promptChars: messages.reduce((n, message) => n + message.content.length, 0),
    promptHash: contentHashOf(messages),
    timingMs: { rawRead, coldReplay: loaded - start, project: projected - loaded, nativeRecall: retrieved - projected,
      bindPacket: bound - retrieved, selectAndRender: filtered - bound, prepareMessages: packed - filtered, diagnostic: replayed - packed },
  };
}
