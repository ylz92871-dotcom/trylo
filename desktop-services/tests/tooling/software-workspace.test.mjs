import test from 'node:test';
import assert from 'node:assert/strict';
import { createSoftwareWorkspace } from '../../src/tooling/software-workspace-service.mjs';

const scope = { projectRoot: process.cwd(), conversationId: 'workspace-contract' };
function harness({ dialog = false, observed, input, rpc } = {}) {
  const commands = [], events = [];
  let complete;
  const service = createSoftwareWorkspace({ storageRoot: process.cwd(), platform: 'win32',
    resolveRuntime: async () => ({ executable: 'python', entry: 'controller.py' }),
    prepareDirectory: async () => 'runtime', emit: (topic, value) => events.push({ topic, value }),
    createProcess: () => ({
      async request(operation, params) {
        commands.push({ operation, params });
        if (operation === 'status') return observed ?? { applications: [{ id: '1', name: 'CAD', running: true }], windows: dialog ? [{ id: 'dialog', dialog: true }] : [] };
        if (operation === 'discover') return { applications: [] };
        if (operation === 'rpc') return rpc ? rpc(params) : new Promise(resolve => { complete = resolve; });
        if (operation === 'input' && input) return input();
        return { ok: true };
      }, async stop() { commands.push({ operation: 'stop' }); },
    }),
  });
  return { service, commands, events, complete: value => complete(value) };
}

test('user input keeps the confirmed lease while its native command is in flight', async () => {
  let started, finish;
  const ready = new Promise(resolve => { started = resolve; });
  const h = harness({ input: () => new Promise(resolve => { finish = resolve; started(); }) });
  await h.service.command({ ...scope, operation: 'status' });
  await h.service.command({ ...scope, operation: 'control', input: { heldByUser: true } });
  const typing = h.service.command({ ...scope, operation: 'input', input: { kind: 'text', windowId: '1', text: 'x' } });
  await ready;
  try {
    const observed = await h.service.command({ ...scope, operation: 'status' });
    assert.equal(observed.inFlight, 1);
    assert.equal(observed.control, 'user');
  } finally {
    finish({ ok: true });
    await typing;
    await h.service.dispose();
  }
});

test('a launcher exiting does not announce that the software has closed while its owned window is still open', async () => {
  const observed = { applications: [{ id: '1', name: 'Launcher', running: false, exitCode: 0 }], windows: [{ id: '2', dialog: false }] };
  const h = harness({ observed });
  try {
    assert.equal((await h.service.command({ ...scope, operation: 'status' })).detail, '');
    observed.windows.length = 0;
    assert.match((await h.service.command({ ...scope, operation: 'status' })).detail, /Launcher.*退出码 0/);
  } finally {
    await h.service.dispose();
  }
});

test('profile preparation does not launch a worker; disabled foreground attachment is never attempted', async () => {
  const h = harness();
  await h.service.configure(scope);
  assert.equal(h.commands.length, 0);
  await h.service.command({ ...scope, operation: 'status' });
  assert.equal(h.commands[0].operation, 'status');
  await h.service.dispose();
});

test('a user can resolve an owned modal dialog while the API call drains, without gaining main-window input', async () => {
  const h = harness({ dialog: true });
  const connection = await h.service.configure({ ...scope, packageId: 'solidworks-mcp', server: { command: 'python', args: [], env: {} } });
  const call = fetch(`${connection.gate}/api`, { method: 'POST', body: JSON.stringify({ packageId: 'solidworks-mcp', clientId: 'dialog-client', message: { id: 1, method: 'tools/call', params: { name: 'solidworks_connect' } } }) });
  while (!h.commands.some(item => item.operation === 'rpc')) await new Promise(resolve => setImmediate(resolve));
  await h.service.command({ ...scope, operation: 'control', input: { heldByUser: true } });
  await h.service.command({ ...scope, operation: 'input', input: { windowId: 'dialog', kind: 'key', key: 'Enter' } });
  assert.equal(h.commands.find(item => item.operation === 'input').params.dialogOnly, true);
  await assert.rejects(h.service.command({ ...scope, operation: 'input', input: { windowId: 'main', kind: 'key', key: 'Enter' } }), /只能处理/);
  h.complete({ id: 1, result: {} }); await call;
  await h.service.dispose();
});

test('user takeover blocks new model writes and drains the active API call before user input', async () => {
  const h = harness();
  const connection = await h.service.configure({ ...scope, packageId: 'solidworks-mcp', server: { command: 'python', args: ['server.py'], env: {} } });
  const call = fetch(`${connection.gate}/api`, { method: 'POST', body: JSON.stringify({ packageId: 'solidworks-mcp', clientId: 'test-client', message: { id: 1, method: 'tools/call', params: { name: 'solidworks_connect' } } }) });
  while (!h.commands.some(item => item.operation === 'rpc')) await new Promise(resolve => setImmediate(resolve));
  const held = await h.service.command({ ...scope, operation: 'control', input: { heldByUser: true } });
  assert.equal(held.control, 'pending');
  await assert.rejects(h.service.command({ ...scope, operation: 'input', input: { windowId: '1', kind: 'key', key: 'Enter' } }), /正在完成/);
  const rejected = await fetch(`${connection.gate}/call`, { method: 'POST', body: JSON.stringify({ operation: 'open', input: { path: 'CAD.exe' } }) });
  assert.equal(rejected.status, 409);
  assert.equal(h.commands.filter(item => item.operation === 'launch').length, 0);
  h.complete({ id: 1, result: {} });
  await call;
  assert.equal((await h.service.command({ ...scope, operation: 'status' })).control, 'user');
  await h.service.dispose();
});

test('scope tokens, origin checks, validation and closed sessions cannot execute stray commands', async () => {
  const h = harness();
  const { gate } = await h.service.configure(scope);
  const badOrigin = await fetch(`${gate}/call`, { method: 'POST', headers: { Origin: 'https://example.com' }, body: '{}' });
  assert.equal(badOrigin.status, 403);
  const badToken = await fetch(gate.replace(/[^/]+$/, 'wrong') + '/call', { method: 'POST', body: '{}' });
  assert.equal(badToken.status, 404);
  await assert.rejects(h.service.command({ ...scope, operation: 'input', input: { windowId: '1', kind: 'click', x: -1, y: 0 } }), /coordinates/);
  assert.equal(h.commands.length, 0);
  await h.service.dispose();
  await assert.rejects(h.service.command({ ...scope, operation: 'status' }), /closed/);
});

test('extended pointer, shortcut and semantic input preserve the native lease and reject malformed actions', async t => {
  const h = harness();
  t.after(() => h.service.dispose());
  const send = input => h.service.command({ ...scope, operation: 'input', input: { windowId: '1', ...input } });
  await h.service.command({ ...scope, operation: 'control', input: { heldByUser: true } });
  for (const action of [
    { kind: 'doubleClick', x: 2, y: 3, button: 'middle', modifiers: ['Ctrl', 'Shift'] },
    { kind: 'hover', x: 2, y: 3 },
    { kind: 'key', key: 'Ctrl+Shift+S' },
    { kind: 'key', key: 'F24' },
    { kind: 'semantic', controlId: 'uia:1', pattern: 'setValue', text: 'new value' },
  ]) await send(action);
  for (const action of [
    { kind: 'click', x: 2, y: 3, modifiers: 'Ctrl' },
    { kind: 'key', key: 'Ctrl+Ctrl+S' },
    { kind: 'semantic', controlId: '123', pattern: 'invoke' },
    { kind: 'semantic', controlId: 'uia:1', pattern: 'setValue' },
    { kind: 'wheel', x: 3, y: 4, delta: 65536 },
  ]) await assert.rejects(send(action), /software_/);
  assert.equal(h.commands.filter(item => item.operation === 'input').length, 5);
});

test('the workspace admits pinned CAD surfaces and refuses an unbound ProgID before native startup', async t => {
  const h = harness({ rpc: () => ({ result: {} }) });
  t.after(() => h.service.dispose());
  const server = { command: 'runtime', args: [], env: {} };
  for (const packageId of ['blender-mcp', 'freecad-mcp', 'kicad-mcp', 'jlceda-mcp']) {
    const { gate } = await h.service.configure({ ...scope, packageId, server });
    const rejected = await fetch(`${gate}/api`, { method: 'POST', body: JSON.stringify({
      packageId, clientId: 'drift', message: { method: 'tools/call', params: { name: 'unshipped_tool' } },
    }) });
    assert.equal(rejected.status, 409);
    assert.match((await rejected.json()).error, /unknown_api_tool/);
  }
  for (const name of ['CAD_PROGID', 'cad_progid']) {
    const { gate } = await h.service.configure({ ...scope, packageId: 'autocad-mcp',
      server: { ...server, env: { [name]: 'OtherCad.Application' } } });
    const unsupportedCad = await fetch(`${gate}/api`, { method: 'POST', body: JSON.stringify({
      packageId: 'autocad-mcp', clientId: name.replace('_', '-'), message: { method: 'initialize', id: 1 },
    }) });
    assert.equal(unsupportedCad.status, 409);
    assert.match((await unsupportedCad.json()).error, /unsupported_cad_progid/);
  }
  assert.deepEqual(h.commands, []);
});
