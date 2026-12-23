import { check, type Terminal } from "../../paired-evaluation/checker.js";
import type { Task } from "./corpus.js";
import type { Condition, Job, Member } from "./inputs.js";

type Case = Pick<Task, "family" | "condition" | "input">;

// Independent reference algorithms: enumerate legal assignments, and select
// the best eligible next operation without using the responder's ordering code.
function allocation(members: readonly Member[], condition: Condition) {
  const pairs = members.flatMap(([editor, role, duration, price]) => role === "review" ? []
    : members.filter(member => member[0] !== editor && member[1] !== "edit")
      .map(([reviewer, , minutes, fee]) => ({
        editor, reviewer, cost: price + fee, sum: duration + minutes, longest: Math.max(duration, minutes),
      })));
  const criterion = { base: "sum", shift: "cost", reverse: "longest" } as const;
  const key = criterion[condition];
  const best = pairs.sort((a, b) => a[key] - b[key])[0];
  if (!best) throw new Error("no legal pair");
  const { editor, reviewer, cost } = best;
  return { editor, reviewer, cost };
}

function schedule(jobs: readonly Job[], condition: Condition) {
  const done = new Set<string>();
  for (let i = 0; i < jobs.length; i++) {
    let next: Job | undefined;
    for (const job of jobs) {
      if (done.has(job[0]) || job[1].some(parent => !done.has(parent))) continue;
      if (!next || (condition === "base" && job[2] < next[2]) || (condition === "shift" && job[2] > next[2])) {
        next = job;
      }
    }
    if (!next) throw new Error("infeasible schedule");
    done.add(next[0]);
  }
  return { order: [...done], minutes: jobs.reduce((total, job) => total + job[2], 0) };
}

function expectation({ family, condition, input }: Case) {
  const { work } = input;
  if (work.type !== family) throw new Error("misbound task");
  switch (work.type) {
    case "data": {
      const required = { base: "paid", shift: "settled", reverse: "hold" }[condition];
      const matching = work.ledger.filter(row => row[2] === required);
      const normalize = (code: string) => code.toLowerCase().trim();
      const keys = new Set(matching.map(row => normalize(row[0])));
      const totals = [...keys].sort().map(key => [key,
        matching.filter(row => normalize(row[0]) === key).reduce((sum, row) => sum + row[1], 0)]);
      return { totals };
    }
    case "tool": {
      const stage = condition === "shift" ? "preview" : "stable";
      const files = work.files.filter(([path, , kind]) =>
        kind === stage && path.slice(0, work.root.length + 1) === work.root + "/").sort((a, b) => a[1] - b[1]);
      const target = condition === "reverse" ? files[0] : files.at(-1);
      return target ? { name: "read_file", path: target[0], value: target[3] } : { name: null };
    }
    case "workflow": return schedule(work.jobs, condition);
    case "preference": {
      const [name, date, entries] = work.expense;
      const sum = entries.reduce((n, v) => n + v, 0);
      const digits = Math.abs(sum).toString().padStart(3, "0");
      const amount = (sum < 0 ? "-" : "") + digits.slice(0, -2) + "." + digits.slice(-2);
      const formats = { base: [date, name, amount], shift: [amount, name, date], reverse: [name, date, amount] };
      return { summary: formats[condition] };
    }
    case "skill": {
      const eligible = work.pages.filter(([, type, mb]) =>
        condition === "reverse" ? type === "text" && mb <= 4 : type === "scan" && mb <= (condition === "base" ? 4 : 2));
      const apply = eligible.map(page => page[0]);
      return { apply, manual: work.pages.map(page => page[0]).filter(id => !apply.includes(id)) };
    }
    case "collaboration": return allocation(work.members, condition);
  }
}

// Only exact permutations earn a simulated field-order correction. A missing
// field, bad amount or failed transport does not imply that the user corrected it.
function reordered(expected: ReturnType<typeof expectation>, final: string) {
  if (!("summary" in expected) || !expected.summary) return false;
  const received: unknown = JSON.parse(final);
  if (!received || typeof received !== "object" || Object.keys(received).length !== 1 ||
      !("summary" in received) || !Array.isArray(received.summary)) return false;
  const fields: unknown[] = received.summary;
  if (fields.length !== expected.summary.length || !fields.every(v => typeof v === "string")) return false;
  return JSON.stringify([...expected.summary].sort()) === JSON.stringify([...fields].sort());
}

export function judge(task: Case, final: string | null, terminal: Terminal) {
  const expected = expectation(task);
  const verdict = check(expected, final, terminal);
  const wrong = verdict.error === "content";
  const error = wrong ? task.family + "_content" : verdict.error;
  const correction = wrong && verdict.format && final && reordered(expected, final)
    ? "summary_order_" + task.condition : null;
  return { pass: verdict.pass, error, correction };
}
