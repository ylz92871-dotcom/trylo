import { join } from "node:path";
import { argv, env } from "node:process";
import { parseArgs } from "node:util";
import { contentHashOf } from "../../../src/internal/learning/control/hash.js";
import { planFor, type Plan } from "./protocol.js";
import { local, type Transport } from "./transport.js";
import { createRun, save, saveText } from "./evidence.js";
import { execute } from "./runner.js";
import { report } from "./metrics.js";
import { runStress, stressSizes } from "./stress.js";
import { faults } from "./diagnostics.js";
import { revisionProbe } from "./revision-probe.js";
import { svg } from "./curves.js";
import { isolation } from "./checks.js";
import { provider, quote } from "./future.js";

async function offlineProbes(run: ReturnType<typeof createRun>) {
  const { dir, workspace } = run;
  const revision = await revisionProbe(join(workspace, "revision"));
  save(dir, "revision", revision);
  const semantic = [];
  for (const size of stressSizes) {
    const result = await runStress(size, workspace);
    save(dir, "stress-" + size, result);
    const { timingMs, ...facts } = result;
    semantic.push(facts);
    console.log(JSON.stringify({ size, timingMs }));
  }
  return { revision, semantic };
}

async function evaluate(plan: Plan, transport: Transport) {
  const run = createRun(), { dir } = run;
  console.log(JSON.stringify({ dir, registration: plan.registration }));
  try {
    const batch = await execute(plan, transport, run);
    save(dir, "rounds", batch);
    const audit = await isolation(batch.rows, run.workspace);
    save(dir, "isolation", audit);
    const { curves, ...outcomes } = report(batch.rows);
    save(dir, "curves", curves);
    const offline = plan.model.mode === "controlled";
    if (offline) saveText(dir, "curves.svg", svg(curves));
    const summary = {
      registration: plan.registration, evidence: offline ? "controlled_only" : "foreground_only",
      production: ["registry", "pending", "organization reader", "method file Board", "requestSlot"],
      simulated: ["discovery responses", "proposals", "feedback policy", "training costs"],
      foreground: plan.model.mode, providerRequests: offline ? 0 : null,
      accounting: outcomes, realStudyCost: null, monetaryNet: null,
      modelBenefit: "undetermined", futureExample: quote(50000),
    };
    save(dir, "summary", summary);
    if (!offline) {
      save(dir, "complete", { registration: plan.registration, rows: batch.rows.length, measuredLearningCost: null });
      return;
    }
    const diagnostics = await faults(batch.rows);
    save(dir, "faults", diagnostics);
    const probes = await offlineProbes(run);
    save(dir, "complete", { registration: plan.registration, rows: batch.rows.length,
      semanticDigest: contentHashOf({ batch, curves, summary, probes, diagnostics, audit }) });
  } catch (error) {
    save(dir, "interruption", { complete: false,
      failure: plan.model.mode === "controlled" && error instanceof Error ? error.message : "incomplete run" });
    throw error;
  }
}

const { values } = parseArgs({ args: argv.slice(2), options: {
  plan: { type: "boolean" }, expect: { type: "string" }, live: { type: "boolean" },
  endpoint: { type: "string" }, model: { type: "string" }, microUSD: { type: "string" },
} });
const transport = values.live ? provider({
  url: values.endpoint ?? "", name: values.model ?? "", microUSD: Number(values.microUSD),
  key: () => env.TRYLO_EVAL_GATEWAY_KEY ?? "",
}) : local;
const plan = planFor(transport.model);
if (values.plan) {
  console.log(JSON.stringify({ registration: plan.registration, tasks: plan.tasks.length,
    history: plan.history.length, mode: plan.model.mode, bound: quote(plan.model.priceCeilingMicroUSD ?? 50000) }));
} else {
  if (values.expect !== plan.registration) throw new Error("run --plan first and supply its digest to --expect");
  if (values.live && env.TRYLO_EVAL_APPROVED_PLAN !== plan.registration) throw new Error("gateway plan not authorized");
  await evaluate(plan, transport);
}
