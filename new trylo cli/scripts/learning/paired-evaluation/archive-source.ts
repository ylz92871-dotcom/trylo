import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadReaders, replayArchive } from "../central-replay.mjs";
import type { BoardState } from "../../../src/internal/learning/control/state.js";
import { createBoardReader } from "../../../src/internal/adapters/learning-store/file-event-store.js";
import { contentHashOf, sha256Hex } from "../../../src/internal/learning/control/hash.js";
import { sequence } from "../../../src/internal/validation/json-shape.js";
import { digests } from "./fixtures/archives.js";

type RecordRow = Record<string, unknown>;

export function record(value: unknown): RecordRow {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid archive record");
  return value as RecordRow;
}

export function numberOf(value: unknown) {
  if (!sequence(value)) throw new Error("invalid archive count");
  return value;
}

export function site(root: string) {
  async function read(file: string) {
    if (!Object.hasOwn(digests, file)) throw new Error("unregistered archive artifact");
    const raw = await readFile(join(root, file), "utf8");
    if (sha256Hex(raw) !== digests[file]) throw new Error("archive digest mismatch: " + file);
    return raw;
  }

  async function board(profile: string) {
    const dir = profile + "/learning/board";
    const ledger = dir + "/board-events.ndjson";
    if (!Object.hasOwn(digests, ledger)) throw new Error("unregistered trial board");
    await access(join(root, ledger));
    const readers = await loadReaders(fileURLToPath(new URL("../../../src/", import.meta.url)));
    const path = join(root, dir);
    // Capture the very same verified load used by the existing read-only diagnostic.
    const states: BoardState[] = [];
    const source = createBoardReader(path);
    const result = await replayArchive(path, { ...readers, createBoardReader: () => ({
      async load() {
        const loaded = await source.load();
        if (loaded.ok) states.push(loaded.state);
        return loaded;
      },
    }) });
    const state = states[0];
    if (!state || result.logSha256 !== digests[ledger] || result.discardedTornLogTail) {
      throw new Error("trial Board identity mismatch");
    }
    const { logSha256, boardSequence, runtime, spending, tool } = result;
    return { state, summary: { logSha256, boardSequence, runtime, spending, tool } };
  }

  return { read, board, async json(file: string) { return record(JSON.parse(await read(file))); } };
}

export type Site = ReturnType<typeof site>;

// A missing branch has no estimated response. Corruption is a separate hard error.
export async function available<T>(load: () => Promise<T>) {
  try {
    return { status: "present" as const, value: await load() };
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return { status: "missing" as const };
    throw error;
  }
}

function usageOf(value: unknown) {
  const usage = record(value);
  const input = numberOf(usage.inputTokens), output = numberOf(usage.outputTokens);
  const total = numberOf(usage.totalTokens);
  if (input + output !== total) throw new Error("inconsistent reported usage");
  return { input, output, total };
}

export async function trace(source: Site, stem: string) {
  const raw = await source.read(stem + ".stdout");
  const metadata = await source.json(stem + ".run.json");
  const events = raw.split(/\r?\n/).filter(line => /^\{"type":"(run_start|run_result|tool_use|tool_result|usage)"/.test(line))
    .map(line => record(JSON.parse(line)));
  const results = events.filter(row => row.type === "run_result");
  if (results.length > 1) throw new Error("ambiguous terminal");
  const result = results[0];
  const usage = result ? usageOf(result.usage) : null;
  const individual = events.filter(row => row.type === "usage").map(row => usageOf(row.usage));
  if (usage && individual.reduce((sum, row) => sum + row.total, 0) !== usage.total) throw new Error("usage mismatch");

  const { command } = metadata;
  if (!Array.isArray(command) || !command.every(value => typeof value === "string")) throw new Error("archive command");
  const option = (flag: string) => {
    const i = command.indexOf(flag);
    const value: unknown = i === -1 ? null : command[i + 1];
    if (typeof value !== "string") throw new Error("missing archive control: " + flag);
    return value;
  };
  const terminal = !result ? "not_started" : result.status === "completed" ? "completed" : "unknown";
  const summary = { terminal, usage, processCode: numberOf(metadata.code), elapsedMs: numberOf(metadata.durationMs),
    runMs: result ? numberOf(result.durationMs) : null, buildHash: contentHashOf(record(metadata.build)),
    artifact: stem + ".stdout", outputHash: sha256Hex(raw) } as const;
  return { summary, result, events, option, promptHash: metadata.stdinSha256 };
}
