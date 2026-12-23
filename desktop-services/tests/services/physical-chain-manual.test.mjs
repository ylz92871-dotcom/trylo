import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { repositoryRoot, temporaryPath } from '../../../scripts/workspace-paths.mjs';
import { createHost } from '../../src/host.mjs';
import { createManualSimulation } from '../../src/tooling/physical-design/manual.mjs';
import { SIMULATION_TOOLS, SYNTHESIS_SCHEMA, validateInput } from '../../src/tooling/physical-design/contract.mjs';
import { compute, designHealth, findDesignRuntime, simulationFailure } from '../../src/tooling/physical-design/runtime.mjs';
import { encode, eventFrame, FRAME_LIMIT } from '../../src/protocol/frames.mjs';

const task = { start_mm: [-80, 0], target_mm: [80, 0] };
const retry = { task, resources: { grip_forces_n: [1], hinges: 2 }, world: { friction_scale: .334 } };
const blind = { task, world: { blind: true } };
const experiment = { task };
const runtime = { simulationPython: 'host-only' };
const request = () => ({ requestId: randomUUID(), experiment });
const chain = (input = retry) => ({ mode: 'synthesis', requestId: randomUUID(), experiment: input });

test('cancellation during the final part cannot return a successful synthesis', async () => {
  const params = chain();
  const payload = { data: 'x'.repeat(FRAME_LIMIT) };
  let received = 0;
  const service = createManualSimulation({
    resolve: async () => runtime,
    compute: async () => payload,
    emit: async (_, part) => {
      received += part.text.length;
      if (received === JSON.stringify(payload).length) {
        assert.equal(service.cancel({ requestId: params.requestId }).cancelled, true);
      }
    },
  });
  await assert.rejects(service.run(params), { code: 'SIMULATION_CANCELLED' });
  assert.deepEqual(service.cancel({ requestId: params.requestId }), { cancelled: false });
});

test('synthesis entry shares SYNTHESIS_SCHEMA with the MCP tool and never accepts output', () => {
  const tool = SIMULATION_TOOLS.find(t => t.name === 'synthesize_body');
  assert.deepEqual(Object.keys(tool.inputSchema.properties), ['task', 'resources', 'world', 'output']);
  assert.deepEqual(tool.inputSchema.required, ['task']);
  for (const [key, schema] of Object.entries(SYNTHESIS_SCHEMA.properties)) {
    assert.deepEqual(tool.inputSchema.properties[key], schema);
  }
  assert.deepEqual(SYNTHESIS_SCHEMA.required, ['task']);
  validateInput(SYNTHESIS_SCHEMA, { task });
  validateInput(SYNTHESIS_SCHEMA, retry);
  validateInput(tool.inputSchema, { ...retry, output: 'model' });
  for (const bad of [{ ...retry, output: 'summary' }, { ...retry, stock: {} },
    { ...retry, verify: true }, { ...retry, capture: true }, { ...retry, reverse_x: true }]) {
    assert.throws(() => validateInput(SYNTHESIS_SCHEMA, bad), /invalid_design_input/);
  }
});

test('synthesis rejects model output, stock, verification flags, capture and unknown modes before discovery', async () => {
  let discoveries = 0;
  const service = createManualSimulation({ resolve: async () => { discoveries++; return runtime; } });
  const params = chain();
  for (const extra of [{ output: 'summary' }, { output: 'model' }, { stock: { axes: ['xz'] } },
    { verify: true }, { optimize: true }, { capture: true }, { reverse_x: true },
    { name: 'study_bodies' }, { xml: '' }, { python: 'x' }]) {
    await assert.rejects(service.run({ ...params, experiment: { ...retry, ...extra } }),
      { code: 'SIMULATION_INPUT' });
  }
  for (const other of [{ mode: 'chain' }, { mode: '' }, { mode: null }, { mode: 'Study' },
    { mode: 'synthesis', output: 'model' }, { mode: 'synthesis', verify: true },
    { mode: 'synthesis', optimize: false }, { mode: 'synthesis', capture: true },
    { mode: 'synthesis', stock: {} }, { mode: 'synthesis', experiment: { ...retry, output: 'model' } },
    { mode: 'synthesis', experiment: { ...retry, stock: {} } }]) {
    await assert.rejects(service.run({ ...params, ...other }), { code: 'SIMULATION_INPUT' });
  }
  await assert.rejects(service.run({ ...params, requestId: '' }), { code: 'SIMULATION_INPUT' });
  await assert.rejects(service.run({ ...params, requestId: 'not valid' }), { code: 'SIMULATION_INPUT' });
  assert.throws(() => service.cancel({ requestId: params.requestId, mode: 'synthesis' }),
    { code: 'SIMULATION_INPUT' });
  assert.equal(discoveries, 0);
});

test('synthesis runs the host worker with capture while the slide-table command stays unchanged', async () => {
  const commands = [];
  const service = createManualSimulation({
    resolve: async () => runtime,
    compute: async (_selected, command) => {
      commands.push(command);
      return { result: {}, traces: [] };
    },
  });
  await service.run(chain());
  await service.run(request());
  await service.run({ ...request(), verify: true });
  await service.run({ ...request(), verify: false, optimize: true });
  assert.deepEqual(commands[0], { name: 'synthesize_body', input: retry, capture: true });
  assert.deepEqual(commands[1], { name: 'simulate_body', input: experiment, capture: true });
  assert.deepEqual(commands[2], { ...commands[1], verify: true });
  assert.deepEqual(commands[3], { ...commands[1], verify: true, optimize: true });
});

test('synthesis never starts computing without a simulation runtime and repeated ids stay busy', async () => {
  let computed = 0;
  for (const selected of [{}, { simulationError: 'simulation_venv_unavailable' },
    { simulationError: 'simulation_launcher_failed', simulationExitCode: '0xC0000142' },
    { simulationError: 'simulation_dependency_missing' }]) {
    const unavailable = createManualSimulation({
      resolve: async () => selected,
      compute: async () => { computed++; return {}; },
    });
    await assert.rejects(unavailable.run(chain()),
      { code: 'SIMULATION_UNAVAILABLE', message: /TRYLO_SIMULATION_PYTHON/ });
  }
  assert.equal(computed, 0);

  // A launcher that dies before Python starts and a missing package must not
  // collapse into one reason, and the health detail keeps the exact status.
  const crashed = Object.assign(new Error('design_worker_failed'), { exitCode: -1073741502 });
  assert.deepEqual(simulationFailure(crashed),
    { reason: 'simulation_launcher_failed', status: '0xC0000142' });
  assert.deepEqual(simulationFailure(new Error('simulation_dependency_missing')),
    { reason: 'simulation_dependency_missing', status: null });
  const health = await designHealth(async () => ({ simulationError: 'simulation_launcher_failed',
    simulationExitCode: '0xC0000142' }));
  assert.equal(health.health.available, true);
  assert.match(health.health.detail, /simulation_launcher_failed 0xC0000142/);
  assert.doesNotMatch(health.health.detail, /simulation_dependency_missing/);

  const running = [];
  const service = createManualSimulation({
    resolve: async () => runtime,
    compute: (_runtime, _command, signal) => new Promise((resolve, reject) => {
      running.push(signal);
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }),
  });
  const params = chain();
  const first = service.run(params);
  const legacy = service.run({ requestId: params.requestId, experiment });
  await assert.rejects(legacy, { code: 'SIMULATION_BUSY' });
  await assert.rejects(service.run(params), { code: 'SIMULATION_BUSY' });
  await assert.rejects(service.run({ ...params, experiment: blind }), { code: 'SIMULATION_BUSY' });
  assert.equal(running.length, 1);
  assert.deepEqual(service.cancel({ requestId: params.requestId }), { cancelled: true });
  await assert.rejects(first, { code: 'SIMULATION_CANCELLED' });
});

test('cancelling one request leaves concurrent synthesis and slide-table runs untouched', async () => {
  const pending = [];
  const service = createManualSimulation({
    resolve: async () => runtime,
    compute: (_runtime, command, signal) => new Promise((resolve, reject) => {
      pending.push({ name: command.name, signal, resolve });
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }),
  });
  const first = chain();
  const second = chain(blind);
  const legacy = request();
  const chainRun = service.run(first);
  const blindRun = service.run(second);
  const tableRun = service.run(legacy);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(pending.map(entry => entry.name), ['synthesize_body', 'synthesize_body', 'simulate_body']);
  assert.equal(service.cancel({ requestId: first.requestId }).cancelled, true);
  await assert.rejects(chainRun, { code: 'SIMULATION_CANCELLED' });
  assert.deepEqual(pending.map(entry => entry.signal.aborted), [true, false, false]);
  pending[2].resolve({ result: {}, traces: [] });
  assert.deepEqual(await tableRun, { result: {}, traces: [] });
  assert.equal(service.cancel({ requestId: second.requestId }).cancelled, true);
  await assert.rejects(blindRun, { code: 'SIMULATION_CANCELLED' });
  assert.deepEqual(service.cancel({ requestId: first.requestId }), { cancelled: false });

  const discovery = createManualSimulation({
    resolve: async () => runtime,
    compute: () => assert.fail('cancelled discovery must not compute'),
  });
  const early = chain();
  const run = discovery.run(early);
  assert.deepEqual(discovery.cancel({ requestId: early.requestId }), { cancelled: true });
  await assert.rejects(run, { code: 'SIMULATION_CANCELLED' });
});

test('a real retry synthesis reassembles its two-attempt view from correlated IPC parts',
  { skip: !process.env.TRYLO_SIMULATION_PYTHON }, async () => {
    const selected = await findDesignRuntime(repositoryRoot);
    const direct = await compute(selected, { name: 'synthesize_body', input: retry, capture: true });
    const params = chain();
    const parts = [];
    const service = createManualSimulation({
      resolve: async () => selected,
      emit: (name, part) => {
        assert.equal(name, 'bodySimulationPart');
        encode(eventFrame('tooling.' + name, part));
        assert.equal(part.requestId, params.requestId);
        assert.equal(part.index, parts.length);
        parts.push(part.text);
      },
    });
    const response = await service.run(params);
    assert.ok(response.parts > 1, 'the retry view must exceed one IPC frame');
    assert.equal(response.parts, parts.length);
    assert.deepEqual(JSON.parse(parts.join('')), direct);

    const run = JSON.parse(parts.join(''));
    const { result, traces } = run;
    assert.equal(result.last_model, undefined);
    assert.equal(result.verdict, 'pass');
    assert.equal(result.selected_id, result.attempts.at(-1).id);
    assert.ok(result.attempts.length > 1, 'this case needs a redesigned second attempt');
    assert.equal(result.attempts[0].verdict, 'fail');
    assert.equal(result.attempts.at(-1).verdict, 'pass');
    assert.equal(traces.length, result.attempts.length);
    traces.forEach((trace, index) => {
      assert.equal(trace.id, result.attempts[index].id);
      assert.equal(trace.frames.length, result.attempts[index].metrics.samples);
    });
  });

test('a real blind synthesis stays unknown, keeps no traces and reports no model',
  { skip: !process.env.TRYLO_SIMULATION_PYTHON }, async () => {
    const selected = await findDesignRuntime(repositoryRoot);
    const service = createManualSimulation({ resolve: async () => selected });
    const response = await service.run(chain(blind));
    assert.equal(response.parts, undefined);
    assert.equal(response.result.verdict, 'unknown');
    assert.equal(response.result.reason, 'missing_observation');
    assert.deepEqual(response.result.attempts, []);
    assert.deepEqual(response.traces, []);
    assert.equal(response.result.last_model, undefined);
  });

test('the real host registry routes synthesis mode without a new host method', async t => {
  const scratch = temporaryPath('physical-design-profile');
  await mkdir(scratch, { recursive: true });
  const root = await mkdtemp(join(scratch, 'chain-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const previous = process.env.TRYLO_APP_DATA_DIR;
  process.env.TRYLO_APP_DATA_DIR = root;
  t.after(() => {
    if (previous === undefined) delete process.env.TRYLO_APP_DATA_DIR;
    else process.env.TRYLO_APP_DATA_DIR = previous;
  });
  const host = createHost({ autoExit: false });
  t.after(() => host.tooling.dispose());
  const run = params => host.registry.dispatch('tooling.simulateBody', params);
  const params = chain();
  assert.equal((await run({ ...params, experiment: { ...retry, output: 'model' } })).code, 'SIMULATION_INPUT');
  assert.equal((await run({ ...params, mode: 'study_bodies' })).code, 'SIMULATION_INPUT');
  const pending = run(params);
  assert.deepEqual((await host.registry.dispatch('tooling.cancelBodySimulation',
    { requestId: params.requestId })).result, { cancelled: true });
  assert.equal((await pending).code, 'SIMULATION_CANCELLED');
});
