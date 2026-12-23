import { argv } from "node:process";
import { parseArgs } from "node:util";
import { contentHashOf } from "../../../src/internal/learning/control/hash.js";
import { isolation } from "./checks.js";
import { createRun, save } from "./evidence.js";
import { report } from "./metrics.js";
import { pairedEffects } from "./paired-effects.js";
import { planFor, offline } from "./protocol.js";
import { execute } from "./runner.js";
import { local } from "./transport.js";

const { values } = parseArgs({ args: argv.slice(2), options: {
  plan: { type: "boolean" }, expect: { type: "string" },
} });
const plan = planFor(offline, "equal-rework");
const { registration } = plan;

if (values.plan) {
  console.log(JSON.stringify({ registration, policies: plan.policies, tasks: plan.tasks.length, providerRequests: 0 }));
} else {
  if (values.expect !== registration) throw new Error("run --plan and supply its digest to --expect");
  const run = createRun("equal-rework");
  console.log(JSON.stringify({ dir: run.dir, registration }));
  const batch = await execute(plan, local, run);
  const audit = await isolation(batch.rows, run.workspace);
  const { summary, feedbackVsFrozen, userAblation } = report(batch.rows);
  const effects = pairedEffects(batch.rows);
  const result = { registration, evidence: "controlled_only", providerRequests: 0, modelBenefit: "undetermined",
    summary, feedbackVsFrozen, userAblation, effects };
  const files = {
    rounds: save(run.dir, "rounds", batch),
    isolation: save(run.dir, "isolation", audit),
    summary: save(run.dir, "summary", result),
  };
  save(run.dir, "complete", { registration, files, digest: contentHashOf(files), assignments: batch.rows.length });
  console.log(JSON.stringify(summary.map(({ arm, assigned }) => ({
    arm, first: assigned.first, final: assigned.final, retries: assigned.retry, simulated: assigned.work.total,
  }))));
}
