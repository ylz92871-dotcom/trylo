/** Read-only diagnosis of explicitly selected offline Boards. No CLI session or provider is started. */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const defaultBuild = fileURLToPath(new URL("../../dist/", import.meta.url));
const USAGE = "node scripts/learning/central-replay.mjs [--build <compiled-root>] --board <archive-dir> [--board <archive-dir> ...]";

export async function loadReaders(build = defaultBuild) {
  const compiled = file => import(pathToFileURL(path.resolve(build, "internal", file)).href);
  const [store, log, snapshot, checkpoint, runtime, organization, registrations, tool, feedback] = await Promise.all([
    compiled("adapters/learning-store/file-event-store.js"),
    compiled("adapters/learning-store/board-replay.js"),
    compiled("adapters/learning-store/board-snapshot.js"),
    compiled("adapters/learning-store/replay-checkpoint.js"),
    compiled("learning/central/runtime/records.js"),
    compiled("learning/central/organization/records.js"),
    compiled("integration/learning-allocation/response-registration.js"),
    compiled("learning/agent/subsystems/tool/runtime/tool-task-feedback.js"),
    compiled("learning/agent/subsystems/tool/domain/evolution/task-feedback.js"),
  ]);

  return { createBoardReader: store.createBoardReader, log: log.BOARD_LOG_FILE, snapshot: snapshot.BOARD_SNAPSHOT_FILE,
    checkpoint: checkpoint.REPLAY_CHECKPOINT_FILE, readCentralRuntimeCompletedIndex: runtime.readCentralRuntimeCompletedIndex,
    readOrganizationRecords: organization.readOrganizationRecords, decodeToolTaskFeedbackArtifact: feedback.decodeToolTaskFeedbackArtifact,
    centralResponseRegistrationsOf: registrations.centralResponseRegistrationsOf, taskFeedbackFromBoard: tool.taskFeedbackFromBoard,
    toolFeedbackIsExternal: feedback.toolFeedbackIsExternal };
}

async function fingerprint(file) {
  const hash = createHash("sha256");
  let last;
  try {
    for await (const chunk of createReadStream(file)) {
      hash.update(chunk);
      last = chunk.at(-1);
    }
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  }

  return { sha256: hash.digest("hex"), incompleteLine: last !== undefined && last !== 10 };
}

async function archiveIdentity(root, readers) {
  const [log, snapshot, checkpoint] = await Promise.all([readers.log, readers.snapshot, readers.checkpoint]
    .map(file => fingerprint(path.join(root, file))));
  if (!log && !snapshot) throw new Error("missing_archive");
  return { logSha256: log?.sha256 ?? null, snapshotSha256: snapshot?.sha256 ?? null,
    checkpointSha256: checkpoint?.sha256 ?? null, discardedTornLogTail: log?.incompleteLine ?? false };
}

export async function replayArchive(root, readers) {
  const before = await archiveIdentity(root, readers);
  const loaded = await readers.createBoardReader(root).load();
  if (!loaded.ok) throw new Error(loaded.reason);
  const report = summarizeBoard(loaded.state, readers);
  const after = await archiveIdentity(root, readers);
  if (JSON.stringify(before) !== JSON.stringify(after)) throw new Error("archive_changed_during_replay");
  return { ...before, ...report };
}

function tally(rows, field, labels) {
  const result = Object.fromEntries(labels.map(label => [label, 0]));
  for (const row of rows) {
    if (!Object.hasOwn(result, row[field])) throw new Error("unsupported_feedback_category");
    result[row[field]]++;
  }
  return result;
}

function organizationSummary(views) {
  const kinds = ["progress", "cost", "adoption", "outcome", "correction"];
  const effective = views.flatMap(view => view.feedback.map(row => row.value.result));
  const outcomes = effective.filter(row => row.kind === "outcome");
  // A shared cost or observation can be attached to more than one decision.
  // Keep its native unit scoped, even when separate Boards reused identical IDs.
  const units = views.flatMap(view => [...new Map(view.feedback.map(({ value }) =>
    [JSON.stringify([value.result.kind, value.unitRef]), value.result])).values()]);
  return {
    decisions: views.reduce((count, view) => count + view.decisions.length, 0),
    historyCount: views.reduce((count, view) => count + view.feedbackHistory.length, 0),
    feedback: tally(effective, "kind", kinds),
    distinctUnits: tally(units, "kind", kinds),
    adoptionStates: tally(effective.filter(row => row.kind === "adoption"), "state", ["used", "not_observed", "withdrawn"]),
    outcomeStates: tally(outcomes, "state", ["observed", "pending", "unknown"]),
    observedAttribution: tally(outcomes.filter(row => row.state === "observed"), "attribution", ["unknown", "source_reported"]),
  };
}

function usage(rows) {
  const totals = { reportedCalls: 0, reportedTokens: 0, unknownCalls: 0, unknownReservedTokens: 0,
    unsettledCalls: 0, unsettledReservedTokens: 0 };
  for (const row of rows) {
    if (row.usage?.kind === "reported") {
      totals.reportedCalls++;
      totals.reportedTokens += row.usage.totalTokens;
    } else if (row.usage?.kind === "unknown") {
      totals.unknownCalls++;
      totals.unknownReservedTokens += row.maxTokens;
    } else {
      totals.unsettledCalls++;
      totals.unsettledReservedTokens += row.maxTokens;
    }
  }
  return totals;
}

function spendingSummary(budgets, grants) {
  const accounting = budgets.flatMap(budget => budget.accounting ?? []);
  const domains = new Map();
  for (const grant of grants) {
    const domain = grant.domain ?? "collaboration";
    if (!domains.has(domain)) domains.set(domain, []);
    for (const reservation of grant.reservations) domains.get(domain).push(reservation);
  }
  return {
    central: usage(accounting.filter(row => row.owner.kind === "central_deliberation")),
    user: usage(accounting.filter(row => row.owner.kind === "user_learning")),
    native: Object.fromEntries([...domains].map(([domain, rows]) => [domain, usage(rows)])),
  };
}

function toolSummary(board, readers) {
  const uses = board.toolUses ?? [];
  // Enumerate assessments first. Starting with uses would hide orphan reports;
  // the domain reader checks their exact immutable version and use bindings.
  const versions = new Set();
  for (const asset of board.assets) {
    if (asset.kind !== "workflow" || asset.content?.type !== "tool_task_feedback") continue;
    const artifact = readers.decodeToolTaskFeedbackArtifact(asset.content);
    if (!artifact) throw new Error("invalid_tool_feedback_asset");
    versions.add(artifact.feedback.versionId);
  }
  const assessments = [...versions].flatMap(version => {
    const feedback = readers.taskFeedbackFromBoard(board, version);
    if (!feedback.ok) throw new Error(feedback.code);
    return feedback.records;
  });
  const linked = new Set(assessments.filter(readers.toolFeedbackIsExternal).flatMap(record => record.useIds));
  const outcomes = ["solved", "partial", "unsolved", "unknown"];
  return {
    uses: uses.length,
    returned: uses.filter(use => use.execution === "returned").length,
    unverifiedUses: uses.filter(use => use.quality === "unverified").length,
    withExternalAssessment: uses.filter(use => linked.has(use.useId)).length,
    assessmentsBySource: tally(assessments, "source", ["model", "personal_agent", "collaboration", "user", "verifier"]),
    verifierOutcomes: tally(assessments.filter(item => item.source === "verifier"), "outcome", outcomes),
    userOutcomes: tally(assessments.filter(item => item.source === "user"), "outcome", outcomes),
  };
}

export function summarizeBoard(board, readers) {
  const facts = board.rewardV2Facts ?? [], budgets = board.centralLearningBudgets ?? [], grants = board.centralLearningGrants ?? [];
  const scopes = [...new Set([...budgets, ...grants, ...facts.filter(fact => fact.algorithmVersion.startsWith("central-"))]
    .map(row => row.scope))];
  const views = scopes.map(scope => readers.readOrganizationRecords(facts, scope, board.sequence));
  const operations = scopes.flatMap(scope => readers.readCentralRuntimeCompletedIndex(facts, scope, board.sequence));
  const dispatches = operations.filter(row => row.completed.operation.kind === "dispatch");
  const registrations = scopes.map(scope => {
    const result = readers.centralResponseRegistrationsOf(board, scope);
    if (result.status !== "ready") throw new Error(result.reason);
    return result.value.length;
  });
  return {
    boardSequence: board.sequence,
    organization: organizationSummary(views),
    runtime: {
      completedConsults: operations.filter(row => row.completed.operation.kind === "consult").length,
      completedDispatches: dispatches.length,
      dispatchWithFrame: dispatches.filter(row => row.work !== undefined).length,
      registeredComparisonWindows: registrations.reduce((a, b) => a + b, 0),
    },
    spending: spendingSummary(budgets, grants),
    tool: toolSummary(board, readers),
  };
}

async function main() {
  const { values } = parseArgs({ options: { build: { type: "string" }, board: { type: "string", multiple: true } } });
  if (!values.board?.length || values.board.some(root => !root.trim())) {
    process.stderr.write(USAGE + "\n");
    process.exitCode = 2;
    return;
  }

  const readers = await loadReaders(values.build);
  const archives = [];
  for (const root of values.board) archives.push(await replayArchive(path.resolve(root), readers));
  process.stdout.write(JSON.stringify({ archives }, null, 2) + "\n");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
