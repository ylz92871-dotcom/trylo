import { readFileSync } from "node:fs";
import { join } from "node:path";
import { contentHashOf, sha256Hex } from "../../../src/internal/learning/control/hash.js";
import { load } from "./store.js";
import { arms, controls } from "./protocol.js";
import { tasks, discovery } from "./cases/corpus.js";
import type { Row } from "./runner.js";

// Cross-check the recorded trajectory against each independent, on-disk Board.
export async function isolation(rows: readonly Row[], workspace: string) {
  const paths = new Set<string>();
  const audits = [];
  for (const arm of arms) {
    const group = rows.filter(r => r.arm === arm);
    if (group.length !== tasks.length) throw new Error("incomplete schedule");
    let balance: number = controls.total;
    let previous = group[0]!.before;
    for (const [i, row] of group.entries()) {
      const unit = tasks[i]!;
      if (paths.has(row.scope) || row.scope !== arm + "/" + unit.id || row.before.boardHash !== previous.boardHash) {
        throw new Error("non-isolated timeline");
      }
      paths.add(row.scope);
      const read = readFileSync(join(workspace, row.scope, "public.json"), "utf8");
      if (read !== JSON.stringify(unit.input) || sha256Hex(read) !== row.wireHash) throw new Error("workspace mutation");
      if (arm === "E" && row.history.some(h => h.source === "user" && h.status !== "withheld" && h.status !== "unfunded")) {
        throw new Error("feedback leakage");
      }
      const allowed = discovery.filter(item => item.afterStep === row.step);
      if (row.history.length !== allowed.length || row.history.some(h => !allowed.some(item => item.id === h.id))) {
        throw new Error("unexpected history");
      }
      const cost = row.history.flatMap(h => Object.values(h.cost)).reduce((a, b) => a + b, 0);
      const attempts = row.attempts.reduce((n, a) => n + a.known + a.held, 0);
      balance -= row.acquisition + attempts + (row.mode === "controlled" ? cost : 0);
      if (balance !== row.remaining || balance < 0 || row.spent !== attempts || attempts > controls.perTask) {
        throw new Error("unbalanced budget");
      }
      previous = row.after;
    }
    const board = await load(join(workspace, arm, "learning", "board"));
    const serialized = JSON.stringify(board);
    if (contentHashOf(board) !== previous.boardHash || tasks.some(t => serialized.includes(JSON.stringify(t.id)))) {
      throw new Error("unexpected Board content");
    }
    audits.push({ arm, tasks: group.length, initialHash: group[0]!.before.boardHash,
      finalHash: previous.boardHash, balance, assets: previous.assets, sequence: board.sequence });
  }
  if (new Set(audits.map(a => a.initialHash)).size !== 1 ||
    audits.slice(0, 3).some(a => a.initialHash !== a.finalHash)) throw new Error("unintended learning");
  return { workspaces: paths.size, audits };
}
