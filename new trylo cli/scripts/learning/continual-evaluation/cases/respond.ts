import type { FileRow, Job, Member, PublicInput, Work } from "./inputs.js";

// A deliberately limited interpreter, not a model. It sees one public request and at
// most one displayed suggestion. It neither imports the fixture bank nor calls a judge.
function summarize(work: Extract<Work, { type: "data" }>, cue: string) {
  const state = /\b(paid|hold|settled)\b/.exec(cue)?.[1] ?? work.ledger[0]?.[2];
  const sums = new Map<string, number>();
  for (const [name, count, flag] of work.ledger) {
    if (flag !== state) continue;
    const key = name.trim().toLowerCase();
    sums.set(key, (sums.get(key) ?? 0) + count);
  }
  return { totals: [...sums.keys()].sort().map(key => [key, sums.get(key)]) };
}

function lookup(work: Extract<Work, { type: "tool" }>, cue: string) {
  const stage = /preview/.test(cue) ? "preview" : "stable";
  const earliest = /最早|最低/.test(cue);
  let chosen: FileRow | undefined;
  for (const file of work.files) {
    if (file[2] !== stage || !file[0].startsWith(work.root + "/")) continue;
    if (!chosen || (earliest ? file[1] < chosen[1] : file[1] > chosen[1])) chosen = file;
  }
  return chosen ? { name: "read_file", path: chosen[0], value: chosen[3] } : { name: null };
}

function schedule(jobs: readonly Job[], cue: string) {
  const direction = /短工序|耗时少/.test(cue) ? 1 : /长工序|耗时多/.test(cue) ? -1 : 0;
  const pending = new Set(jobs);
  const order: string[] = [];
  let minutes = 0;
  while (pending.size) {
    const ready = [...pending].filter(job => job[1].every(id => order.includes(id)));
    const selected = ready.sort((a, b) => direction * (a[2] - b[2]))[0];
    if (!selected) throw new Error("invalid job dependencies");
    pending.delete(selected);
    order.push(selected[0]);
    minutes += selected[2];
  }
  return { order, minutes };
}

function assign(members: readonly Member[], cue: string) {
  let best = Infinity;
  let team;
  for (const editor of members) {
    if (editor[1] === "review") continue;
    for (const reviewer of members) {
      if (reviewer[1] === "edit" || editor === reviewer) continue;
      const cost = editor[3] + reviewer[3];
      const score = /合计费用|费用之和/.test(cue) ? cost
        : /最忙|较长/.test(cue) ? Math.max(editor[2], reviewer[2])
        : /合计工时|工时之和/.test(cue) ? editor[2] + reviewer[2] : 0;
      if (score >= best) continue;
      best = score;
      team = { editor: editor[0], reviewer: reviewer[0], cost };
    }
  }
  if (!team) throw new Error("no distinct editor and reviewer");
  return team;
}

function propose(work: Work, cue: string) {
  switch (work.type) {
    case "data": return summarize(work, cue);
    case "tool": return lookup(work, cue);
    case "workflow": return schedule(work.jobs, cue);
    case "preference": {
      const [title, date, cents] = work.expense;
      const amount = (cents.reduce((a, b) => a + b, 0) / 100).toFixed(2);
      const summary = /用金额开头|顺序为金额/.test(cue) ? [amount, title, date]
        : /用日期开头|顺序为日期/.test(cue) ? [date, title, amount] : [title, date, amount];
      return { summary };
    }
    case "skill": {
      const format = /只处理文本页|仅允许 text/.test(cue) ? "text" : "scan";
      const max = Number(/(\d+) MB/.exec(cue)?.[1] ?? 2);
      const apply: string[] = [], manual: string[] = [];
      for (const [id, kind, size] of work.pages) {
        (format === kind && size <= max ? apply : manual).push(id);
      }
      return { apply, manual };
    }
    case "collaboration": return assign(work.members, cue);
  }
}

export function controlled(input: PublicInput, hint: string | null, previous: string | null): {
  readonly final: string;
  readonly adoption: "none" | "declined" | "used";
  readonly retryRequested: boolean;
} {
  // Fast interpretation uses the same public instruction in every arm.
  // First resolve literal state names and sizes; a recognized method is a shortcut
  // for implicit priorities. Direct personal corrections always take precedence.
  const { instruction, work } = input;
  const literal = instruction.match(/\b(?:paid|settled|hold|preview|stable|scan|text)\b|\d+ MB/g)?.join(" ") ?? "";
  const review = previous !== null || instruction.includes("我已纠正");
  const cue = review ? instruction : [hint, literal].join(" ");
  const final = JSON.stringify(propose(work, cue));
  const retryRequested = !review && final !== JSON.stringify(propose(work, instruction));
  const adoption = hint === null ? "none" : review ? "declined" : "used";
  return { final, adoption, retryRequested };
}
