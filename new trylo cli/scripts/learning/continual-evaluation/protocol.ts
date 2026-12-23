import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { contentHashOf, sha256Hex } from "../../../src/internal/learning/control/hash.js";
import { tasks, discovery, type Family, type Task } from "./cases/corpus.js";
import { lessons } from "./cases/lessons.js";

export const arms = ["A", "B", "C", "D", "E"] as const;
export type Arm = typeof arms[number];
export type History = (typeof discovery)[number];
export type Source = History["source"] | "seed" | "none";
export const policies = {
  A: "off", B: "off+ordinary-rework", C: "frozen", D: "continuous", E: "continuous-minus-user",
} as const;

export const catalog: Record<Family, string> = {
  data: "read_ledger", tool: "read_file", workflow: "list_dependencies",
  preference: "read_expenses", skill: "inspect_pages", collaboration: "list_workers",
};
export const initial = (["data", "skill", "collaboration"] as const).map(family =>
  ({ family, hint: lessons[family].base, id: "seed-" + family }));

export const controls = {
  permission: "public-fixture-only", environment: "isolated-read-only-v1", catalog,
  slotChars: 1200, slotCards: 1, attempt: 16000, output: 4500, perTask: 32000,
  total: tasks.length * 32000, maxAttempts: 2, priorCost: 16000,
  horizon: tasks.length, timeOrder: "score all five then release historical event",
  contrast: "D-B", ablation: "D-E", transfer: "first pass on transfer vs B",
  retention: "last same-condition success before first shift vs return",
  recovery: "first successful initial answer on changed condition, inclusive",
  cost: "UTF-8 work units, simulated only", quality: "no lost final pass on any paired task",
  firstPositive: "strictly positive cumulative saving; sustained requires every subsequent prefix",
} as const;

export type Model = { readonly mode: "controlled" | "provider"; readonly name: string;
  readonly endpointHash: string | null; readonly priceCeilingMicroUSD: number | null };
export const offline: Model = { mode: "controlled", name: "blind-local-v1", endpointHash: null, priceCeilingMicroUSD: null };

export function verifySplit(held: readonly Task[], prior: readonly History[]) {
  const ids = new Set<string>(), inputs = new Set<string>(), data = new Set<string>();
  for (const row of [...held, ...prior]) {
    const hash = contentHashOf(row.input), payload = contentHashOf(row.input.work);
    if (!/^[a-zA-Z0-9_-]+$/.test(row.id) || ids.has(row.id) || inputs.has(hash) || data.has(payload)) {
      throw new Error("duplicate or overlapping task: " + row.id);
    }
    ids.add(row.id);
    inputs.add(hash);
    data.add(payload);
  }
  if (!held.every((task, i) => task.step === i + 1)) throw new Error("invalid timeline");
  for (const item of prior) {
    const previous = held[item.afterStep - 1];
    if (!previous || previous.family !== item.family || previous.condition !== item.condition) {
      throw new Error("history outside its declared stratum");
    }
  }
}

function codeHashes() {
  const build = fileURLToPath(new URL("../../../", import.meta.url));
  const files = readdirSync(build, { recursive: true, encoding: "utf8" })
    .filter(name => /\.m?js$/.test(name) && !name.endsWith(".test.js")).sort();
  return Object.fromEntries(files.map(name => [name.replaceAll("\\", "/"),
    sha256Hex(readFileSync(join(build, name), "utf8").replaceAll("\r\n", "\n"))]));
}

export function describe(task: Task) {
  const { id, step, family, domain, kind, condition, input } = task;
  const offset = (step - 1) % arms.length;
  const order = [...arms.slice(offset), ...arms.slice(0, offset)];
  return { id, step, family, domain, kind, condition, order, inputHash: contentHashOf(input),
    wireHash: sha256Hex(JSON.stringify(input)), tool: catalog[family] };
}

export type Design = "original" | "equal-rework";

function schedule(design: Design, model: Model) {
  if (design === "original") return { schema: 1, policies } as const;
  if (design !== "equal-rework" || model.mode !== "controlled") throw new Error("equal rework is offline only");
  return {
    schema: 2, design,
    policies: { ...policies, C: "frozen+ordinary-rework", D: "continuous+ordinary-rework",
      E: "continuous-minus-user+ordinary-rework" },
    reworkArms: ["B", "C", "D", "E"] as readonly Arm[],
  } as const;
}

export function planFor(model = offline, design: Design = "original") {
  verifySplit(tasks, discovery);
  const facts = {
    ...schedule(design, model), controls, initial, model, costScope: model.mode === "controlled"
      ? "combined_simulated_units" : "foreground_tokens_only_separate_simulated_history", code: codeHashes(), tasks: tasks.map(describe),
    history: discovery.map(({ input, ...item }) => ({ ...item, inputHash: contentHashOf(input) })),
    diagnosticOnly: ["timeout", "failed", "unknown", "not_started", "no_result", "cancelled", "capacity_drift"],
  };
  return { ...facts, registration: contentHashOf(facts) };
}
export type Plan = ReturnType<typeof planFor>;
