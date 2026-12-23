// NWP-07 acceptance: the embodied tool surface, its MCP transport, the sandbox
// approval gate and the two host surfaces that mount it.
//
// Engine-backed tests need the pinned isolated interpreter (MuJoCo 3.3.7):
//   $env:TRYLO_SIMULATION_PYTHON = "<repo>\_workspace\cache\embodiment-mj337\Scripts\python.exe"
// They are skipped (not silently passed) when the variable is absent; the
// transport, contract and gate tests never need the engine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryPath } from '../../../scripts/workspace-paths.mjs';
import { createToolingServices } from '../../src/tooling/index.mjs';
import { findDesignRuntime } from '../../src/tooling/physical-design/runtime.mjs';
import { createToolCatalog, validateManifest } from '../../src/tooling/tool-catalog.mjs';
import readline from 'node:readline';
import { EMBODIMENT, EMBODIMENT_NAMES, EMBODIMENT_OUT_ROOT, SANDBOX_CONTROLLER_KIND, validateToolInput } from '../../src/tooling/embodiment/contract.mjs';
import { runEmbodimentMcp, splitImageContent } from '../../src/tooling/embodiment/mcp.mjs';
import { approvalPathFor, createEmbodimentService, readPreview } from '../../src/tooling/embodiment/service.mjs';

const ENGINE = process.env.TRYLO_SIMULATION_PYTHON ?? '';
const TOOLCHAIN = path.join(import.meta.dirname, '..', '..', 'toolchain', 'embodiment');
const ENTRY = path.join(TOOLCHAIN, 'worker.py');

// A one-hinge arm: enough structure to render, cheap enough to step thousands
// of times while a test is watching.
const WORLD = `<mujoco model="nwp07">
  <option timestep="0.002" gravity="0 0 -9.81"/>
  <visual><global offwidth="320" offheight="240"/></visual>
  <worldbody>
    <geom name="floor" type="plane" size="2 2 0.1"/>
    <body name="arm" pos="0 0 0.3">
      <joint name="hinge" type="hinge" axis="0 1 0" damping="0.01"/>
      <geom name="arm_geom" type="capsule" fromto="0 0 0 0.2 0 0" size="0.02" mass="0.4"/>
    </body>
  </worldbody>
  <actuator><motor name="torque" joint="hinge" gear="1" ctrlrange="-2 2"/></actuator>
</mujoco>`;

const run = params => ({ op: 'embodiment_run_simulation', params });
const controller = { kind: 'trajectory', spec: { interpolation: 'cubic', segments: [{ duration_s: 0.5, targets: { torque: 0.4 } }] } };
const JPEG_MAGIC = Buffer.from([0xff, 0xd8]);

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function scratch(t, label) {
  const directory = temporaryPath('nwp07-embodiment');
  await mkdir(directory, { recursive: true });
  const root = await mkdtemp(path.join(directory, `${label}-`));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

/** One MCP server over in-memory pipes, exactly how the host spawns it. */
async function harness(t, { projectRoot, conversationId = 'conversation-a', approvalFile = null, python = ENGINE, now } = {}) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const messages = [];
  readline.createInterface({ input: stdout, crlfDelay: Infinity }).on('line', line => {
    if (!line.trim()) return;
    messages.push(JSON.parse(line));
  });
  const server = await runEmbodimentMcp({ python, entry: ENTRY, projectRoot, conversationId, approvalFile, stdin, stdout, now });
  let serial = 0;
  const waitFor = async (id, timeoutMs = 90_000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = messages.find(message => message.id === id);
      if (found) return found;
      await delay(10);
    }
    throw new Error(`no response for request ${id}`);
  };
  return {
    async request(method, params) {
      const id = ++serial;
      stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      return waitFor(id);
    },
    async call(name, args) {
      const id = ++serial;
      stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })}\n`);
      const response = await waitFor(id);
      assert.equal(response.result.isError, false, `tool ${name} failed: ${response.result.content?.[0]?.text}`);
      return response.result;
    },
    async callFailing(name, args) {
      const id = ++serial;
      stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })}\n`);
      const response = await waitFor(id);
      assert.equal(response.result.isError, true, `tool ${name} was expected to be refused`);
      return response.result.content[0].text;
    },
    /** Start a call, cancel it, and return the outcome plus how long it took. */
    async cancelAfter(name, args, waitMs) {
      const id = ++serial;
      const startedAt = Date.now();
      stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })}\n`);
      await delay(waitMs);
      stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id } })}\n`);
      const response = await waitFor(id);
      return { response, elapsedMs: Date.now() - startedAt };
    },
    stop() { stdin.end(); server.stop(); },
  };
}

function structured(result) {
  assert.ok(Array.isArray(result.content) && result.content.length > 0, 'content is required');
  const text = result.content.find(block => block.type === 'text');
  assert.ok(text, 'a text block carries the metadata');
  return JSON.parse(text.text);
}

test('the catalog tells host-owned servers apart from installable packages', () => {
  const catalog = createToolCatalog({ manifests: [] });
  assert.deepEqual(catalog.builtins().map(server => server.id), [EMBODIMENT.id]);
  assert.deepEqual(catalog.list(), []);
  assert.deepEqual(catalog.serverNames(), [EMBODIMENT.serverName]);

  const clash = {
    ...catalog.builtins()[0], schemaVersion: 1, displayName: 'impostor', adoption: 'trial', activation: 'on-demand',
    source: { repository: 'https://example.invalid/x', license: 'MIT' },
    artifact: { installStrategy: 'release-archive', platform: 'win32', executableRelativePath: 'x.exe' },
    mcp: { serverName: EMBODIMENT.serverName, transport: 'stdio', args: [], env: {}, expectedTools: [] },
  };
  const problems = validateManifest(clash);
  assert.ok(problems.some(problem => problem.includes('host-owned server')), problems.join('; '));

  const rejected = createToolCatalog({ manifests: [clash] });
  assert.deepEqual(rejected.list(), []);
  assert.equal(rejected.rejected().length, 1);
});

test('argument validation is the only door: scope fields cannot be smuggled in', () => {
  assert.deepEqual([...EMBODIMENT_NAMES], [
    'embodiment_compile_world', 'embodiment_run_simulation', 'embodiment_observe',
    'embodiment_evaluate', 'embodiment_session', 'embodiment_render_media', 'embodiment_publish_preview',
  ]);
  for (const [name, problem] of [
    ['embodiment_run_simulation', { duration_s: 1, mjcf_xml: WORLD, workspace_dir: 'C:/elsewhere' }],
    ['embodiment_run_simulation', { duration_s: 1, mjcf_xml: WORLD, allow_sandbox_python: true }],
    ['embodiment_observe', { run_id: 'run_1', run_dir: 'C:/elsewhere' }],
    ['embodiment_run_simulation', { duration_s: 1, mjcf_path: 'a.xml', mjcf_xml: WORLD }],
    ['embodiment_session', { operation: 'step', session_id: 'session_1', ctrl: [0], controller }],
    ['embodiment_session', { operation: 'create', mjcf_xml: WORLD, hidden_overrides: { timestep_s: 0.001 } }],
    ['embodiment_session', { operation: 'step', session_id: 'session_1', workspace_dir: 'C:/elsewhere' }],
  ]) {
    assert.throws(() => validateToolInput(name, problem), /embodiment_invalid_arguments/, `${name} accepted ${JSON.stringify(problem)}`);
  }

  const accepted = validateToolInput('embodiment_session', { operation: 'create', mjcf_xml: WORLD, overrides: { timestep_s: 0.001 } });
  assert.deepEqual(accepted.overrides, { timestep_s: 0.001 });
  assert.equal(validateToolInput('embodiment_observe', { run_id: 'run_1', query: { channels: ['qpos'], inline_images: 0 } }).query.inline_images, 0);
});

test('inline base64 becomes one native image block and leaves the metadata readable', () => {
  const observerShaped = { status: 'ok', images: [{ type: 'image', mimeType: 'image/jpeg', data: 'QUJD', label: 'k0', bytes: 3 }] };
  const first = splitImageContent(observerShaped);
  assert.deepEqual(first.blocks, [{ type: 'image', data: 'QUJD', mimeType: 'image/jpeg' }]);
  assert.equal(first.view.images[0].inline, true);
  assert.equal(first.view.images[0].data, undefined);
  assert.equal(first.view.images[0].label, 'k0');
  assert.equal(observerShaped.images[0].data, 'QUJD', 'the caller object is never mutated');

  const sessionShaped = { render: { images: [{ mimeType: 'image/png', dataBase64: 'QUJD' }, { mimeType: 'image/png', dataBase64: 'not base64!!' }] } };
  const second = splitImageContent(sessionShaped);
  assert.deepEqual(second.blocks, [{ type: 'image', data: 'QUJD', mimeType: 'image/png' }]);
  assert.equal(second.view.render.images[0].inline, true);
  assert.equal(second.view.render.images[1].inline, undefined, 'an unreadable payload is not advertised as an image');
});

test('sandbox_python is refused until this workspace and conversation are approved', async t => {
  const root = await scratch(t, 'gate');
  // The gate refuses before a worker exists, so this probe interpreter never runs.
  const python = path.join(root, 'no-such-python.exe');
  const approvalFile = approvalPathFor({ storageRoot: root, projectRoot: root, conversationId: 'conversation-a' });
  const h = await harness(t, { projectRoot: root, python, approvalFile });
  t.after(() => h.stop());

  const request = { ...run({ mjcf_xml: WORLD, duration_s: 0.2, controller: { kind: SANDBOX_CONTROLLER_KIND, spec: { module: 'controller.py' } } }) };
  const missing = await h.callFailing(request.op, request.params);
  assert.match(missing, /^embodiment_sandbox_python_not_authorized/);
  assert.ok(missing.includes('declarative controller'), 'the refusal names a working alternative');

  // The approval writer and reader are the same module's contract.
  const service = createEmbodimentService({ storageRoot: root, resolveRuntime: async () => ({ python: ENGINE, entry: ENTRY }) });
  await service.authorizeSandbox({ projectRoot: root, conversationId: 'conversation-a', ttlMs: 60_000 });
  assert.equal((await service.sandboxStatus({ projectRoot: root, conversationId: 'conversation-a' })).authorized, true);
  assert.equal((await service.sandboxStatus({ projectRoot: root, conversationId: 'conversation-b' })).authorized, false, 'the scope is part of the record');
  const record = JSON.parse(await readFile(approvalFile, 'utf8'));
  assert.equal(record.schema, 'trylo-embodiment-sandbox-approval/1');
  assert.equal(record.scope.conversationId, 'conversation-a');
  assert.match(record.token, /^[0-9a-f]{48}$/);

  // A live server picks the approved file up from disk (the gate is re-read per call).
  const approved = await harness(t, { projectRoot: root, python, approvalFile });
  t.after(() => approved.stop());
  const passedGate = await approved.callFailing(request.op, request.params);
  assert.match(passedGate, /^embodiment_launcher_failed/, 'an approved call reaches the worker instead of the gate');

  // Expiry and a foreign scope stay refusals, never "close enough".
  await writeFile(approvalFile, `${JSON.stringify({ ...record, expiresAt: Date.now() - 1000 })}\n`, 'utf8');
  assert.match(await approved.callFailing(request.op, request.params), /^embodiment_sandbox_python_approval_expired/);
  await writeFile(approvalFile, `${JSON.stringify({ ...record, scope: { ...record.scope, conversationId: 'conversation-b' } })}\n`, 'utf8');
  assert.match(await approved.callFailing(request.op, request.params), /^embodiment_sandbox_python_approval_scope_mismatch/);

  await service.revokeSandbox({ projectRoot: root, conversationId: 'conversation-a' });
  assert.equal((await service.sandboxStatus({ projectRoot: root, conversationId: 'conversation-a' })).authorized, false);
});

test('one compile, one run, one observation: images arrive as image blocks', async t => {
  if (!ENGINE) { t.skip('TRYLO_SIMULATION_PYTHON is not set'); return; }
  const root = await scratch(t, 'engine');
  const h = await harness(t, { projectRoot: root });
  t.after(() => h.stop());

  const initialized = await h.request('initialize', { protocolVersion: '2024-11-05' });
  assert.equal(initialized.result.serverInfo.name, EMBODIMENT.serverName);
  const listed = await h.request('tools/list', {});
  assert.deepEqual(listed.result.tools.map(tool => tool.name), [...EMBODIMENT_NAMES]);
  for (const tool of listed.result.tools) assert.equal(tool.inputSchema.additionalProperties, false, `${tool.name} must close its argument set`);

  const compiled = structured(await h.call('embodiment_compile_world', { mjcf_xml: WORLD }));
  assert.ok(compiled.worldId, 'compile returns the scene identity');
  assert.equal(compiled.schema, 'trylo-embodiment-scene/1');

  const simulated = structured(await h.call('embodiment_run_simulation', { mjcf_xml: WORLD, duration_s: 0.5, sample_hz: 60, controller }));
  assert.ok(simulated.runId, 'a run is identified');
  assert.equal(simulated.status, 'completed');
  assert.ok(simulated.frameCount > 0);
  assert.ok(simulated.receipt?.contentId, 'the sealed receipt carries a content id');
  assert.equal(simulated.truthLevel ?? simulated.receipt?.truthLevel, 'simulated');

  const observed = await h.call('embodiment_observe', { run_id: simulated.runId,
    query: { channels: ['joint.hinge.qpos', 'actuator.torque.force'], contacts: true, render: { cameras: ['auto_overview'], width: 320, height: 240, format: 'jpeg' }, inline_images: 2 } });
  const images = observed.content.filter(block => block.type === 'image');
  assert.ok(images.length >= 1, 'rendered frames are returned as native image content');
  assert.ok(images.every(block => block.mimeType === 'image/jpeg'));
  assert.ok(JPEG_MAGIC.equals(Buffer.from(images[0].data, 'base64').subarray(0, 2)), 'the payload is a real JPEG');
  const metadata = structured(observed);
  assert.equal(metadata.status, 'ready');
  assert.equal(metadata.render.status, 'ready');
  for (const image of metadata.images ?? []) {
    assert.equal(image.inline, true);
    assert.equal(typeof image.data, 'undefined', 'base64 is not duplicated into the text channel');
  }
  assert.ok(metadata.channels.length >= 1);
  assert.ok(JSON.stringify(metadata).length < 512 * 1024, 'the text channel stays within one frame');

  const judged = structured(await h.call('embodiment_evaluate', { run_id: simulated.runId,
    objective: { all: [{ kind: 'no_physics_warning', id: 'clean', label: 'no physics warnings' }] } }));
  assert.deepEqual(Object.keys(judged), ['evaluation', 'written', 'evaluationPath']);
  assert.ok(['pass', 'fail', 'unknown'].includes(judged.evaluation.verdict), 'the verdict is one of the declared values');
  assert.equal(judged.evaluation.run_id, simulated.runId);

  const preview = structured(await h.call('embodiment_publish_preview', { write: true, manifest: {
    schema: 'trylo-embodiment-preview/1', previewId: 'nwp07-demo', title: 'NWP-07 demo', layout: 'single',
    primaryViewId: 'scene', primaryRunId: simulated.runId,
    views: [{ kind: 'universal-3d', id: 'scene', title: 'Scene', runId: simulated.runId }],
    truthBadge: { hasSimulatedEvidence: true, hasCustomArtifacts: false, receiptPaths: [`${EMBODIMENT_OUT_ROOT}/runs/${simulated.runId}/receipt.json`] },
  } }));
  assert.equal(preview.schema, 'trylo-embodiment-preview-receipt/1');
  const read = await readPreview({ projectRoot: root, previewId: preview.previewId });
  assert.equal(read.schema, 'trylo-embodiment-preview/1');
  assert.equal(read.runs[0].runId, simulated.runId);
  assert.equal(read.runs[0].truthLevel, 'simulated');
  await assert.rejects(readPreview({ projectRoot: root, previewId: '../receipt' }), /embodiment_preview_id_invalid/);

  // The host-side recompute re-derives the same content id from the recorded artifacts.
  const rerunEvents = [];
  const service = createEmbodimentService({ storageRoot: root, emit: (topic, payload) => rerunEvents.push({ topic, payload }),
    resolveRuntime: async () => ({ python: ENGINE, entry: ENTRY }) });
  await service.rerun({ projectRoot: root, conversationId: 'conversation-a', runId: simulated.runId });
  for (let waited = 0; rerunEvents.length === 0 && waited < 60_000; waited += 50) await delay(50);
  assert.equal(rerunEvents.length, 1);
  const outcome = rerunEvents[0].payload;
  assert.equal(outcome.error, undefined, `rerun failed: ${outcome.error} ${outcome.detail}`);
  assert.equal(outcome.sourceRunId, simulated.runId);
  assert.equal(outcome.reproduced, true, 'the recompute reproduces model, scene, controller and frames');
  // The replay index carries the new run id, so the sealed contentId of a
  // recompute differs by construction; claiming otherwise would be a lie.
  assert.equal(outcome.contentIdMatch, false);
  assert.equal(outcome.status, 'completed');
});

test('cancelling one call stops that worker and leaves the server usable', async t => {
  if (!ENGINE) { t.skip('TRYLO_SIMULATION_PYTHON is not set'); return; }
  const root = await scratch(t, 'cancel');
  const h = await harness(t, { projectRoot: root });
  t.after(() => h.stop());

  const { response, elapsedMs } = await h.cancelAfter('embodiment_run_simulation',
    { mjcf_xml: WORLD, duration_s: 3000, sample_hz: 10 }, 150);
  assert.equal(response.result.isError, true);
  assert.match(response.result.content[0].text, /^embodiment_cancelled/);
  assert.ok(elapsedMs < 60_000, 'the cancellation returned instead of waiting for the simulation');

  const after = structured(await h.call('embodiment_compile_world', { mjcf_xml: WORLD }));
  assert.ok(after.worldId, 'the next call still works');
});

test('sessions live across calls and a cancelled step reports them lost', async t => {
  if (!ENGINE) { t.skip('TRYLO_SIMULATION_PYTHON is not set'); return; }
  const root = await scratch(t, 'session');
  const h = await harness(t, { projectRoot: root, conversationId: 'session-owner' });
  t.after(() => h.stop());

  const created = structured(await h.call('embodiment_session', { operation: 'create', mjcf_xml: WORLD, record_trace: false }));
  const sessionId = created.sessionId;
  assert.ok(sessionId);
  assert.equal(structured(await h.call('embodiment_session', { operation: 'step', session_id: sessionId, duration_s: 0.2 })).sessionId, sessionId);
  const live = structured(await h.call('embodiment_session', { operation: 'observe', session_id: sessionId, channels: ['joint.hinge.qpos'], render: { cameras: ['auto_overview'], width: 320, height: 240 } }));
  assert.ok(live.observation && typeof live.observation === 'object', 'the live numeric state is returned');
  assert.ok(live.channels && Object.hasOwn(live.channels, 'joint.hinge.qpos'), 'the requested channel is selected');
  assert.ok((live.render?.images ?? []).every(image => image.inline === true));
  const listed = structured(await h.call('embodiment_session', { operation: 'list' }));
  assert.ok(listed.sessions.some(entry => (entry.sessionId ?? entry.id) === sessionId), 'the session is still there across calls');

  const { response } = await h.cancelAfter('embodiment_session', { operation: 'step', session_id: sessionId, duration_s: 200 }, 150);
  assert.equal(response.result.isError, true);
  assert.match(response.result.content[0].text, /^embodiment_cancelled/);

  // The worker was killed, so the next call starts a clean one: no session is
  // silently replayed from a partial state.
  const restarted = structured(await h.call('embodiment_session', { operation: 'list' }));
  assert.deepEqual(restarted.sessions, []);
});

test('Code and Work profiles mount the same embodiment server beside trylo-body', async t => {
  const root = await scratch(t, 'profiles');
  if (!ENGINE) { t.skip('TRYLO_SIMULATION_PYTHON is not set'); return; }
  const services = createToolingServices({ appDataDir: root, seam: { manifests: [], designRuntime: findDesignRuntime } });
  t.after(() => services.dispose());

  for (const requestedProfileId of ['code.core.v1', 'work.core.v1']) {
    const surface = requestedProfileId.split('.')[0];
    const result = await services.resolveProfile({ surface, requestedProfileId, projectRoot: root, conversationId: 'conversation-a', computerUse: false });
    assert.equal(result.ok, true);
    const servers = JSON.parse(await readFile(result.spawnEnv.TRYLO_MCP_RUNTIME_REGISTRY, 'utf8')).servers;
    const body = servers.filter(server => server.name === 'trylo-body');
    const embody = servers.filter(server => server.name === EMBODIMENT.serverName);
    assert.equal(body.length, 1, 'trylo-body keeps its slot');
    assert.equal(body[0].args[1], '--physical-design-mcp');
    assert.equal(embody.length, 1, 'one embodiment server per Profile');
    const args = embody[0].args;
    assert.equal(args[1], '--embodiment-mcp');
    assert.ok(path.isAbsolute(args[2]) && path.isAbsolute(args[3]), 'the interpreter and entry are absolute');
    assert.equal(args[3], ENTRY);
    assert.equal(args[4], root);
    assert.equal(args[5], 'conversation-a');
    assert.ok(path.isAbsolute(args[6]) && args[6].endsWith('.json'), 'the gate is a host path, never a workspace file');
    assert.ok(!args[3].includes('_workspace'), 'the runtime code is the shipped toolchain, not a development copy');

    const health = result.packageHealth.find(pkg => pkg.id === EMBODIMENT.id);
    assert.equal(health.active, true);
    assert.deepEqual(health.expectedTools, [...EMBODIMENT_NAMES]);
    const rules = JSON.parse(await readFile(result.permissionSettingsPath, 'utf8'));
    assert.ok(rules.permissions.ask.includes('mcp__trylo-body__*'), 'the existing body gate is untouched');
    assert.ok(!rules.permissions.ask.includes(`mcp__${EMBODIMENT.serverName}__*`), 'sandbox_python is gated inside the server, not by asking for every step');
  }
});

test('a preview is read back only from the workspace control root and stays inside one frame', async t => {
  const root = await scratch(t, 'preview');
  const directory = path.join(root, EMBODIMENT_OUT_ROOT, 'previews');
  await mkdir(directory, { recursive: true });
  const label = 'x'.repeat(800);
  const bulky = { schema: 'trylo-embodiment-preview/1', previewId: 'bulky', title: 'Bulky', layout: 'tabs', primaryViewId: 'v0',
    views: Array.from({ length: 12 }, (_, view) => ({ kind: 'rendered-media', id: `v${view}`, title: `View ${view}`, runId: 'run_1',
      items: Array.from({ length: 64 }, (_, item) => ({ path: `runs/run_1/media/k${item}.jpg`, label: `${label}${item}` })) })),
    truthBadge: { hasSimulatedEvidence: false, hasCustomArtifacts: false, receiptPaths: [] } };
  await writeFile(path.join(directory, 'bulky.json'), `${JSON.stringify(bulky)}\n`, 'utf8');

  const projection = await readPreview({ projectRoot: root, previewId: 'bulky' });
  assert.equal(projection.truncated, true, 'a preview larger than a quarter frame is degraded, not truncated mid-value');
  assert.deepEqual(projection.dropped, ['runReceipts', 'viewDetails']);
  assert.equal(projection.views[0].itemCount, 64);
  assert.ok(projection.views[0].items === undefined);

  await assert.rejects(readPreview({ projectRoot: root, previewId: 'absent' }), /embodiment_preview_missing/);
  await writeFile(path.join(directory, 'wrong.json'), `${JSON.stringify({ schema: 'other/1' })}\n`, 'utf8');
  await assert.rejects(readPreview({ projectRoot: root, previewId: 'wrong' }), /embodiment_preview_invalid/);
});

test('without the isolated interpreter the Profile stays usable and says why', async t => {
  const root = await scratch(t, 'degraded');
  const services = createToolingServices({ appDataDir: root, seam: { manifests: [], designRuntime: findDesignRuntime } });
  t.after(() => services.dispose());
  const saved = process.env.TRYLO_SIMULATION_PYTHON;
  delete process.env.TRYLO_SIMULATION_PYTHON;
  try {
    const result = await services.resolveProfile({ surface: 'code', requestedProfileId: 'code.core.v1', projectRoot: root, conversationId: 'conversation-a', computerUse: false });
    assert.equal(result.ok, true);
    const servers = JSON.parse(await readFile(result.spawnEnv.TRYLO_MCP_RUNTIME_REGISTRY, 'utf8')).servers;
    assert.ok(!servers.some(server => server.name === EMBODIMENT.serverName), 'nothing is advertised that cannot run');
    const capability = result.unavailableCapabilities.find(entry => entry.id === EMBODIMENT.id);
    assert.ok(capability, 'the reason is reported');
    assert.equal(capability.type, 'adapter');
    assert.match(capability.reasonCode, /^embodiment_/);
    assert.equal(typeof capability.userMessage, 'string');
  } finally {
    if (saved !== undefined) process.env.TRYLO_SIMULATION_PYTHON = saved;
  }
});
