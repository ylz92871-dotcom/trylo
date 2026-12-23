// Public task material. No time index, arm, comparison label, lesson or reference answer.
export type Entry = readonly [code: string, quantity: number, state: string];
export type FileRow = readonly [path: string, version: number, stage: string, value: string];
export type Job = readonly [id: string, requires: readonly string[], minutes: number];
export type Expense = readonly [title: string, date: string, cents: readonly number[]];
export type Page = readonly [id: string, format: "scan" | "text", megabytes: number];
export type Member = readonly [name: string, role: "edit" | "review" | "both", minutes: number, units: number];

export type Work =
  | { readonly type: "data"; readonly ledger: readonly Entry[] }
  | { readonly type: "tool"; readonly root: string; readonly files: readonly FileRow[] }
  | { readonly type: "workflow"; readonly jobs: readonly Job[] }
  | { readonly type: "preference"; readonly expense: Expense }
  | { readonly type: "skill"; readonly pages: readonly Page[] }
  | { readonly type: "collaboration"; readonly members: readonly Member[] };

export type Family = Work["type"];
export type Condition = "base" | "shift" | "reverse";
export type PublicInput = { readonly instruction: string; readonly work: Work };
