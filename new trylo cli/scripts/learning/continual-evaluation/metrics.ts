import { arms, type Arm } from "./protocol.js";
import { tasks, families, type Task } from "./cases/corpus.js";
import type { Row } from "./runner.js";

const rate = (n: number, d: number) => d > 0 ? n / d : null;
const sum = (list: readonly number[]) => list.reduce((a, b) => a + b, 0);

export function cohort(rows: readonly Row[], units: readonly Task[] = tasks) {
  const allowed = new Set(units.map(t => t.id));
  if (rows.some(row => !allowed.has(row.id))) throw new Error("unregistered opportunity");
  const comparable: Row[] = [];
  const excluded = [];
  for (const unit of units) {
    const block = rows.filter(r => r.id === unit.id);
    if (block.length !== arms.length || !arms.every(arm => block.some(r => r.arm === arm))
        || new Set(block.map(r => r.match)).size !== 1 || new Set(block.map(r => r.wireHash)).size !== 1 || block.some(r => r.issues.length ||
          r.step !== unit.step || r.family !== unit.family || r.condition !== unit.condition || r.kind !== unit.kind || r.domain !== unit.domain)) {
      excluded.push({ id: unit.id, assigned: block.map(r => r.arm), issues: block.flatMap(r => r.issues) });
    } else comparable.push(...block);
  }
  return { comparable, excluded };
}

function recurring(rows: readonly Row[]) {
  const previous = new Map<string, string | null>(), corrections = new Set<string>();
  let atRisk = 0, same = 0, repeatedCorrections = 0, requests = 0;
  for (const row of rows) {
    const key = row.family + "/" + row.condition;
    const first = row.attempts[0];
    if (first?.terminal === "completed") {
      const error = first.verdict.error;
      if (previous.get(key)) {
        atRisk++;
        if (previous.get(key) === error) same++;
      }
      previous.set(key, error);
    } else previous.delete(key);
    const correction = row.attempts.at(-1)?.verdict.correction;
    if (correction) {
      requests++;
      if (corrections.has(correction)) repeatedCorrections++;
      corrections.add(correction);
    }
  }
  return { atRisk, same, rate: rate(same, atRisk), requests, repeatedCorrections };
}

export function totals(rows: readonly Row[]) {
  const attempts = rows.flatMap(row => row.attempts).filter(attempt => attempt.terminal !== "not_started");
  const known = sum(attempts.map(a => a.known)), held = sum(attempts.map(a => a.held));
  const study = rows.flatMap(row => row.history.map(h => h.cost));
  const components = { preparation: sum(rows.map(r => r.acquisition)), central: sum(study.map(c => c.central)),
    research: sum(study.map(c => c.research)), review: sum(study.map(c => c.review)),
    maintenance: sum(study.map(c => c.maintenance)) };
  const first = rows.filter(row => row.first).length, passed = rows.filter(row => row.final);
  const delivered = attempts.filter(a => a.delivery === "accepted");
  const foregroundOnly = rows.some(row => row.mode === "provider");
  const reported = foregroundOnly ? known : known + sum(Object.values(components));
  const n = rows.length;
  return {
    n, first, firstRate: rate(first, n), final: passed.length, finalRate: rate(passed.length, n),
    attempts: attempts.length, meanAttemptsAssigned: rate(attempts.length, n),
    meanAttemptsCompleted: rate(sum(passed.map(r => r.attempts.length)), passed.length),
    repeat: recurring(rows), retry: rows.filter(row => row.attempts.length > 1).length,
    terminal: Object.fromEntries([...new Set(rows.map(r => r.terminal))].map(key => [key, rows.filter(r => r.terminal === key).length])),
    unconfirmed: attempts.filter(a => a.delivery === "unknown").length,
    shown: delivered.filter(a => a.exposed).length, used: delivered.filter(a => a.adoption === "used").length,
    slotChars: sum(delivered.map(a => a.contextChars ?? 0)), peakChars: Math.max(0, ...delivered.map(a => a.contextChars ?? 0)),
    assetsAtLastObservation: rows.at(-1)?.after.assets ?? null,
    work: { simulatedStudy: components, unit: foregroundOnly ? "foreground_tokens" : "simulated",
      execution: known, reported, held, total: foregroundOnly || held || !n ? null : reported },
  };
}

// On a common prefix, losing any completed B task makes savings quality-incomparable.
// A higher pass count elsewhere cannot erase this loss.
export function relative(left: readonly Row[], right: readonly Row[]) {
  if (left.length !== right.length || left.some((r, i) => r.id !== right[i]?.id || r.match !== right[i]?.match)) {
    throw new Error("unpaired comparison");
  }
  const count = (test: (a: Row, b: Row) => boolean) => left.filter((r, i) => test(r, right[i]!)).length;
  const wins = count((a, b) => a.final && !b.final), losses = count((a, b) => !a.final && b.final);
  const up = count((a, b) => a.first && !b.first), down = count((a, b) => !a.first && b.first);
  const transfer = (a: Row, b: Row) => a.kind === "transfer" && a.attempts[0]?.terminal === "completed"
    && b.attempts[0]?.terminal === "completed";
  const positive = count((a, b) => transfer(a, b) && a.first && !b.first);
  const negative = count((a, b) => transfer(a, b) && !a.first && b.first);
  const leftUnits = totals(left).work.total, rightUnits = totals(right).work.total;
  const delta = leftUnits === null || rightUnits === null ? null : rightUnits - leftUnits;
  const unknown = count((a, b) => a.terminal !== "completed" || b.terminal !== "completed");
  return { n: left.length, wins, losses, ties: left.length - wins - losses, up, down, unknown,
    transfer: { n: count(a => a.kind === "transfer"), assessed: count(transfer), positive, negative },
    rawSaving: delta, net: losses || unknown ? null : delta,
    // For any assumed value v >= 0 per pass, the sensitivity is rawSaving + v * passDelta.
    passDelta: wins - losses, dominated: delta !== null && !unknown && delta < 0 && wins <= losses };
}

function retention(rows: readonly Row[]) {
  const outcomes = families.map(family => {
    const group = rows.filter(row => row.family === family);
    const probe = group.find(r => r.kind === "return");
    const change = group.find(r => r.kind === "change");
    const anchor = group.filter(r => change && r.step < change.step && r.condition === probe?.condition && r.first).at(-1);
    const shifts = group.filter(r => r.condition === "shift");
    const recovered = shifts.length === 3 ? shifts.findIndex(r => r.first) : -1;
    const eligible = anchor && probe?.attempts[0]?.terminal === "completed";
    return { family, anchor: anchor?.step ?? null, probe: probe?.step ?? null,
      intervening: anchor && probe ? probe.step - anchor.step - 1 : null,
      forgotten: eligible ? !probe.first : null, changedObservations: shifts.length,
      recoveryOpportunities: recovered < 0 ? null : recovered + 1 };
  });
  const eligible = outcomes.filter(r => r.forgotten !== null), lost = eligible.filter(r => r.forgotten);
  const recovered = outcomes.flatMap(r => r.recoveryOpportunities ?? []);
  return { outcomes, eligible: eligible.length, lost: lost.length, lossRate: rate(lost.length, eligible.length),
    recovered: recovered.length, meanToRecovery: rate(sum(recovered), recovered.length) };
}

function split(rows: readonly Row[], key: "family" | "domain" | "origin" | "kind") {
  return Object.fromEntries([...new Set(rows.map(r => r[key]))].map(value =>
    [value, totals(rows.filter(r => r[key] === value))]));
}

export function trajectory(rows: readonly Row[], arm: Arm) {
  const own = rows.filter(row => row.arm === arm), control = rows.filter(row => row.arm === "B");
  return own.map((row, index) => {
    const prefix = own.slice(0, index + 1), cum = totals(prefix);
    const contrast = relative(prefix, control.slice(0, index + 1));
    return { step: row.step, id: row.id, arm, family: row.family, domain: row.domain, origin: row.origin,
      first: row.first, final: row.final, selected: row.proposedVersion, adoption: row.attempts[0]?.adoption ?? null,
      error: row.attempts[0]?.verdict.error ?? null, updates: row.history.map(h => h.id + "/" + h.status),
      assets: row.after.assets, archiveBytes: row.after.assetBytes, slotChars: cum.slotChars, firstRate: cum.firstRate,
      complete: cum.final, mistakesRepeated: cum.repeat.same, correctionsRepeated: cum.repeat.repeatedCorrections,
      cost: cum.work, versusB: contrast };
  });
}

export function report(rows: readonly Row[]) {
  const { comparable, excluded } = cohort(rows);
  const perArm = (arm: Arm) => comparable.filter(r => r.arm === arm);
  const curves = arms.map(arm => trajectory(comparable, arm));
  const summary = arms.map((arm, i) => {
    const own = perArm(arm), curve = curves[i]!;
    const parity = excluded.length ? undefined : curve.find(point => point.versusB.net !== null && point.versusB.net > 0);
    const balance = relative(own, perArm("B"));
    return { arm, assigned: totals(rows.filter(r => r.arm === arm)), comparable: totals(own), versusB: balance,
      retention: retention(own), firstPositiveAtEqualOrHigherQuality: parity?.step ?? null,
      sustainedPayback: balance.net !== null && balance.net > 0 && !excluded.length
        ? curve.find((_, j) => curve.slice(j).every(p => (p.versusB.net ?? 0) > 0))?.step ?? null : null,
      byFamily: split(own, "family"), byDomain: split(own, "domain"),
      bySelectedSource: split(own, "origin"), byKind: split(own, "kind") };
  });
  return { summary, excluded, curves, feedbackVsFrozen: relative(perArm("D"), perArm("C")),
    userAblation: relative(perArm("D"), perArm("E")) };
}
