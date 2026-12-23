import { makeInput, type Sample } from "./instructions.js";
import type { Condition, Family, PublicInput } from "./inputs.js";
import { evaluation, training } from "./samples.js";

export type { Family, PublicInput } from "./inputs.js";
export const families = ["data", "tool", "workflow", "preference", "skill", "collaboration"] as const;
const domains = {
  data: "method", tool: "tool", workflow: "workflow", preference: "user", skill: "skill", collaboration: "collaboration",
} as const;
const timeline = [
  ["first", "base"], ["repeat", "base"], ["paraphrase", "base"], ["transfer", "base"],
  ["change", "shift"], ["recovery", "shift"], ["recovery", "shift"],
  ["reversal", "reverse"], ["reversal", "reverse"], ["boundary", "reverse"],
  ["return", "base"], ["reuse", "base"],
] as const;

export type Task = {
  readonly id: string;
  readonly step: number;
  readonly family: Family;
  readonly domain: typeof domains[Family];
  readonly kind: typeof timeline[number][0];
  readonly condition: Condition;
  readonly input: PublicInput;
};

type Discovery = Pick<Task, "family" | "condition" | "id" | "input"> & {
  readonly afterStep: number;
  readonly source: "user" | "verifier" | "peer";
};

function caseInput(sample: Sample | undefined, family: Family, condition: Condition, paraphrase = false) {
  if (!sample || sample.work.type !== family) throw new Error("missing or misplaced case for " + family);
  return makeInput(sample, condition, paraphrase);
}

// Stagger the three cohorts. Each family disappears for an entire block of other work.
// No family sees the original policy between transfer and return.
function orderedTasks(): Task[] {
  const rows: Task[] = [];
  const cohorts = [
    { pair: ["data", "workflow"], split: 10 },
    { pair: ["tool", "preference"], split: 7 },
    { pair: ["skill", "collaboration"], split: 4 },
  ] as const;
  for (const phase of ["before", "after"]) {
    for (const { pair, split } of cohorts) {
      timeline.forEach(([kind, condition], index) => {
        if ((index < split) !== (phase === "before")) return;
        for (const family of pair) {
          rows.push({
            id: family + "-" + (index + 1), step: rows.length + 1, family, domain: domains[family], kind, condition,
            input: caseInput(evaluation[family][index], family, condition, kind === "paraphrase"),
          });
        }
      });
    }
  }
  return rows;
}

export const tasks: readonly Task[] = orderedTasks();

function historyFor(family: Family): Discovery[] {
  const changes = tasks.filter(task => task.family === family);
  const source = family === "preference" ? "user"
    : family === "collaboration" || family === "workflow" ? "peer" : "verifier";
  return (["base", "shift", "reverse"] as const).map(condition => {
    const first = changes.find(task => task.condition === condition);
    if (!first) throw new Error("missing condition");
    return {
      id: "history-" + family + "-" + condition, family, afterStep: first.step, condition,
      source, input: caseInput(training[family][condition], family, condition),
    };
  });
}

export const discovery: readonly Discovery[] = families.flatMap(historyFor).sort((a, b) => a.afterStep - b.afterStep);
