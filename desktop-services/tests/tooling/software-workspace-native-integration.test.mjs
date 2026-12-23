import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as pollDelay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createSoftwareWorkspace } from '../../src/tooling/software-workspace-service.mjs';

const enabled = process.platform === 'win32' && process.env.TRYLO_TEST_SW_NATIVE === '1';
const relativeFile = name => fileURLToPath(new URL(name, import.meta.url));
const packagedPython = relativeFile('../../../desktop/src-tauri/resources/desktop-services/builtin-tools/computer/python/python.exe');
const fixturePython = path.join(path.dirname(packagedPython), 'pythonw.exe');
const controller = relativeFile('../../toolchain/software-workspace/controller.py');
const fixture = relativeFile('../fixtures/software-workspace-paint-and-controls.py');
const startupTimeout = 20_000;

async function optionalFile(filename) {
  try { return await readFile(filename, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
}

async function observe(probe, description, timeout = 5000) {
  const expires = performance.now() + timeout;
  do {
    const value = await probe();
    if (value) return value;
    await pollDelay(35);
  } while (performance.now() < expires);
  assert.fail(description);
}

async function within(promise, description, timeout = 5000) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(description)), timeout);
    })]);
  } finally { clearTimeout(timer); }
}

test('hidden Win32 workspace delivers scoped input, acts on UIA controls and recovers from a stalled paint', { skip: !enabled }, async t => {
  const scratch = process.env.TRYLO_TEST_SCRATCH;
  assert.ok(scratch && path.isAbsolute(scratch), 'TRYLO_TEST_SCRATCH must point to the task scratch directory');
  await access(packagedPython);
  await access(fixturePython);
  const storage = await mkdtemp(path.join(scratch, 'native-paint-uia-'));
  const service = createSoftwareWorkspace({ storageRoot: storage,
    resolveRuntime: async () => ({ executable: packagedPython, entry: controller }) });
  const scope = { projectRoot: storage, conversationId: 'native-paint-uia' };
  const command = (operation, input) => service.command({ ...scope, operation, input });

  try {
    // The packaged GUI interpreter keeps the synthetic window distinct from
    // other, potentially active users of the packaged console interpreter.
    await within(command('open', { path: fixturePython, args: ['-B', fixture, storage] }),
      'Native workspace did not launch the fixture', startupTimeout);
    let lastState;
    const [controlsWindow, paintWindow, awareWindow] = await observe(async () => {
      const fixtureError = await optionalFile(path.join(storage, 'fixture-error.txt'));
      if (fixtureError) assert.fail(fixtureError);
      lastState = await within(command('status'), 'Native workspace did not answer status', startupTimeout);
      const { windows } = lastState;
      const controls = windows.find(window => window.title === 'Trylo controls fixture');
      const paint = windows.find(window => window.title === 'Trylo paint fixture');
      const aware = windows.find(window => window.title === 'Trylo per-monitor DPI fixture');
      return controls && paint && aware && [controls, paint, aware];
    }, 'The owned fixture windows were not observed', startupTimeout).catch(error => {
      if (!lastState || error.code !== 'ERR_ASSERTION' || !error.message.includes('were not observed')) throw error;
      throw new Error(`${error.message}: ${JSON.stringify({ applications: lastState.applications, windows: lastState.windows })}`, { cause: error });
    });

    const captureControls = timeout => within(command('snapshot', { windowId: controlsWindow.id, includeControls: true }),
      'Native workspace did not produce the accessible frame', timeout);
    // The first observation initializes the portable UI Automation runtime.
    const first = await captureControls(startupTimeout);
    assert.equal(first.windowId, controlsWindow.id);
    assert.equal(first.captureDegraded, false);
    assert.ok(first.width > 0 && first.height > 0 && Buffer.from(first.data, 'base64').length > 100);
    assert.equal(first.controlsUnavailable, undefined);

    await command('control', { heldByUser: true });
    const { gate } = await service.configure(scope);
    const agentFrame = await within(fetch(`${gate}/call`, { method: 'POST', body: JSON.stringify({
      operation: 'snapshot', input: { windowId: controlsWindow.id, includeControls: true },
    }) }), 'The model could not observe the user-controlled workspace');
    assert.equal(agentFrame.status, 200);
    assert.ok((await agentFrame.json()).controls.some(control => control.pattern === 'invoke'));
    async function semantic(frame, pattern, name, text) {
      const item = frame.controls?.find(control => control.pattern === pattern && (name === undefined || control.name === name));
      assert.ok(item, `The native fixture must expose ${pattern}`);
      const result = await within(command('input', { windowId: controlsWindow.id, kind: 'semantic', pattern,
        controlId: item.id, ...(text === undefined ? {} : { text }) }), `Native UIA ${pattern} did not return`);
      assert.equal(result.delivery, 'uia-pattern');
    }
    const text = 'native text 文字';
    await semantic(first, 'invoke', 'Count invocation');
    await semantic(await captureControls(), 'setValue', undefined, text);
    await semantic(await captureControls(), 'toggle', 'Toggle option');
    const actual = await observe(async () => {
      const receipt = await optionalFile(path.join(storage, 'control-state.json'));
      if (!receipt) return undefined;
      let result;
      try { result = JSON.parse(receipt); }
      catch (error) { if (error instanceof SyntaxError) return undefined; throw error; }
      return result.invocations && result.text === text && result.checked && result;
    }, 'The owned button, edit and checkbox did not change after UIA actions');
    assert.deepEqual(actual, { invocations: 1, text, checked: true });

    for (const [label, window] of [['legacy', controlsWindow], ['aware', awareWindow]]) {
      const target = JSON.parse(await readFile(path.join(storage, `${label}-pointer-target.json`), 'utf8'));
      const pointerFrame = await within(command('snapshot', { windowId: window.id }),
        `Native workspace did not produce the ${label} DPI frame`);
      if (label === 'legacy') assert.equal(target.dpi, 96);
      assert.equal(pointerFrame.captureDegraded, false);
      assert.deepEqual([pointerFrame.dpi, pointerFrame.width, pointerFrame.height],
        [target.dpi, target.width, target.height]);
      await command('input', { windowId: window.id, frameSeq: pointerFrame.seq, kind: 'click',
        button: 'middle', modifiers: ['Ctrl', 'Shift'], x: target.x, y: target.y });
      const pointerReceipt = await observe(() => optionalFile(path.join(storage, `${label}-pointer-state.json`)),
        `The ${label} DPI fixture did not receive the scoped middle-button message`);
      assert.deepEqual(JSON.parse(pointerReceipt), { client: target.client, modifiers: 0x1c });
      t.diagnostic(`${label}: ${target.dpi} DPI, ${target.width}×${target.height} frame, client ${target.client} and Ctrl+Shift+middle received (${target.monitors} monitor(s))`);
    }

    const sendShortcut = key => command('input', { windowId: controlsWindow.id, kind: 'key', key });
    const shortcutState = async () => JSON.parse(await optionalFile(path.join(storage, 'shortcut-state.json')) ?? '[]');
    assert.equal((await sendShortcut('F6')).delivery, 'window-message');
    await observe(async () => (await shortcutState()).some(event => event.command === 204 && event.notification === 1),
      'The fixture did not dispatch an ordinary Win32 accelerator');
    for (const key of ['Ctrl+S', 'Ctrl+Z', 'Ctrl+C', 'Shift+Ctrl+F9']) {
      assert.equal((await sendShortcut(key)).delivery, 'window-menu-command', key);
    }
    for (const key of ['Ctrl+U', 'Ctrl+D', 'Ctrl+M']) {
      assert.equal((await sendShortcut(key)).delivery, 'window-message', key);
    }
    await observe(async () => (await shortcutState()).some(event => event.key === 77),
      'The fixture did not reach the last window-message shortcut');
    const menuState = [
      { key: 117, controlDown: false }, { command: 204, notification: 1, controlDown: false },
      { command: 201, notification: 0, controlDown: false },
      { command: 202, notification: 0, controlDown: false },
      { command: 203, notification: 0, controlDown: false },
      { command: 205, notification: 0, controlDown: false },
      { key: 85, controlDown: false }, { key: 68, controlDown: false }, { key: 77, controlDown: false },
    ];
    assert.deepEqual(await shortcutState(), menuState);
    const editTarget = JSON.parse(await readFile(path.join(storage, 'edit-pointer-target.json'), 'utf8'));
    await command('input', { windowId: controlsWindow.id, kind: 'click', button: 'middle',
      frameSeq: (await captureControls()).seq, ...editTarget });
    assert.equal((await sendShortcut('Ctrl+Shift+F9')).delivery, 'window-message');
    await observe(async () => (await shortcutState()).some(event => event.target === 'edit'),
      'The chosen Win32 edit did not receive its own shortcut message');
    assert.deepEqual(await shortcutState(), [...menuState, { key: 120, target: 'edit', controlDown: false }]);
    t.diagnostic('Win32 WM_COMMAND receipts for Ctrl+S, Ctrl+Z, Ctrl+C and Ctrl+Shift+F9; focused child and ambiguous shortcuts kept their window messages');

    const pendingFrame = command('snapshot', { windowId: paintWindow.id })
      .then(frame => ({ frame }), error => ({ error }));
    await observe(async () => await optionalFile(path.join(storage, 'paint-started')) !== undefined,
      'The fixture paint handler was not actually called');
    const [paintResult, status] = await within(Promise.all([pendingFrame, command('status')]),
      'A stalled WM_PRINT blocked the workspace command channel');
    assert.equal(await optionalFile(path.join(storage, 'paint-finished')), undefined,
      'The command returned only after the fixture released its paint');
    assert.ok(status.windows.some(window => window.id === controlsWindow.id));
    if (paintResult.error) assert.match(paintResult.error.message, /没有提供窗口画面/);
    else {
      assert.equal(paintResult.frame.windowId, paintWindow.id);
      assert.equal(paintResult.frame.captureDegraded, true);
      assert.match(paintResult.frame.captureReason, /^(?:black|white|solid-color)$/);
    }
    await writeFile(path.join(storage, 'paint-release'), '');
    await observe(async () => await optionalFile(path.join(storage, 'paint-finished')) !== undefined,
      'The owned fixture did not recover after releasing the paint');
    assert.equal((await captureControls()).captureDegraded, false);
    assert.equal((await command('input', { windowId: awareWindow.id, kind: 'key', key: 'Alt+F4' })).delivery,
      'window-message');
    const afterClose = await observe(async () => {
      const { windows } = await command('status');
      return !windows.some(window => window.id === awareWindow.id) && windows;
    }, 'Alt+F4 did not close the selected fixture window');
    assert.ok(afterClose.some(window => window.id === controlsWindow.id), 'Alt+F4 also closed the other fixture window');
  } finally {
    await writeFile(path.join(storage, 'paint-release'), '');
    await service.dispose();
    await rm(storage, { recursive: true, force: true, maxRetries: 3, retryDelay: 30 });
  }
});
