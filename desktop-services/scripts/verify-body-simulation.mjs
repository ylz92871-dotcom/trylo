// Development smoke across the actual profile writer, built CLI and stdio host.
// Execution requires TRYLO_SIMULATION_PYTHON and never opens a user's profile.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { temporaryPath } from '../../scripts/workspace-paths.mjs';
import { createToolProfileService } from '../src/tooling/tool-profile-service.mjs';
import { DESIGN } from '../src/tooling/physical-design/contract.mjs';
import { findDesignRuntime } from '../src/tooling/physical-design/runtime.mjs';
import { createMcpRegistry } from '../../new trylo cli/dist/internal/adapters/mcp-registry/store.js';
import { openMcpRuntime } from '../../new trylo cli/dist/internal/adapters/mcp-runtime/index.js';

const task = { start_mm: [-80, 0], target_mm: [80, 0] };
const world = { offset_mm: [4, -3, 2], friction_scale: .22 };
const other = { task: { start_mm: [-80, 10], target_mm: [120, -34] },
  world: { offset_mm: [-2, 5, 0], friction_scale: .22, reverse_x: true, reverse_y: true } };

async function verifyRevision(call, single) {
  await call('simulate_body', { task, world, optimize: 'true' }, true);
  const revised = await call('simulate_body', { task, world, output: 'model', optimize: true });
  const { baseline, baseline_id, candidates, selected, status } = revised.resilience;
  const original = single.attempts.at(-1);
  const last = revised.attempts.at(-1);
  assert.equal(status, 'recovered');
  assert.equal(baseline_id, original.id);
  assert.deepEqual(baseline.body, original.body);
  assert.equal(baseline.passed, 2);
  assert.equal(baseline.trials.find(t => t.kind === 'friction_scale').verdict, 'fail');
  assert.equal(candidates.at(-1).nominal.verdict, 'pass');
  assert.deepEqual(candidates.at(-1).robustness, revised.robustness);
  assert.deepEqual(selected, { ...original.body, grip_force_n: 14 });
  assert.deepEqual(last.body, selected);
  assert.equal(last.choice, 'robust_recovery');
  assert.equal(revised.robustness.passed, 3);
  assert.equal(revised.verdict, 'pass');
  assert.equal(revised.last_model.attempt_id, last.id);
  assert.notEqual(revised.last_model.xml, single.last_model.xml);
  const limited = await call('simulate_body', { task, world, stock: { grip_forces_n: [1, 6] }, optimize: true });
  assert.equal(limited.resilience.status, 'unresolved');
  assert.equal(limited.resilience.selected, null);
  assert.deepEqual(limited.robustness, baseline);
  assert.deepEqual(limited.attempts.at(-1).body, original.body);
  const missing = await call('simulate_body', { task, world: { ...world, blind: true }, optimize: true });
  assert.equal(missing.verdict, 'unknown');
  assert.equal(missing.resilience, undefined);
  return { revised, limited, missing };
}

async function exercise(service, surface, projectRoot) {
  const profile = await service.resolve({ surface, projectRoot, conversationId: surface, computerUse: false });
  assert.equal(profile.ok, true);
  const file = profile.spawnEnv.TRYLO_MCP_RUNTIME_REGISTRY;
  const registry = createMcpRegistry({ userFile: file, projectFile: file, required: true });
  const runtime = await openMcpRuntime({ registry, cwd: projectRoot });
  try {
    const prefix = 'mcp__' + DESIGN.serverName + '__';
    const tools = runtime.tools.snapshot().filter(t => t.name.startsWith(prefix));
    const names = tools.map(t => t.name.slice(prefix.length)).sort();
    assert.ok(names.includes('simulate_body'), 'Check TRYLO_SIMULATION_PYTHON and the simulation requirements');
    assert.deepEqual(names, [...DESIGN.expectedTools].sort());
    assert.ok(tools.every(t => t.sideEffect === 'external' && t.needsApproval));
    let calls = 0;
    async function call(name, args, negative = false) {
      const res = await runtime.tools.execute({ name: prefix + name, toolCallId: surface + ++calls, arguments: args },
        new AbortController().signal);
      if (negative) return assert.equal(res.code, 'mcp_tool_error', JSON.stringify(res).slice(0, 300));
      assert.equal(res.outcome, 'result', name + ' ' + JSON.stringify(res).slice(0, 300));
      assert.ok(!res.truncated, name + ' truncated');
      return typeof res.value === 'string' ? JSON.parse(res.value) : res.value;
    }
    await call('simulate_body', { task, xml: '<mujoco/>' }, true);
    const single = await call('simulate_body', { task, world, output: 'model' });
    assert.deepEqual(single.attempts.map(a => a.verdict), ['fail', 'pass']);
    assert.match(single.last_model.xml, /<freejoint name="block"/);
    assert.equal(single.last_model.attempt_id, single.attempts.at(-1).id);
    assert.ok(single.attempts.at(-1).electrical.copper_loss_j > 0);
    assert.equal(single.last_model.replay.keyframe, 'start');
    const series = await call('study_bodies', { episodes: [{ task, world }, other, { ...other, withdraw: [1, 2] }] });
    assert.deepEqual(series.episodes.map(e => e.attempts.length), [2, 1, 2]);
    assert.deepEqual(series.episodes.map(e => e.verdict), ['pass', 'pass', 'pass']);
    assert.equal(series.episodes[1].attempts[0].body.axes, 'xyz');
    assert.equal(series.learning.revoked_ids.length, 3);
    const blind = await call('simulate_body', { task, world: { blind: true } });
    assert.equal(blind.verdict, 'unknown');
    const ordinary = await call('screen_arm', { upper_mm: 100, forearm_mm: 100, payload_g: 50, targets_mm: [[100, 0]] });
    assert.equal(ordinary.reached, 1);
    const revision = process.argv.includes('--optimize') ? await verifyRevision(call, single) : undefined;
    const synthesis = process.argv.includes('--synthesize') ? await verifySynthesis(call) : undefined;
    return { profile: profile.profileId, mode: profile.spawnEnv.TRYLO_MCP_RUNTIME_MODE, names, calls, single, series, blind, revision, synthesis };
  } finally { await runtime.close(); }
}

async function verifySynthesis(call) {
  await call('synthesize_body', { task, resources: { xml: 'external' } }, true);
  const generated = await call('synthesize_body', { task, resources: { max_link_mm: 62, stroke_mm: 0 },
    world: { friction_scale: .22 }, output: 'model' });
  assert.equal(generated.verdict, 'pass');
  assert.equal(generated.attempts.at(-1).assembly.links_mm.length, 3);
  assert.equal(generated.last_model.attempt_id, generated.selected_id);
  assert.deepEqual(generated.attempts.map(a => a.reason), ['no_grasp', 'verified']);
  const unreachable = await call('synthesize_body', { task, resources: { bar_mm: 0, stroke_mm: 0 } });
  assert.equal(unreachable.selected_id, null);
  assert.equal(unreachable.reason, 'unreachable');
  const blind = await call('synthesize_body', { task, world: { blind: true } });
  assert.equal(blind.verdict, 'unknown');
  const recut = await call('synthesize_body', {
    task: { start_mm: [-80, 0], target_mm: [10, -60] },
    resources: { hinges: 2, bar_mm: 170, stroke_mm: 0, grip_forces_n: [1] },
    world: { friction_scale: .334 },
  });
  assert.equal(recut.verdict, 'pass');
  assert.deepEqual(recut.attempts[0].assembly.links_mm, [85, 85]);
  assert.equal(recut.attempts[0].reason, 'slip');
  const chosen = recut.attempts.at(-1);
  assert.equal(chosen.id, recut.selected_id);
  const [first, second] = chosen.assembly.links_mm;
  assert.notEqual(first, second);
  assert.ok(Math.abs(first + second - 170) < 1e-8);
  assert.equal(chosen.assembly.grip_force_n, 1);
  return { generated, unreachable, blind, recut };
}

async function buildHost(root) {
  const { build } = await import('esbuild');
  const outfile = join(root, 'host.bundle.mjs');
  await build({
    entryPoints: [fileURLToPath(new URL('../src/host.mjs', import.meta.url))],
    bundle: true, platform: 'node', format: 'esm', target: 'node22', outfile,
    banner: { js: "import { createRequire as createNodeRequire } from 'node:module'; const require = createNodeRequire(import.meta.url);" },
  });
  return outfile;
}

const scratch = temporaryPath('body-simulation-profile');
await mkdir(scratch, { recursive: true });
const root = await mkdtemp(join(scratch, 'verify-'));
try {
  const hostEntrypoint = process.argv.includes('--bundle') ? await buildHost(root) : undefined;
  const service = createToolProfileService({ storageRoot: root, hostEntrypoint,
    catalog: { get: () => undefined, list: () => [] }, designRuntime: findDesignRuntime });
  const code = await exercise(service, 'code', root);
  const work = await exercise(service, 'work', root);
  for (const key of ['single', 'series', 'blind', 'revision', 'synthesis']) assert.deepEqual(code[key], work[key]);
  console.log(JSON.stringify({ scope: 'Isolated stdio, no provider, native application or device',
    host: hostEntrypoint ? 'bundle' : 'source', code, work }, null, 2));
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
}
