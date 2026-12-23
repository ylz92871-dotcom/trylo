import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { DESIGN_TOOLS, validateInput } from '../../src/tooling/physical-design/contract.mjs';
import { runDesignMcp } from '../../src/tooling/physical-design/mcp.mjs';
import { compute, findDesignRuntime } from '../../src/tooling/physical-design/runtime.mjs';

const task = { start_mm: [-80, 0], target_mm: [80, 0] };
const world = { offset_mm: [4, -3, 2], friction_scale: .22 };

test('physical simulation accepts tasks and inventory only, never arbitrary files or commands', () => {
  const single = DESIGN_TOOLS.find(t => t.name === 'simulate_body').inputSchema;
  const series = DESIGN_TOOLS.find(t => t.name === 'study_bodies').inputSchema;
  validateInput(single, { task, world });
  validateInput(single, { task, verify: true });
  validateInput(single, { task, optimize: true });
  validateInput(single, { task, optimize: false, verify: false });
  for (const optimize of [null, 1, 'true', {}]) {
    assert.throws(() => validateInput(single, { task, optimize }), /invalid_design_input/);
  }
  assert.throws(() => validateInput(single, { task, verify: 1 }), /invalid_design_input/);
  assert.throws(() => validateInput(series, { episodes: [{ task, verify: true }] }), /invalid_design_input/);
  assert.throws(() => validateInput(series, { episodes: [{ task, optimize: true }] }), /invalid_design_input/);
  validateInput(series, { episodes: [{ task, world }, { task, withdraw: [1] }] });
  for (const bad of [{ xml: 'x' }, { plan: [] }, { python: 'python' }, { stock: { axes: ['arm'] } },
    { world: { offset_mm: [9, 0, 0] } }, { task: { ...task, mass_g: 0 } }]) {
    assert.throws(() => validateInput(single, { task, ...bad }), /invalid_design_input/);
  }
  assert.throws(() => validateInput(series, { episodes: [{ task, memory: [] }] }), /invalid_design_input/);
});

test('isolated worker verifies a free cube, cancellation and ordinary analysis still work',
  { skip: !process.env.TRYLO_SIMULATION_PYTHON }, async () => {
    const runtime = await findDesignRuntime(fileURLToPath(new URL('../../../', import.meta.url)));
    assert.equal(runtime.simulationPython, process.env.TRYLO_SIMULATION_PYTHON);
    const single = { name: 'simulate_body', input: { task, world } };
    const result = await compute(runtime, single);
    assert.deepEqual(result.attempts.map(a => a.verdict), ['fail', 'pass']);
    assert.equal(result.robustness, undefined);
    assert.equal(result.resilience, undefined);
    assert.equal(result.solid, undefined);
    const controller = new AbortController();
    const promise = compute(runtime, single, controller.signal);
    controller.abort();
    await assert.rejects(promise, { name: 'AbortError' });
    const ordinary = await compute(runtime, { name: 'screen_arm', input: {
      upper_mm: 100, forearm_mm: 100, payload_g: 50, targets_mm: [[100, 0]],
    } });
    assert.equal(ordinary.reached, 1);
  });

function openMcp(runtime, t) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const server = runDesignMcp({ ...runtime, stdin, stdout });
  t.after(() => server.stop());
  async function call(id, input, name = 'simulate_body') {
    const reply = once(stdout, 'data');
    stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call',
      params: { name, arguments: input } }) + '\n');
    const response = JSON.parse((await reply)[0].toString());
    assert.equal(response.id, id);
    return response.result;
  }
  function cancel(requestId) {
    stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId } }) + '\n');
  }
  return { call, cancel };
}

test('MCP verification keeps the nominal pass, reports a lower-friction failure and withholds traces',
  { skip: !process.env.TRYLO_SIMULATION_PYTHON }, async t => {
    const { call } = openMcp(await findDesignRuntime(), t);
    assert.equal((await call(1, { task, capture: true, verify: true })).isError, true);
    const response = await call(2, { task, world, verify: true, output: 'model' });
    assert.equal(response.isError, false, response.content[0].text.slice(0, 150));
    const result = response.structuredContent;
    assert.deepEqual(result, JSON.parse(response.content[0].text));
    assert.equal(result.traces, undefined);
    assert.equal(result.verdict, 'pass');
    assert.equal(result.last_model.attempt_id, result.attempts.at(-1).id);
    assert.deepEqual(result.robustness.body, result.attempts.at(-1).body);
    assert.deepEqual(result.robustness.trials.map(row => row.verdict), ['pass', 'fail', 'pass']);
    assert.equal(result.robustness.verdict, 'fail');
    assert.equal(result.resilience, undefined);
    assert.ok(['clear', 'unavailable'].includes(result.solid.status));
    if (result.solid.status === 'clear') assert.equal(result.solid.samples, result.attempts.at(-1).metrics.samples);
  });

test('MCP synthesis derives the joint chain from stock, accepts no programs, paths or custom model',
  { skip: !process.env.TRYLO_SIMULATION_PYTHON }, async t => {
    const { call } = openMcp(await findDesignRuntime(), t);
    for (const extra of [{ xml: '<mujoco/>' }, { plan: [] }, { resources: { path: 'file' } },
      { resources: { hinges: -1 } }, { world: { reverse_x: true } }]) {
      const reply = await call(20, { task, ...extra }, 'synthesize_body');
      assert.equal(reply.isError, true);
      assert.match(reply.content[0].text, /invalid_design_input/);
    }
    const response = await call(21, { task, resources: { max_link_mm: 62, stroke_mm: 0 }, output: 'model' }, 'synthesize_body');
    assert.equal(response.isError, false);
    const result = response.structuredContent;
    assert.equal(result.verdict, 'pass');
    assert.equal(result.selected_id, result.last_model.attempt_id);
    assert.equal(result.attempts.at(-1).assembly.links_mm.length, 3);
    assert.equal(result.traces, undefined);
  });

test('MCP optimization supports cancellation, then exports just the reproduced replacement',
  { skip: !process.env.TRYLO_SIMULATION_PYTHON }, async t => {
    const { call, cancel } = openMcp(await findDesignRuntime(), t);
    const input = { task, world, optimize: true, verify: false, output: 'model',
      stock: { axes: ['xz'], spans_mm: [220], openings_mm: [42], grip_forces_n: [6, 14], pad_frictions: [1.1] } };
    const bad = await call(10, { ...input, optimize: 'yes' });
    assert.equal(bad.isError, true);
    assert.match(bad.content[0].text, /invalid_design_input/);
    const pending = call(11, input);
    cancel(11);
    const cancelled = await pending;
    assert.equal(cancelled.isError, true);
    assert.equal(cancelled.content[0].text, 'design_cancelled');

    const reply = await call(12, input);
    assert.equal(reply.isError, false, reply.content[0].text.slice(0, 150));
    const result = reply.structuredContent;
    assert.deepEqual(result, JSON.parse(reply.content[0].text));
    assert.equal(result.traces, undefined);
    assert.equal(result.resilience.status, 'recovered');
    assert.equal(result.resilience.baseline.body.grip_force_n, 6);
    assert.equal(result.attempts.length, 1);
    const attempt = result.attempts[0];
    assert.equal(attempt.choice, 'robust_recovery');
    assert.equal(attempt.body.grip_force_n, 14);
    assert.notEqual(attempt.id, result.resilience.baseline_id);
    assert.equal(result.last_model.attempt_id, attempt.id);
    assert.equal(result.last_model.assembly.grip_force_n, 14);
    assert.deepEqual(result.robustness.body, attempt.body);
    assert.equal(result.robustness.verdict, 'pass');
    assert.ok(['clear', 'unavailable'].includes(result.solid.status));
  });
