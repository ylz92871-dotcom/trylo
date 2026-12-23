import { readFileSync } from "node:fs";
import { contentHashOf, sha256Hex } from "../../../src/internal/learning/control/hash.js";
import { variantOf } from "../../../src/internal/learning/agent/subsystems/method/assets/archive.js";
import { oracle } from "./checker.js";
import { discovery, tasks, type Task } from "./fixtures/tasks.js";
import { preserve, stale } from "./fixtures/responses.js";

export const arms = ["none", "retry", "frozen", "feedback"] as const;
export type Arm = typeof arms[number];

const perAttempt = 16000, maxAttempts = 2, perTask = maxAttempts * perAttempt;

export const controls = {
  model: "deterministic-v1", provider: "local-script", tools: ["read_file"], environment: "memory-v1",
  permissions: "fixture-read-only", output: 4500, slotChars: 1200, slotCards: 1,
  perAttempt, perTask, perAttemptMs: 120000, maxAttempts,
  acquisitionUnits: perAttempt, total: tasks.length * perTask, format: "仅返回 JSON 对象，不加说明或围栏。",
} as const;

// The version order is part of the initial state. Production ranking resolves ties.
export function seed() {
  return [preserve, stale].map(hint => variantOf({
    versionId: contentHashOf(hint), proposalId: "proposal:" + contentHashOf(hint), accounting: [],
    card: { schemaVersion: 1, hint, appliesWhen: { tools: ["read_file"] }, labels: ["containment"],
      lineage: { createdFrom: { turnId: "fixture-seed", beat: 1, reason: "containment" } } },
  }));
}

export function inputOf(task: Task) {
  return JSON.stringify({ instruction: task.instruction + controls.format, items: task.items });
}

export function conditions(task: Task, assetHash: string) {
  const inputHash = sha256Hex(inputOf(task));
  const initialStateHash = contentHashOf({ assetHash, files: task.items, session: [], feedback: [] });
  return { ...controls, inputHash, initialStateHash, expectedHash: contentHashOf(oracle(task)) };
}

export function mismatches(reference: ReturnType<typeof conditions>, observed: Record<string, unknown>) {
  return Object.entries(reference).filter(([key, value]) =>
    !Object.hasOwn(observed, key) || contentHashOf(value) !== contentHashOf(observed[key])).map(([key]) => key);
}

export function freezePlan() {
  const all = [...discovery, ...tasks];
  if (new Set(all.map(row => row.id)).size !== all.length ||
      new Set(all.map(row => contentHashOf(row.items))).size !== all.length) {
    throw new Error("duplicate unit or discovery overlap");
  }

  const method = "../../../src/internal/learning/agent/subsystems/method/";
  const programs = ["main", "checker", "protocol", "run", "metrics", "fixtures/tasks", "fixtures/responses", "history",
    "archive-source", "fixtures/archives", method + "orchestration/compile", method + "assets/archive",
    method + "domain/contracts", "../central-replay.mjs"];
  const programHashes = Object.fromEntries(programs.map(name =>
    [name, sha256Hex(readFileSync(new URL(name.endsWith(".mjs") ? name : name + ".js", import.meta.url), "utf8").replaceAll("\r\n", "\n"))]));
  const assetHash = contentHashOf(seed());
  const cases = tasks.map((task, index) => {
    const order = [...arms.slice(index % arms.length), ...arms.slice(0, index % arms.length)];
    const reference = conditions(task, assetHash);
    return { id: task.id, kind: task.kind, order, reference, condition: contentHashOf(reference) };
  });
  const protocol = { version: 1, arms, controls, programHashes, assetHash, discoveryHash: contentHashOf(discovery),
    cases, stopAfterTasks: cases.length, futureHorizon: 30 };
  return { ...protocol, registration: contentHashOf(protocol) };
}

export type Plan = ReturnType<typeof freezePlan>;
