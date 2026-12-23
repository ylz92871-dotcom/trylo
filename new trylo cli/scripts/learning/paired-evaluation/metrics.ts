import { arms, controls, type Arm } from "./protocol.js";
import { tasks } from "./fixtures/tasks.js";
import type { run, Trial } from "./run.js";

type Batch = ReturnType<typeof run>;

export function payback(upfront: number | null, savingPerTask: number | null) {
  if (upfront === null || savingPerTask === null) return { status: "unknown", tasks: null };
  if (savingPerTask <= 0) return { status: "no_positive_saving", tasks: null };
  return { status: "estimated", tasks: Math.ceil(upfront / savingPerTask) };
}

function summarize(rows: Trial[]) {
  const attempts = rows.flatMap(row => row.attempts);
  const count = (test: (row: Trial) => boolean) => rows.filter(test).length;
  return {
    assigned: rows.length, firstComplete: count(row => row.first), finalComplete: count(row => row.final),
    repeatedFailures: rows.reduce((n, row) => n + row.repeated, 0),
    rework: rows.reduce((n, row) => n + row.rework, 0),
    misuse: count(row => row.misuse), boundaryOpportunities: count(row => row.boundary),
    supplements: attempts.reduce((n, a) => n + a.supplements, 0),
    notStarted: count(row => row.terminal === "not_started"),
    notAdopted: count(row => !row.attempts.some(a => a.adoption === "used")),
    missingDelivery: count(row => row.attempts[0]?.delivery === "unknown"),
    timeouts: count(row => row.terminal === "timeout"),
    failed: count(row => row.terminal === "failed"),
    noResult: count(row => row.terminal === "no_result"),
    noFinal: count(row => !row.attempts.at(-1)?.finalHash),
    simulatedUnits: attempts.reduce((n, a) => n + a.spent, 0),
    reservedUnknown: attempts.reduce((n, a) => n + a.reservedUnknown, 0),
    simulatedMs: attempts.reduce((n, a) => n + a.ms, 0),
  };
}

// Match the assigned cohort, not just attempts that started or received a hint.
function paired(rows: Trial[], candidate: Arm, baseline: Arm) {
  const pairs = [];
  const excluded = [];
  for (const { id } of tasks) {
    const task = rows.filter(row => row.id === id);
    const left = task.find(row => row.arm === candidate), right = task.find(row => row.arm === baseline);
    // A deliberately mismatched unit must not inflate even an otherwise intact pair.
    if (task.length !== arms.length || new Set(task.map(row => row.arm)).size !== arms.length ||
        task.some(row => row.issues.length || row.condition !== left?.condition) || !left || !right) {
      excluded.push(id);
      continue;
    }
    pairs.push({ left, right });
  }
  const wins = pairs.filter(({ left, right }) => left.final && !right.final).length;
  const losses = pairs.filter(({ left, right }) => !left.final && right.final).length;
  const n = pairs.length;
  const firstDelta = pairs.reduce((sum, pair) => sum + Number(pair.left.first) - Number(pair.right.first), 0);
  return { candidate, baseline, n, excluded, wins, losses, ties: n - wins - losses,
    firstDelta: n ? firstDelta / n : null, finalDelta: n ? (wins - losses) / n : null,
    left: summarize(pairs.map(pair => pair.left)), right: summarize(pairs.map(pair => pair.right)) };
}

export function report(batch: Batch) {
  const { rows, preparation } = batch;
  const assigned = arms.map(arm => {
    const stats = summarize(rows.filter(row => row.arm === arm));
    const setup = preparation.find(row => row.arm === arm)!;
    const setupUnknown = setup.feedback.reduce((n, row) => n + row.reservedUnknown, 0);
    const wholeUnits = stats.simulatedUnits + setup.debit - setupUnknown;
    const unknown = stats.reservedUnknown + setupUnknown;
    return { arm, execution: stats, policy: { simulatedUnits: wholeUnits, reservedUnknown: unknown,
      simulatedMs: stats.simulatedMs + setup.feedback.reduce((n, event) => n + event.ms, 0),
      remaining: controls.total - wholeUnits - unknown, acquisitionMs: setup.acquisition ? null : 0 } };
  });
  const comparisons = [
    paired(rows, "retry", "none"), paired(rows, "frozen", "none"),
    paired(rows, "feedback", "none"), paired(rows, "feedback", "frozen"), paired(rows, "feedback", "retry"), paired(rows, "frozen", "retry"),
  ];
  const policy = comparisons.filter(row => row.baseline === "retry").map(contrast => {
    const { candidate, left, right, n } = contrast;
    const setup = preparation.find(row => row.arm === candidate)!;
    const known = n > 0 && !left.reservedUnknown && !right.reservedUnknown && !setup.feedback.some(row => row.reservedUnknown);
    const equalQuality = n > 0 && left.finalComplete === n && right.finalComplete === n;
    const savings = known && equalQuality ? (right.simulatedUnits - left.simulatedUnits) / n : null;
    const reportedSaving = right.simulatedUnits - left.simulatedUnits - setup.debit +
      setup.feedback.reduce((sum, event) => sum + event.reservedUnknown, 0);
    return { candidate, baseline: contrast.baseline, n, setupUnits: setup.debit,
      reportedSimulatedSaving: n ? reportedSaving : null,
      simulatedNetSaving: known ? right.simulatedUnits - left.simulatedUnits - setup.debit : null,
      payback: payback(setup.debit, savings) };
  });
  return { evidence: "controlled_only", assigned, comparisons, policy, ...batch };
}
