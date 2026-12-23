import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { contentHashOf, sha256Hex } from "../../../src/internal/learning/control/hash.js";
import { discovery, tasks, type Task } from "./cases/corpus.js";
import { judge } from "./cases/judge.js";
import { arms, controls, describe, planFor, type Plan, type Arm } from "./protocol.js";
import { initialize, select, snapshot, type Slot } from "./method.js";
import { origins, train, type Training } from "./learning.js";
import { debit, type Transport, type Reply } from "./transport.js";
import { register } from "./registration.js";
import { save } from "./evidence.js";

async function setup(workspace: string, arm: Arm, plan: Plan) {
  const home = join(workspace, arm), root = join(home, "learning", "board");
  mkdirSync(home);
  const seed = await initialize(root);
  const simulated = plan.model.mode === "controlled";
  const acquisition = !simulated || arm === "A" || arm === "B" ? 0 : controls.priorCost;
  return { arm, home, root, seed, acquisition, simulated, sources: origins(), remaining: controls.total - acquisition };
}
type State = Awaited<ReturnType<typeof setup>>;

function answer(task: Task, reply: Reply, slot: Slot) {
  const { known, held } = debit(reply);
  if (reply.adoption === "used" && !slot.version) throw new Error("adoption without a method");
  const accepted = reply.delivery === "accepted";
  const verdict = judge(task, reply.final, reply.terminal);
  return { terminal: reply.terminal, delivery: reply.delivery, adoption: reply.adoption, known, held, usage: reply.usage,
    selected: slot.version, exposed: accepted ? slot.version : null, contextChars: accepted ? reply.contextChars ?? slot.message?.length ?? 0 : null,
    nonUse: !slot.version ? slot.why : !accepted ? reply.delivery : reply.adoption === "used" ? null : reply.adoption,
    finalHash: reply.final === null ? null : sha256Hex(reply.final), verdict };
}

function attemptLimit(arm: Arm, plan?: Plan) {
  const allowed = plan?.schema === 2 ? plan.reworkArms.includes(arm) : arm === "B";
  return allowed ? controls.maxAttempts : 1;
}

// Standalone probes replay the original five-arm schedule.
export function attemptTask(task: Task, slot: Slot, transport: Transport, arm: Arm, remaining: number) {
  return runAttempts(task, slot, transport, attemptLimit(arm), remaining);
}

async function runAttempts(task: Task, slot: Slot, transport: Transport, limit: number, remaining: number) {
  const attempts = [];
  let previous: string | null = null, spent = 0;
  for (let index = 0; index < limit; index++) {
    if (spent + controls.attempt > Math.min(remaining, controls.perTask)) break;
    const prompt = { input: structuredClone(task.input), hint: slot.hint, previous };
    const reply = await transport.send(prompt);
    // The offline fixture consumes the extracted hint. Bill the full native slot.
    if (reply.usage && transport.model.mode === "controlled" && reply.delivery === "accepted") {
      reply.usage.input += Buffer.byteLength(slot.message ?? "");
    }
    const result = answer(task, reply, slot);
    attempts.push(result);
    spent += result.known + result.held;
    if (!reply.retryRequested || reply.terminal !== "completed" || !reply.final) break;
    previous = reply.final;
  }
  const first = attempts[0], last = attempts.at(-1);
  return { attempts, spent, terminal: last?.terminal ?? "not_started",
    first: first?.verdict.pass ?? false, final: last?.verdict.pass ?? false,
    reason: last ? null : "reservation_unavailable" };
}

async function trial(state: State, task: Task, transport: Transport, plan: Plan) {
  const { arm, root, home } = state, frozen = plan.tasks[task.step - 1];
  const work = join(home, task.id);
  mkdirSync(work);
  const file = join(work, "public.json");
  writeFileSync(file, JSON.stringify(task.input), { flag: "wx", mode: 0o400 });
  const wireHash = sha256Hex(readFileSync(file, "utf8"));
  if (wireHash !== frozen?.wireHash) throw new Error("workspace input mismatch");
  const slot = await select(root, arm, task, state.sources);
  const before = await snapshot(root);
  const result = await runAttempts(task, slot, transport, attemptLimit(arm, plan), state.remaining);
  state.remaining -= result.spent;
  const { id, step, family, kind, domain, condition } = task;
  const match = contentHashOf({ task: describe(task), seed: state.seed, controls, model: transport.model });
  return { id, step, family, kind, domain, condition, mode: transport.model.mode, scope: arm + "/" + id, arm, match, wireHash,
    issues: contentHashOf(describe(task)) === contentHashOf(frozen) ? [] : ["changed_task"],
    before, origin: slot.source, proposedVersion: slot.version, ...result };
}

type Scored = Awaited<ReturnType<typeof trial>>;
export type Row = Scored & { history: Training[]; acquisition: number; remaining: number; after: State["seed"] };
export type Batch = { rows: Row[]; registration: string };

async function complete(state: State, result: Scored): Promise<Row> {
  const history: Training[] = [];
  for (const item of discovery.filter(event => event.afterStep === result.step)) {
    const study = await train(state, item, result.step, state.simulated ? state.remaining : controls.total);
    if (state.simulated) state.remaining -= Object.values(study.cost).reduce((sum, n) => sum + n, 0);
    history.push(study);
  }
  const after = await snapshot(state.root);
  if (state.remaining < 0 || (!["D", "E"].includes(state.arm) && after.boardHash !== state.seed.boardHash)) {
    throw new Error("balance or frozen Board violation");
  }
  return { ...result, history, acquisition: result.step === 1 ? state.acquisition : 0, remaining: state.remaining, after };
}

export async function execute(plan: Plan, transport: Transport, run: { dir: string; workspace: string }): Promise<Batch> {
  const expected = planFor(transport.model, plan.schema === 2 ? plan.design : "original");
  if (contentHashOf(plan) !== contentHashOf(expected)) throw new Error("registration changed");
  const { dir, workspace } = run;
  save(dir, "registration", plan);
  const registry = await register(join(workspace, "registry"), plan);
  save(dir, "registered-windows", registry);
  const states = new Map<Arm, State>();
  for (const arm of arms) states.set(arm, await setup(workspace, arm, plan));
  const seeds = [...states.values()].map(s => s.seed);
  if (new Set(seeds.map(seed => seed.boardHash)).size !== 1) throw new Error("initial Board drift");
  save(dir, "seeds", seeds);
  const rows: Row[] = [];
  for (const unit of plan.tasks) {
    const task = tasks[unit.step - 1]!;
    const block = [];
    for (const arm of unit.order) {
      const result = await trial(states.get(arm)!, task, transport, plan);
      save(dir, result.id + "-" + arm, result);
      block.push(result);
    }
    for (const scored of block) rows.push(await complete(states.get(scored.arm)!, scored));
    save(dir, "step-" + unit.step, rows.slice(-arms.length).map(({ arm, after, remaining, history }) =>
      ({ arm, after, remaining, history })));
  }
  return { rows, registration: plan.registration };
}
