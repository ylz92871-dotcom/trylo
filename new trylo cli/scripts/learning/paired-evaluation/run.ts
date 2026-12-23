import { contentHashOf, sha256Hex } from "../../../src/internal/learning/control/hash.js";
import { withAccount } from "../../../src/internal/learning/agent/subsystems/method/assets/archive.js";
import { compileSlot } from "../../../src/internal/learning/agent/subsystems/method/orchestration/compile.js";
import { check, oracle } from "./checker.js";
import { controlled, stale, type Reply, type Request } from "./fixtures/responses.js";
import { changedCapacity, discovery, tasks, type Task } from "./fixtures/tasks.js";
import { arms, conditions, controls, freezePlan, inputOf, mismatches, seed, type Arm, type Plan } from "./protocol.js";

type Pool = Readonly<ReturnType<typeof seed>>;
type Respond = (request: Request) => Reply;

function select(archive: Pool) {
  return compileSlot({ archive, toolNames: controls.tools, currentFamily: undefined, hookLabels: undefined,
    slotCards: controls.slotCards, slotChars: controls.slotChars }).variants[0];
}

function chargeOf(reply: Reply) {
  const { charge, ms, supplements, terminal } = reply;
  const units = charge === null ? controls.perAttempt : charge.input + charge.output;
  if (![ms, supplements, charge?.input ?? 0, charge?.output ?? 0].every(n => Number.isSafeInteger(n) && n >= 0)
    || units > controls.perAttempt || (charge?.output ?? 0) > controls.output || ms > controls.perAttemptMs
    || reply.delivery !== "stream_start" && (reply.adoption !== "none" || reply.final !== null)
    || terminal === "not_started" && (units !== 0 || reply.delivery !== "not_sent")) {
    throw new Error("invalid controlled attempt or reservation exceeded");
  }
  return { spent: charge === null ? 0 : units, reservedUnknown: charge === null ? units : 0, debit: units };
}

// Discovery is over before scoring starts. These are explicitly scripted external
// counterexamples about the selected hint, never M1 self-reports or scoring labels.
export function prepare(arm: Arm, respond: Respond = controlled) {
  let archive: Pool = seed();
  const initial = contentHashOf(archive);
  const enabled = arm === "frozen" || arm === "feedback";
  const acquisition = enabled ? controls.acquisitionUnits : 0;
  const feedback = [];
  if (arm === "feedback") {
    for (const task of discovery) {
      const selected = select(archive);
      const reply = respond({ taskId: task.id, input: inputOf(task), previous: null, hint: selected?.card.hint ?? null });
      const charge = chargeOf(reply);
      const verdict = check(oracle(task), reply.final, reply.terminal);
      const attributed = selected?.versionId === contentHashOf(stale) && reply.adoption === "used" &&
        reply.delivery === "stream_start" && reply.terminal === "completed" && verdict.error === "content";
      if (attributed) archive = withAccount(archive, selected.versionId, "counterexamples");
      feedback.push({ id: task.id, version: selected?.versionId, applied: attributed,
        terminal: reply.terminal, ms: reply.ms, ...charge });
    }
  }
  return { archive: enabled ? archive : [], initial, acquisition, feedback,
    debit: acquisition + feedback.reduce((sum, fact) => sum + fact.debit, 0) };
}

function trial(task: Task, arm: Arm, archive: Pool, remaining: number, respond: Respond) {
  const selected = select(archive);
  const attempts = [];
  let debit = 0;
  let previous: string | null = null;
  const limit = arm === "retry" ? controls.maxAttempts : 1;
  for (let index = 0; index < limit; index++) {
    if (debit + controls.perAttempt > remaining) break;
    const reply = respond({ taskId: task.id, input: inputOf(task), previous, hint: selected?.card.hint ?? null });
    if (reply.adoption === "used" && !selected) throw new Error("adoption without an asset");
    const charge = chargeOf(reply);
    debit += charge.debit;
    const { terminal, adoption, ms, supplements, final } = reply;
    const started = reply.delivery === "stream_start";
    const verdict = check(oracle(task), final, terminal);
    attempts.push({ terminal, delivery: reply.delivery, adoption, ms, supplements, ...charge, verdict,
      selected: selected?.versionId ?? null, exposed: started ? selected?.versionId ?? null : null,
      nonUse: !selected ? "no_slot" : !started ? reply.delivery : adoption === "used" ? null : adoption,
      finalHash: final === null ? null : sha256Hex(final) });
    // The transport decides whether to request rework without seeing the oracle.
    if (!reply.retryRequested || terminal !== "completed" || !final) break;
    previous = final;
  }
  return { attempts, debit };
}

function execute(row: Plan["cases"][number], arm: Arm, state: ReturnType<typeof prepare>,
  remaining: number, respond: Respond) {
  const task = tasks.find(item => item.id === row.id);
  if (!task) throw new Error("unknown unit");
  const actual = conditions(task, state.initial);
  const observed = task.id === changedCapacity.task && arm === changedCapacity.arm
    ? { ...actual, output: changedCapacity.output } : actual;
  const issues = mismatches(row.reference, observed);

  const scope = row.id + "/" + arm;
  const local = structuredClone(state.archive);
  const { attempts, debit } = trial(task, arm, local, Math.min(remaining, controls.perTask), respond);
  const first = attempts[0], last = attempts.at(-1);
  return { id: row.id, kind: row.kind, arm, scope, condition: contentHashOf(observed), issues,
    initial: state.initial, assetState: contentHashOf(local), debit, attempts,
    terminal: last?.terminal ?? "not_started", reason: last ? null : "insufficient_reservation",
    first: first?.verdict.pass ?? false, final: last?.verdict.pass ?? false,
    repeated: attempts.slice(1).filter((a, i) => a.verdict.error !== null &&
      a.verdict.error === attempts[i]?.verdict.error && a.finalHash === attempts[i]?.finalHash).length,
    rework: Math.max(0, attempts.length - 1),
    boundary: task.rule !== "normalize", misuse: task.rule !== "normalize" && attempts.some(a => a.adoption === "used") };
}

export type Trial = ReturnType<typeof execute>;

export function run(plan: Plan, respond: Respond = controlled, checkpoint?: (row: Trial) => void) {
  if (contentHashOf(plan) !== contentHashOf(freezePlan())) throw new Error("registration changed");
  const states = new Map(arms.map(arm => [arm, prepare(arm, respond)]));
  const rows: Trial[] = [];
  const preparation = arms.map(arm => {
    const { archive, ...state } = states.get(arm)!;
    if (state.initial !== plan.assetHash || state.debit > controls.total) throw new Error("invalid initial state");
    return { arm, ...state, after: contentHashOf(archive) };
  });

  const remaining = new Map(preparation.map(state => [state.arm, controls.total - state.debit]));
  for (const row of plan.cases) {
    for (const arm of row.order) {
      const available = remaining.get(arm)!;
      const result = execute(row, arm, states.get(arm)!, available, respond);
      remaining.set(arm, available - result.debit);
      checkpoint?.(result);
      rows.push(result);
    }
  }
  return { preparation, rows };
}
