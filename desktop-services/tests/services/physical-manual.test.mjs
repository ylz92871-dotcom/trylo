import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { temporaryPath } from '../../../scripts/workspace-paths.mjs';
import { createHost } from '../../src/host.mjs';
import { createManualSimulation } from '../../src/tooling/physical-design/manual.mjs';
import { encode, eventFrame } from '../../src/protocol/frames.mjs';
import { SIMULATION_TOOLS, validateInput } from '../../src/tooling/physical-design/contract.mjs';

const experiment = { task: { start_mm: [-80, 0], target_mm: [80, 0] } };
const request = () => ({ requestId: randomUUID(), experiment });
const runtime = { simulationPython: 'host-only' };

test('manual simulation validates both envelopes before discovery, MCP cannot capture', async () => {
  let discoveries = 0;
  const service = createManualSimulation({ resolve: async () => { discoveries++; return runtime; } });
  const params = request();
  for (const extra of [{ output: 'summary' }, { output: 'model' }, { name: 'study_bodies' },
    { verify: true }, { optimize: true },
    { xml: '' }, { capture: true }, { python: 'x' }, { task: { ...experiment.task, hold_ms: 0 } },
    { world: { command: 'x' } }, { stock: { axes: ['test'] } }]) {
    await assert.rejects(service.run({ ...params, experiment: { ...experiment, ...extra } }),
      { code: 'SIMULATION_INPUT' });
  }
  for (const extra of [{ command: 'x' }, { projectRoot: '.' }, { capture: true }, { requestId: '' },
    { verify: 1 }, { optimize: 'true' }, { optimize: 1 }, { optimize: null }]) {
    await assert.rejects(service.run({ ...params, ...extra }), { code: 'SIMULATION_INPUT' });
  }
  assert.throws(() => service.cancel(params), { code: 'SIMULATION_INPUT' });
  assert.throws(() => service.cancel({ requestId: params.requestId, optimize: true }), { code: 'SIMULATION_INPUT' });
  assert.equal(discoveries, 0);
  const single = SIMULATION_TOOLS.find(tool => tool.name === 'simulate_body');
  assert.throws(() => validateInput(single.inputSchema, { ...experiment, capture: true }), /invalid_design_input/);
});

test('manual verification is optional and never becomes an experiment field', async () => {
  const commands = [];
  const service = createManualSimulation({
    resolve: async () => runtime,
    compute: async (_selected, command) => {
      commands.push(command);
      return { result: {}, traces: [] };
    },
  });
  for (const verify of [false, true]) await service.run({ ...request(), verify });
  await service.run({ ...request(), optimize: false });
  await service.run({ ...request(), verify: false, optimize: true });
  assert.deepEqual(commands[0], { name: 'simulate_body', input: experiment, capture: true });
  assert.deepEqual(commands[1], { ...commands[0], verify: true });
  assert.deepEqual(commands[2], commands[0]);
  assert.deepEqual(commands[3], { ...commands[1], optimize: true });
});

test('host controls interpreter, command and trace collection, and reports missing dependencies', async () => {
  const response = { result: { attempts: [] }, traces: [] };
  const service = createManualSimulation({
    resolve: async () => runtime,
    compute: async (selected, command, signal) => {
      assert.equal(selected, runtime);
      assert.deepEqual(command, { name: 'simulate_body', input: experiment, capture: true });
      assert.equal(signal.aborted, false);
      return response;
    },
  });
  assert.deepEqual(await service.run(request()), response);
  for (const selected of [{}, { simulationError: 'simulation_venv_unavailable' }]) {
    const unavailable = createManualSimulation({ resolve: async () => selected });
    await assert.rejects(unavailable.run(request()), { code: 'SIMULATION_UNAVAILABLE', message: /TRYLO_SIMULATION_PYTHON/ });
  }
});

test('stop targets one request during discovery or compute and shutdown cancels all active jobs', async () => {
  const pending = [];
  const service = createManualSimulation({
    resolve: async () => runtime,
    compute: (_runtime, _command, signal) => new Promise((resolve, reject) => {
      pending.push(signal);
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }),
  });
  const first = request();
  const { requestId } = first;
  const early = service.run(first);
  assert.deepEqual(service.cancel({ requestId }), { cancelled: true });
  await assert.rejects(early, { code: 'SIMULATION_CANCELLED' });
  assert.equal(pending.length, 0);

  const a = service.run({ ...first, optimize: true });
  const b = service.run(request());
  await assert.rejects(service.run(first), { code: 'SIMULATION_BUSY' });
  assert.equal(pending.length, 2);
  assert.deepEqual(service.cancel({ requestId }), { cancelled: true });
  await assert.rejects(a, { code: 'SIMULATION_CANCELLED' });
  assert.deepEqual(pending.map(signal => signal.aborted), [true, false]);
  assert.deepEqual(service.cancel({ requestId }), { cancelled: false });
  service.dispose();
  await assert.rejects(b, { code: 'SIMULATION_CANCELLED' });
});

test('traces larger than the host frame travel losslessly through correlated IPC parts', async () => {
  const params = request();
  const response = { result: { attempts: [] }, traces: [{ id: 'one', frames: ['夹爪'.repeat(400000)] }] };
  const slices = [];
  const service = createManualSimulation({
    resolve: async () => runtime, compute: async () => response,
    emit: (name, part) => {
      encode(eventFrame('tooling.' + name, part));
      assert.equal(part.requestId, params.requestId);
      assert.equal(part.index, slices.length);
      slices.push(part.text);
    },
  });
  const receipt = await service.run(params);
  assert.ok(receipt.parts > 1);
  assert.equal(receipt.parts, slices.length);
  assert.deepEqual(JSON.parse(slices.join('')), response);
});

test('the real host registry exposes manual simulation and cancel without a project or MCP session', async t => {
  const scratch = temporaryPath('physical-design-profile');
  await mkdir(scratch, { recursive: true });
  const root = await mkdtemp(join(scratch, 'manual-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const previous = process.env.TRYLO_APP_DATA_DIR;
  process.env.TRYLO_APP_DATA_DIR = root;
  t.after(() => {
    if (previous === undefined) delete process.env.TRYLO_APP_DATA_DIR;
    else process.env.TRYLO_APP_DATA_DIR = previous;
  });
  // No host.start(): the registry is production code, and this does not start
  // unrelated background maintenance, client sessions, or a listening server.
  const host = createHost({ autoExit: false });
  t.after(() => host.tooling.dispose());
  const run = params => host.registry.dispatch('tooling.simulateBody', params);
  const stop = requestId => host.registry.dispatch('tooling.cancelBodySimulation', { requestId });
  const params = request();
  const bad = await run({ ...params, experiment: { ...experiment, output: 'model' } });
  assert.equal(bad.code, 'SIMULATION_INPUT');
  const pending = run(params);
  assert.deepEqual((await stop(params.requestId)).result, { cancelled: true });
  assert.equal((await pending).code, 'SIMULATION_CANCELLED');

  if (!process.env.TRYLO_SIMULATION_PYTHON) return;
  const baseline = {
    ...experiment, world: { offset_mm: [4, -3, 2], friction_scale: .22 },
  };
  const response = await run({ ...params, verify: true, experiment: baseline });
  assert.equal(response.isError, false, response.message);
  const { result, traces, robustness } = response.result;
  assert.equal(response.result.resilience, undefined);
  assert.equal(result.last_model, undefined);
  assert.equal(result.robustness, undefined);
  assert.equal(robustness.passed, 2);
  assert.deepEqual(robustness.body, result.attempts.at(-1).body);
  assert.deepEqual(result.attempts.map(attempt => attempt.verdict), ['fail', 'pass']);
  assert.deepEqual(traces.map(trace => trace.id), result.attempts.map(attempt => attempt.id));
  for (const [index, {frames}] of traces.entries()) {
    assert.ok(['clear', 'interference', 'unavailable'].includes(traces[index].solid.status));
    assert.equal(frames.at(-1).t_ms, result.attempts[index].electrical.duration_ms);
    assert.ok(frames.some(frame => frame.touch && frame.finger_n.every(n => n > 0)));
    assert.ok(frames.every((frame, i) => frame.t_ms === 10 * i));
  }
  assert.deepEqual((await stop(params.requestId)).result, { cancelled: false });

  const replacement = await run({ ...params, optimize: true, experiment: baseline });
  assert.equal(replacement.isError, false, replacement.message);
  const view = replacement.result;
  assert.equal(view.resilience.status, 'recovered');
  assert.deepEqual(view.resilience.baseline, robustness);
  assert.equal(view.resilience.baseline_id, result.attempts.at(-1).id);
  assert.equal(view.result.resilience, undefined);
  assert.equal(view.result.robustness, undefined);
  assert.equal(view.result.attempts.length, 1);
  assert.equal(view.traces.length, 1);
  const [selected] = view.result.attempts;
  const [trace] = view.traces;
  assert.deepEqual(selected.body, view.resilience.selected);
  assert.equal(selected.choice, 'robust_recovery');
  assert.deepEqual(selected.body, view.robustness.body);
  assert.equal(view.robustness.verdict, 'pass');
  assert.equal(trace.id, selected.id);
  assert.notEqual(trace.id, view.resilience.baseline_id);
  assert.equal(trace.frames.length, selected.metrics.samples);
  assert.ok(trace.frames.every(frame => frame.finger_offsets_mm?.length === 2));
  assert.ok(['clear', 'unavailable'].includes(trace.solid.status));
});
