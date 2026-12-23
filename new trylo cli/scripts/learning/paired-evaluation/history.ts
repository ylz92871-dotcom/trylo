import { isDeepStrictEqual } from "node:util";
import { contentHashOf, sha256Hex } from "../../../src/internal/learning/control/hash.js";
import { taskFeedbackFromBoard } from "../../../src/internal/learning/agent/subsystems/tool/runtime/tool-task-feedback.js";
import { available, record, site, trace, type Site } from "./archive-source.js";
import { check, manifest } from "./checker.js";

const d2 = "tool-organic-d2/";
const runs = {
  learned: "follow-heldout-learned-2026-12-02T20-26-10-599Z",
  readonly: "follow-heldout-readonly-2026-12-02T20-26-13-469Z",
  earlierControl: "follow-unprompted-control-2026-12-02T20-22-38-234Z",
  earlierMount: "follow-unprompted-learned-2026-12-02T20-22-25-351Z",
};
const version = "tool-production_v1_abfb86841a9a3aad9fb5e218dd0bf839a54748e36d2538e76013243d1ed97fe9";
type Trace = Awaited<ReturnType<typeof trace>>;

async function adoption(source: Site, arm: "learned" | "readonly", run: Trace, items: unknown[]) {
  const { state, summary } = await source.board(d2 + "adoption-" + arm);
  const uses = (state.toolUses ?? []).filter(use => use.sessionId === run.result?.sessionId);
  const calls = run.events.filter(e => e.type === "tool_use" && String(e.name).startsWith("learned__"));
  if (arm === "readonly") {
    if (calls.length || uses.length) throw new Error("contaminated readonly arm");
    return { board: summary.logSha256, used: false };
  }

  const call = calls[0], use = uses[0];
  const returned = run.events.find(e => e.type === "tool_result" && e.toolCallId === call?.toolCallId);
  if (calls.length !== 1 || uses.length !== 1 || !call || !use || !returned || use.versionId !== version
    || use.toolCallId !== call.toolCallId || use.execution !== "returned" || call.name !== returned.name
    || returned.status !== "succeeded" || returned.truncated !== false || typeof returned.output !== "string"
    || !isDeepStrictEqual(record(record(call.input).input).items, items)) throw new Error("D2 receipt mismatch");
  const output: unknown = JSON.parse(returned.output);
  if (contentHashOf(output) !== use.outputHash) throw new Error("D2 output binding");
  const feedback = taskFeedbackFromBoard(state, version);
  if (!feedback.ok) throw new Error(feedback.code);
  return { board: summary.logSha256, used: true, version, toolData: isDeepStrictEqual(output, manifest(items)),
    quality: use.quality, assessments: feedback.records.filter(row => row.useIds.includes(use.useId)).length };
}

function finalOf(run: Trace) {
  if (!run.result) return null;
  if (typeof run.result.lastMessage !== "string") throw new Error("missing archived message");
  return run.result.lastMessage;
}

async function score(source: Site, arm: keyof typeof runs) {
  const run = await trace(source, d2 + runs[arm]);
  const { summary, events, option } = run;
  const raw = await source.read(d2 + "case/source-g.json");
  const items: unknown = JSON.parse(raw);
  if (!Array.isArray(items)) throw new Error("invalid D2 input");
  if (run.result && !events.some(e => e.type === "tool_result" && e.name === "read_file" &&
    e.status === "succeeded" && e.output === raw && e.truncated === false)) throw new Error("D2 read mismatch");

  const flags = ["--provider", "--endpoint", "--model", "--workspace", "--max-tokens", "--max-iterations",
    "--deny-tools", "--learning", "--format"];
  const common = contentHashOf([run.promptHash, sha256Hex(raw), summary.buildHash, flags.map(option)]);
  const receipt = arm === "readonly" || arm === "learned"
    ? await available(() => adoption(source, arm, run, items)) : null;
  const mountFailure = arm === "earlierMount" &&
    (await source.read(d2 + runs[arm] + ".stderr")).includes("selected tools are not mounted:");
  const verdict = check(manifest(items), finalOf(run), summary.terminal);
  return { ...summary, common, items: items.length, receipt, verdict, mountFailure,
    tools: option("--tools"), allowed: option("--allow-tools"), provider: option("--provider"), model: option("--model"),
    maxOutput: option("--max-tokens"), promptHash: run.promptHash, inputHash: sha256Hex(raw) };
}

async function heldout(source: Site) {
  const learned = await available(() => score(source, "learned"));
  const readonly = await available(() => score(source, "readonly"));
  const preflight = await available(async () => {
    const row = await source.json(d2 + "adoption-heldout-preflight.json");
    return { sequence: row.sourceSequence, board: row.sourceBoardSha256, input: row.sourceArtifactInputSha256 };
  });
  const left = learned.status === "present" ? learned.value : null;
  const right = readonly.status === "present" ? readonly.value : null;
  const matched = left && right && left.common === right.common && left.promptHash === right.promptHash;
  const difference = matched && left.usage && right.usage ? {
    input: left.usage.input - right.usage.input, output: left.usage.output - right.usage.output,
    total: left.usage.total - right.usage.total, relative: left.usage.total / right.usage.total - 1,
    elapsedMs: left.elapsedMs - right.elapsedMs,
  } : null;
  return { learned, readonly, preflight, difference, pairedTasks: matched ? 1 : 0,
    sameTools: left && right ? left.tools === right.tools : null,
    sameAllowList: left && right ? left.allowed === right.allowed : null,
    eligibility: "descriptive_only", totalBudgetVerified: false,
    earlierSameTask: { control: await available(() => score(source, "earlierControl")),
      candidate: await available(() => score(source, "earlierMount")) } };
}

async function tally(source: Site) {
  const run = await trace(source, "tool-organic-tally/organic-tally-2026-12-02T20-42-07-076Z");
  const saved = await source.json("tool-organic-tally/measurement-tally-foreground.json");
  const raw = await source.read("tool-organic-tally/case/weekly-receipts.json");
  if (saved.sourceSha256 !== sha256Hex(raw) || !run.events.some(e => e.type === "tool_result" && e.output === raw)) {
    throw new Error("Tally source mismatch");
  }
  return { ...run.summary, verdictAgainstArchivedReference: check(record(saved.expected), finalOf(run), run.summary.terminal) };
}

export async function history(root: string) {
  const source = site(root);
  const boards = [];
  for (const id of ["d2", "tally", "h"]) {
    const diagnostic = await available(async () => (await source.board("tool-organic-" + id + "/profile")).summary);
    boards.push({ id, diagnostic });
  }
  return { evidence: "historical", boards, d2: await heldout(source),
    unpaired: { tally: await available(() => tally(source)),
      h: await available(async () => (await trace(source, "tool-organic-h/organic-contract-2026-12-02T19-05-33-005Z")).summary),
      hContinuation: await available(async () => (await trace(source, "tool-organic-h/organic-continue-2026-12-02T19-12-12-389Z")).summary) },
    policy: { pairedTasks: 0, result: "undetermined", missing: ["prospective_assignment", "equal_total_budget",
      "ordinary_retry", "feedback_vs_frozen"], firstPassDelta: null, repeatErrorDelta: null, misuseDelta: null,
      supplementDelta: null, netSavings: null, paybackTasks: null, financialCost: null } };
}
