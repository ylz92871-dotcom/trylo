// Secondary, post-hoc counterfactual. Never sends an extra provider request.
// Test the identical public input before and after a shift without feeding it back.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { argv } from "node:process";
import { pathToFileURL } from "node:url";

const name = argv[2];
if (!name || !/^run-[A-Za-z0-9]{6}$/.test(name)) throw new Error("expected an offline run basename");
const job = "trylo-pro-10-20261212";
const scratch = resolve("../_workspace/tmp", job);
const evidence = resolve("../_workspace/tasks", job);
const work = join(scratch, name);
assert.equal(realpathSync(work), join(realpathSync(scratch), name));

/** @param {string} file */
const mod = file => import(pathToFileURL(join(scratch, "build", file + ".js")).href);
const local = "scripts/learning/continual-evaluation/";
const { tasks, families } = await mod(local + "cases/corpus");
const { planFor, arms, controls } = await mod(local + "protocol");
const { saveText, save } = await mod(local + "evidence");
const { contentHashOf, sha256Hex } = await mod("src/internal/learning/control/hash");
const { decodeLog, encodeRecord } = await mod("src/internal/adapters/learning-store/codec");
const { BOARD_LOG_FILE } = await mod("src/internal/adapters/learning-store/board-replay");
const { select, snapshot } = await mod(local + "method");
const { attemptTask } = await mod(local + "runner");
const transport = (await mod(local + "transport")).local;
const { origins } = await mod(local + "learning");

/** @param {string} file */
const read = file => JSON.parse(readFileSync(join(evidence, name, file + ".json"), "utf8"));
const plan = planFor();
assert.deepEqual(read("registration"), plan);
assert.equal(read("complete").registration, plan.registration);
assert.equal(read("summary").providerRequests, 0);
const batch = read("rounds");
assert.equal(batch.registration, plan.registration);
assert.ok(Array.isArray(batch.rows) && batch.rows.length === tasks.length * arms.length);
const output = mkdtempSync(join(evidence, "matched-"));
const tmp = mkdtempSync(join(scratch, "matched-"));
save(output, "design", { source: name, registration: plan.registration, extraScoredTasks: 0,
  prior: "immediately before change", current: "immediately before return",
  tasks: ["return", "reuse"], measures: "first answer", mode: "controlled-post-hoc",
  code: sha256Hex(readFileSync(new URL(import.meta.url), "utf8")) });

/** @param {string} arm @param {string} family @param {string} kind */
function rowOf(arm, family, kind) {
  const found = batch.rows.filter((/** @type {{arm:string, family:string, kind:string}} */ r) => r.arm === arm && r.family === family && r.kind === kind);
  assert.equal(found.length, 1);
  return found[0];
}

/** @param {string} arm @param {string} family @param {string} kind @param {unknown[]} records */
async function prefix(arm, family, kind, records) {
  const anchor = rowOf(arm, family, kind);
  assert.ok(Number.isSafeInteger(anchor.before?.sequence) && anchor.before.sequence >= 0);
  const root = join(tmp, arm + "-" + family + "-" + kind);
  mkdirSync(root);
  const bytes = records.slice(0, anchor.before.sequence).map(encodeRecord).join("");
  saveText(root, BOARD_LOG_FILE, bytes);
  assert.deepEqual(await snapshot(root), anchor.before);
  const sources = origins();
  for (const r of batch.rows) {
    if (r.arm !== arm || r.step >= anchor.step) continue;
    for (const event of r.history) if (event.version) sources.set("proposal:" + event.id, event.source);
  }
  return { root, sources, step: anchor.step };
}

/** @param {string} arm @param {{id:string,input:object}} task @param {Awaited<ReturnType<typeof prefix>>} past */
async function check(arm, task, past) {
  const slot = await select(past.root, arm, task, past.sources);
  const result = await attemptTask(task, slot, transport, arm, controls.perTask);
  return { cutoff: past.step, selected: slot.version, source: slot.source, hint: slot.hint,
    first: result.first, finalHash: result.attempts[0].finalHash };
}

const rows = [];
for (const arm of arms) {
  const log = decodeLog(readFileSync(join(work, arm, "learning", "board", BOARD_LOG_FILE), "utf8"));
  assert.ok(log.ok && !log.discardedTornTail);
  for (const family of families) {
    const prior = await prefix(arm, family, "change", log.records);
    for (const kind of ["return", "reuse"]) {
      const current = await prefix(arm, family, kind, log.records);
      const task = tasks.find((/** @type {{family:string, kind:string}} */ t) => t.family === family && t.kind === kind);
      const earlier = await check(arm, task, prior), later = await check(arm, task, current);
      const scored = rowOf(arm, family, kind);
      assert.equal(contentHashOf(task.input), plan.tasks[current.step - 1].inputHash);
      assert.equal(later.finalHash, scored.attempts[0].finalHash);
      assert.equal(later.first, scored.first);
      if (["A", "B", "C"].includes(arm)) assert.equal(earlier.finalHash, later.finalHash);
      const row = { arm, family, id: task.id, earlier, later, change: Number(later.first) - Number(earlier.first) };
      rows.push(row);
      save(output, arm + "-" + task.id, row);
    }
  }
}
save(output, "matched", { rows, digest: contentHashOf(rows) });
rmSync(tmp, { recursive: true });
console.log(JSON.stringify({ output, digest: contentHashOf(rows), differences: rows.filter(r => r.change) }));
