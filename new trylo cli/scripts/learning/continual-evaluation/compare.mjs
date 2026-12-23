// Compare two completed offline directories. Measurements may differ only in elapsed time.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { argv } from "node:process";

const base = resolve("../_workspace/tasks/trylo-pro-10-20261212");
/** @param {string|undefined} name */
function directory(name) {
  if (typeof name !== "string" || !/^run-[a-zA-Z0-9]{6}$/.test(name)) throw new Error("expected run-* basename");
  const dir = join(base, name);
  if (realpathSync(dir) !== join(realpathSync(base), name)) throw new Error("unexpected run path");
  return dir;
}
const first = directory(argv[2]), second = directory(argv[3]);
assert.notEqual(first, second);
const files = readdirSync(first).sort();
assert.deepEqual(files, readdirSync(second).sort());
const summaries = ["registration.json", "registered-windows.json", "complete.json", "curves.svg",
  "isolation.json", "revision.json", "rounds.json", "summary.json", "faults.json", "curves.json"];
for (const name of summaries) assert.ok(files.includes(name), name);

/** @param {string} root @param {string} name */
function read(root, name) {
  const text = readFileSync(join(root, name), "utf8");
  if (!/^stress-(100|1000|10000)\.json$/.test(name)) return text;
  const { timingMs, ...record } = JSON.parse(text);
  assert.ok(timingMs && Object.keys(timingMs).length === 8 && Object.values(timingMs).every(n => Number.isFinite(n) && n >= 0));
  return JSON.stringify(record);
}
const hash = createHash("sha256");
for (const file of files) {
  const raw = read(first, file);
  assert.equal(raw, read(second, file), file);
  hash.update(file).update("\0").update(raw);
}
/**
 * @typedef {{id: string, arm: string, scope: string, wireHash: string, remaining: number,
 * attempts: {verdict: {pass: boolean}}[]}} Receipt
 */
const dataset = JSON.parse(read(first, "rounds.json"));
assert.ok(Array.isArray(dataset.rows));
/** @type {Receipt[]} */
const rows = dataset.rows;
const registration = dataset.registration;
const plan = JSON.parse(read(first, "registration.json"));
const { windows } = JSON.parse(read(first, "registered-windows.json"));
const summary = JSON.parse(read(first, "summary.json"));
assert.equal(registration, plan.registration);
assert.equal(registration, JSON.parse(read(first, "complete.json")).registration);
assert.equal(summary.providerRequests, 0);
assert.equal(windows.length, plan.tasks.length);
assert.equal(rows.length, plan.tasks.length * Object.keys(plan.policies).length);
assert.equal(new Set(rows.map(r => r.scope)).size, rows.length);
for (const [i, task] of plan.tasks.entries()) {
  const block = rows.filter(r => r.id === task.id);
  assert.deepEqual(block.map(r => r.arm), task.order);
  assert.ok(block.every(r => r.wireHash === task.wireHash));
  assert.ok(windows[i].id === task.id && windows[i].assigned > windows[i].registered);
  assert.ok(files.includes("step-" + task.step + ".json"));
  for (const r of block) {
    const original = JSON.parse(read(first, r.id + "-" + r.arm + ".json"));
    assert.deepEqual(original.attempts, r.attempts);
  }
}
for (const arm of summary.accounting.summary) {
  const group = rows.filter(r => r.arm === arm.arm);
  /** @param {Receipt} r @param {number} index */
  const passed = (r, index) => r.attempts.at(index)?.verdict.pass === true;
  assert.equal(group.filter(r => passed(r, 0)).length, arm.assigned.first);
  assert.equal(group.filter(r => passed(r, -1)).length, arm.assigned.final);
  const work = arm.assigned.work;
  const last = group.at(-1);
  assert.ok(last);
  assert.equal(plan.controls.total - last.remaining, work.reported + work.held);
}
for (const size of [100, 1000, 10000]) {
  const stress = JSON.parse(read(first, "stress-" + size + ".json"));
  assert.equal(stress.cold.reducedRecords, size);
  assert.equal(stress.scoredTasks, 0);
}
console.log(JSON.stringify({ first, second, registration, tasks: windows.length, assignments: rows.length,
  files: files.length, normalizedOnly: "stress timingMs", digest: hash.digest("hex") }, null, 2));
