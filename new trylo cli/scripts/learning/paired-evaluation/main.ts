/** Offline only. No provider, permission, live profile or Board writer is constructed. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { argv } from "node:process";
import { parseArgs } from "node:util";
import { history } from "./history.js";
import { report } from "./metrics.js";
import { freezePlan } from "./protocol.js";
import { run } from "./run.js";

function writeStage(dir: string, name: string, value: unknown) {
  const path = join(dir, name + ".json");
  const bytes = JSON.stringify(value, null, 2) + "\n";
  writeFileSync(path + ".part", bytes, { flag: "wx" });
  renameSync(path + ".part", path);
  if (readFileSync(path, "utf8") !== bytes) throw new Error("evidence read-back mismatch: " + name);
}

async function main(args: string[]) {
  const { values } = parseArgs({ args, options: {
    plan: { type: "boolean" }, archive: { type: "boolean" }, expect: { type: "string" },
  } });
  const plan = freezePlan();
  if (values.expect !== undefined && values.expect !== plan.registration) throw new Error("registration changed");
  if (values.plan) {
    console.log(JSON.stringify(plan, null, 2));
    return;
  }

  const cli = resolve("../new trylo cli");
  if (resolve(".") !== cli || !existsSync(join(cli, "AGENTS.md"))) throw new Error("run from new trylo cli");
  const tasks = resolve("../_workspace/tasks");
  const evidence = join(tasks, "trylo-pro-05-20261212");
  mkdirSync(evidence, { recursive: true });
  const dir = mkdtempSync(join(evidence, "run-"));
  writeStage(dir, "registration", plan);
  const batch = run(plan, undefined, row => writeStage(dir, row.id + "-" + row.arm, row));
  const controlled = report(batch);
  writeStage(dir, "controlled", controlled);

  const historical = values.archive ? await history(join(tasks, "overnight-learning-20261203/live")) : null;
  if (historical) writeStage(dir, "historical", historical);
  const summary = { registration: plan.registration, externalRequests: 0,
    controlledOnly: { units: plan.cases.length, assigned: controlled.assigned, comparisons: controlled.comparisons,
      policy: controlled.policy },
    historical: historical && { d2: historical.d2, policy: historical.policy } };
  writeStage(dir, "summary", summary);
  console.log(JSON.stringify({ dir, registration: plan.registration, externalRequests: 0,
    controlledOnly: controlled.comparisons.map(({ candidate, baseline, n, wins, losses, ties }) =>
      ({ candidate, baseline, n, wins, losses, ties })),
    historical: historical && { d2: historical.d2.difference, policy: historical.policy } }, null, 2));
}

await main(argv.slice(2));
