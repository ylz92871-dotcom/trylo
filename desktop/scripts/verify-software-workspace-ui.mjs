// Real shared shell + real native backend. Does not control the user's desktop.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { createSoftwareWorkspace } from '../../desktop-services/src/tooling/software-workspace-service.mjs';
import { createToolCatalog } from '../../desktop-services/src/tooling/tool-catalog.mjs';
import { createToolPackageManager } from '../../desktop-services/src/tooling/tool-package-manager.mjs';
import { resolveComputerPreviewPython } from '../../desktop-services/src/tooling/computer-control/windows/computer-preview-stream.mjs';
import { workspacePath } from '../../scripts/workspace-paths.mjs';

const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const desktop = path.join(root, 'desktop');
const output = workspacePath('tasks', 'software-workspace-viewport-20261127', `ui-${Date.now()}`);
await fs.mkdir(output, { recursive: true });
const modelInput = process.argv.find(value => value.startsWith('--model='))?.slice(8);
const advisorySha = process.argv.find(value => value.startsWith('--advisory-sha='))?.slice(15);
const proteus = process.argv.includes('--proteus');
const inputReceipt = path.join(output, 'native-text.txt');
const catalog = createToolCatalog();
const packages = createToolPackageManager({ catalog, storageRoot: output, enableRepositoryTools: true });
const python = await resolveComputerPreviewPython({ catalog, packages });
assert.ok(python);
// Keep the fixture executable distinct from the running worker's interpreter.
const fixturePython = path.join(path.dirname(python), 'pythonw.exe');
if (!proteus && !modelInput) await fs.access(fixturePython);
const { build } = createRequire(new URL('../../desktop-services/package.json', import.meta.url))('esbuild');
const { chromium } = createRequire(new URL('../../desktop-services/toolchain/browser/playwright-mcp/package.json', import.meta.url))('playwright');
await build({ entryPoints: [path.join(desktop, 'testdata/software-workspace-acceptance/fixture.tsx')], bundle: true,
  outdir: output, format: 'esm', platform: 'browser', target: 'chrome120', loader: { '.svg': 'file', '.png': 'file', '.ttf': 'file', '.woff2': 'file' },
  plugins: [{ name: 'unused-editor', setup(builder) {
    builder.onResolve({ filter: /^monaco-editor$/ }, () => ({ path: path.join(desktop, 'src/components/code-surface/__mocks__/monaco-stub.ts') }));
    builder.onResolve({ filter: /\/monaco-init$/ }, () => ({ path: 'unused-init', namespace: 'unused-editor' }));
    builder.onLoad({ filter: /.*/, namespace: 'unused-editor' }, () => ({ contents: 'export async function initMonaco() {}', loader: 'js' }));
    builder.onResolve({ filter: /.*/ }, args => args.kind === 'dynamic-import' ? { path: args.path, external: true } : undefined);
  } }] });
let page;
const diagnostics = [];
const inputs = [];
const service = createSoftwareWorkspace({ storageRoot: output, emit(topic, value) {
  void page?.evaluate(({ topic, value }) => window.softwareEvent(`tooling.${topic}`, value), { topic, value }).catch(() => {});
}, resolveRuntime: async () => ({ executable: python,
  entry: path.join(root, 'desktop-services/toolchain/software-workspace/controller.py') }) });
const scope = { projectRoot: output, conversationId: 'software-acceptance' };
async function openSolidworks() {
  assert.match(advisorySha ?? '', /^[a-f0-9]{64}$/i, 'Use the digest of a visually reviewed startup advisory for this native harness');
  const base = path.join(process.env.APPDATA, 'me.trylocode.trylo/Trylo/tool-packages/solidworks-mcp/1.3.0');
  const { gate } = await service.configure({ ...scope, packageId: 'solidworks-mcp', server: {
    command: path.join(base, '.venv/Scripts/python.exe'), args: [path.join(base, 'mcp-server/server.py')], env: { PYTHONUTF8: '1' } } });
  let id = 0;
  const rpc = async (method, params) => {
    const response = await fetch(gate + '/api', { method: 'POST', signal: AbortSignal.timeout(90000), body: JSON.stringify({ packageId: 'solidworks-mcp', clientId: 'native-ui-acceptance', message: { jsonrpc: '2.0', ...(method.startsWith('notifications/') ? {} : { id: ++id }), method, params } }) });
    const value = await response.json(); assert.ok(response.ok, JSON.stringify(value)); return value;
  };
  await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'UI acceptance', version: '1' } });
  await rpc('notifications/initialized');
  const state = await service.command({ ...scope, operation: 'status' });
  const installed = state.installed.find(app => app.kind === 'solidworks'); assert.ok(installed);
  await service.command({ ...scope, operation: 'open', input: { path: installed.path } });
  const deadline = Date.now() + 100000;
  let connected = false, acknowledged = false;
  while (Date.now() < deadline) {
    const observed = await service.command({ ...scope, operation: 'status' });
    const dialog = observed.windows.find(window => window.dialog && window.title === 'SOLIDWORKS');
    if (dialog && !acknowledged) {
      const picture = await service.command({ ...scope, operation: 'snapshot', input: { mode: 'window', windowId: dialog.id } });
      const bytes = Buffer.from(picture.data, 'base64');
      await fs.writeFile(path.join(output, `startup-advisory.${picture.mimeType === 'image/png' ? 'png' : 'jpg'}`), bytes);
      assert.equal(createHash('sha256').update(bytes).digest('hex').toLowerCase(), advisorySha.toLowerCase(), 'Unknown dialog is never automatically acknowledged');
      const ok = dialog.controls.find(control => control.className === 'Button' && control.text === '确定'); assert.ok(ok);
      await service.command({ ...scope, operation: 'control', input: { heldByUser: true } });
      await service.command({ ...scope, operation: 'input', input: { kind: 'click', windowId: dialog.id, x: (ok.rect[0] + ok.rect[2]) / 2 - dialog.rect[0], y: (ok.rect[1] + ok.rect[3]) / 2 - dialog.rect[1] } });
      await service.command({ ...scope, operation: 'control', input: { heldByUser: false } }); acknowledged = true;
    }
    if (observed.windows.some(window => !window.dialog && window.title.includes('SOLIDWORKS'))) {
      const value = await rpc('tools/call', { name: 'solidworks_connect', arguments: { params: { wait_seconds: 1 } } });
      if (JSON.parse(value.result.content[0].text).status === 'ok') { connected = true; break; }
    }
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  assert.ok(connected, 'owned SW instance registered');
  const destination = path.join(output, 'UI-model.SLDPRT'); await fs.copyFile(path.resolve(modelInput), destination);
  const opened = await rpc('tools/call', { name: 'solidworks_open_document', arguments: { params: { path: destination, read_only: true, silent: true } } });
  assert.equal(JSON.parse(opened.result.content[0].text).status, 'ok', JSON.stringify(opened));
}
const server = http.createServer(async (request, response) => {
  try {
    const url = new URL(request.url, 'http://localhost');
    if (url.pathname === '/rpc') {
      let body = ''; for await (const part of request) body += part;
      const value = JSON.parse(body);
      assert.equal(value.method, 'tooling.softwareWorkspace');
      if (value.params.operation === 'input') inputs.push(value.params.input);
      response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify(await service.command(value.params))); return;
    }
    if (url.pathname === '/') { response.setHeader('Content-Type', 'text/html'); response.end('<div id="root"></div><link rel="stylesheet" href="/fixture.css"><script type="module" src="/fixture.js"></script>'); return; }
    const name = url.pathname.slice(1); assert.match(name, /^[a-zA-Z0-9_.-]+$/);
    response.setHeader('Content-Type', name.endsWith('.css') ? 'text/css' : 'text/javascript'); response.end(await fs.readFile(path.join(output, name)));
  } catch (error) { response.writeHead(409); response.end(String(error)); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
let browser;
try {
  browser = await chromium.launch({ headless: true, channel: 'msedge' });
  page = await browser.newPage({ viewport: { width: 1440, height: 960 }, deviceScaleFactor: 1 });
  page.on('pageerror', error => diagnostics.push(String(error)));
  await page.goto(`http://127.0.0.1:${server.address().port}/?root=${encodeURIComponent(output)}`);
  await page.getByRole('button', { name: '软件工作区', exact: true }).click();
  await page.getByText('把软件留在任务里').waitFor();
  await page.screenshot({ path: path.join(output, 'code-empty.png') });
  if (modelInput) await openSolidworks();
  else if (proteus) {
    const { installed } = await service.command({ ...scope, operation: 'status' });
    const application = installed.find(app => path.basename(app.path).toLowerCase() === 'pds.exe');
    assert.ok(application, 'installed Proteus');
    await service.command({ ...scope, operation: 'open', input: { path: application.path } });
    // The app has a splash window. Select the identifiable main window.
    await page.getByRole('combobox', { name: '软件窗口' }).locator('option').filter({ hasText: /Proteus 8 Professional/ }).first().waitFor({ state: 'attached' });
    const windowId = await page.getByRole('combobox', { name: '软件窗口' }).locator('option').filter({ hasText: /Proteus 8 Professional/ }).first().getAttribute('value');
    await page.getByRole('combobox', { name: '软件窗口' }).selectOption(windowId);
  }
  else await service.command({ ...scope, operation: 'open', input: { path: fixturePython,
    args: ['-B', path.join(root, 'desktop-services/tests/fixtures/software-workspace.py'), '--input-receipt', inputReceipt] } });
  const image = page.locator('.software-workspace__canvas img');
  await image.waitFor();
  await page.waitForFunction(() => document.querySelector('.software-workspace__canvas img')?.naturalWidth > 0);
  if (modelInput) await page.getByRole('button', { name: '模型视图', exact: true }).click();
  await page.getByRole('button', { name: '接管操作' }).click();
  await page.getByRole('button', { name: '交还模型' }).waitFor();
  await page.waitForFunction(() => document.querySelector('.software-workspace__takeover')?.disabled === false);
  const before = await image.getAttribute('src');
  if (modelInput) {
    await page.getByRole('button', { name: '软件窗口', exact: true }).waitFor();
    assert.equal(await page.getByRole('button', { name: '软件窗口', exact: true }).getAttribute('aria-pressed'), 'true');
    await page.getByRole('button', { name: '模型视图', exact: true }).click();
    await page.getByRole('combobox', { name: '模型方向' }).selectOption('right');
  }
  else {
    const zoom = page.getByRole('combobox', { name: '画面缩放' });
    const viewport = page.getByRole('region', { name: '软件画面视口' });
    assert.equal(await zoom.inputValue(), 'fit');
    assert.equal(await viewport.evaluate(element => element.scrollWidth > element.clientWidth || element.scrollHeight > element.clientHeight), false);
    await zoom.selectOption('1');
    assert.ok(await viewport.evaluate(element => element.scrollWidth > element.clientWidth), 'original pixels can be panned inside the panel');
    await viewport.evaluate(element => { element.scrollLeft = 30; });
    const bounds = await image.boundingBox();
    const dimensions = await image.evaluate(element => [element.naturalWidth, element.naturalHeight]);
    assert.equal(bounds.width, dimensions[0], '100% shows original pixels');
    if (proteus) {
      await page.screenshot({ path: path.join(output, 'proteus-zoom.png') });
      const receipt = page.waitForResponse(response => response.url().endsWith('/rpc') &&
        response.request().postDataJSON()?.params?.operation === 'input', { timeout: 8000 });
      await page.mouse.click(bounds.x + 82, bounds.y + 98);
      const delivery = await receipt;
      assert.ok(delivery.ok(), await delivery.text());
      try {
        await page.getByText('软件正在等待对话框操作', { exact: true }).waitFor({ timeout: 8000 });
      } catch (error) {
        const observed = await service.command({ ...scope, operation: 'status' });
        await fs.writeFile(path.join(output, 'proteus-window-status.json'), JSON.stringify(observed.windows, null, 2));
        await page.screenshot({ path: path.join(output, 'proteus-after-click.png') });
        throw error;
      }
      assert.equal(await zoom.inputValue(), 'fit', 'a new dialog starts in fit mode');
      assert.equal(await viewport.evaluate(element => element.scrollWidth > element.clientWidth), false);
      await page.screenshot({ path: path.join(output, 'proteus-dialog.png') });
    } else {
      await page.mouse.click(bounds.x + 100, bounds.y + 90);
    }
  }
  await page.waitForFunction(before => document.querySelector('.software-workspace__canvas img')?.getAttribute('src') !== before, before);
  if (modelInput) {
    await page.screenshot({ path: path.join(output, 'right-view.png') });
    const right = await image.getAttribute('src');
    await page.getByRole('combobox', { name: '模型方向' }).selectOption('isometric');
    await page.waitForFunction(previous => document.querySelector('.software-workspace__canvas img')?.getAttribute('src') !== previous, right);
  }
  await page.screenshot({ path: path.join(output, 'code-live.png') });
  await page.getByRole('button', { name: '浏览器侧栏', exact: true }).click();
  assert.equal(await page.locator('.software-workspace').count(), 0, 'browser navigation owns the selected rail');
  await page.getByRole('button', { name: '软件工作区', exact: true }).click();
  await image.waitFor();
  await page.getByRole('button', { name: '切换 Code / Work' }).click();
  await image.waitFor();
  if (!modelInput && !proteus) {
    const zoom = page.getByRole('combobox', { name: '画面缩放' });
    const viewport = page.getByRole('region', { name: '软件画面视口' });
    const beforeWork = await image.getAttribute('src');
    await zoom.selectOption('1');
    await viewport.evaluate(element => { element.scrollLeft = 45; });
    const bounds = await image.boundingBox();
    await page.mouse.click(bounds.x + 100, bounds.y + 90);
    await page.waitForFunction(previous => document.querySelector('.software-workspace__canvas img')?.getAttribute('src') !== previous, beforeWork);
    const firstLetter = inputs.length;
    await page.mouse.click(bounds.x + 115, bounds.y + 215);
    await page.waitForFunction(() => document.activeElement?.matches('.software-workspace__canvas img'));
    const lastLetter = page.waitForResponse(response => response.url().endsWith('/rpc') && response.ok() &&
      response.request().postDataJSON()?.params?.input?.text === 'o', { timeout: 8000 });
    await page.keyboard.type('Trylo');
    await lastLetter;
    assert.equal(inputs.slice(firstLetter).filter(input => input.kind === 'text').map(input => input.text).join(''), 'Trylo');
    const textDeadline = Date.now() + 4000;
    let nativeText = '';
    while (nativeText !== 'Trylo' && Date.now() < textDeadline) {
      nativeText = await fs.readFile(inputReceipt, 'utf8').catch(() => '');
      if (nativeText !== 'Trylo') await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(nativeText, 'Trylo', 'native EDIT received every letter in order');
    await page.getByRole('button', { name: '交还模型' }).waitFor();
    await page.screenshot({ path: path.join(output, 'native-typing.png') });

    const point = { x: bounds.x + 240, y: bounds.y + 160 };
    const priorInputs = inputs.length;
    await page.mouse.move(point.x, point.y);
    await page.keyboard.down('Control');
    await page.mouse.wheel(0, -160);
    await page.keyboard.up('Control');
    await page.getByRole('slider', { name: '自由缩放比例' }).waitFor();
    assert.equal(await zoom.inputValue(), 'free');
    const enlarged = await image.boundingBox();
    assert.ok(enlarged.width > bounds.width);
    assert.ok(Math.abs(enlarged.x + (point.x - bounds.x) * enlarged.width / bounds.width - point.x) < 2);
    assert.ok(Math.abs(enlarged.y + (point.y - bounds.y) * enlarged.height / bounds.height - point.y) < 2);
    const beforePan = await viewport.evaluate(element => element.scrollLeft);
    await page.mouse.down({ button: 'middle' });
    await page.mouse.move(point.x - 55, point.y, { steps: 4 });
    await page.mouse.up({ button: 'middle' });
    assert.ok(await viewport.evaluate(element => element.scrollLeft) > beforePan + 40);
    const hand = page.getByRole('button', { name: '平移画面' });
    await hand.click();
    await page.mouse.move(point.x, point.y);
    const beforeHand = await viewport.evaluate(element => element.scrollLeft);
    await page.mouse.down();
    await page.mouse.move(point.x + 50, point.y, { steps: 4 });
    await page.mouse.up();
    assert.ok(await viewport.evaluate(element => element.scrollLeft) < beforeHand - 40);
    await hand.click();
    assert.equal(inputs.length, priorInputs, 'preview zoom and pan send no software input');
    await page.screenshot({ path: path.join(output, 'free-zoom.png') });
    await viewport.evaluate(element => { element.scrollLeft = 60; element.scrollTop = 30; });
    const freeBounds = await image.boundingBox();
    const zoomedClick = page.waitForResponse(response => response.url().endsWith('/rpc') && response.ok() &&
      response.request().postDataJSON()?.params?.input?.kind === 'click', { timeout: 8000 });
    await page.mouse.click(freeBounds.x + 100 * freeBounds.width / bounds.width, freeBounds.y + 90 * freeBounds.height / bounds.height);
    await zoomedClick;
    assert.ok(Math.abs(inputs.at(-1).x - 100) < 2 && Math.abs(inputs.at(-1).y - 90) < 2, 'zoomed clicks use native pixels');
    await zoom.selectOption('fit');
    await image.focus();
    const escapeDelivered = page.waitForResponse((response) => {
      if (!response.url().endsWith('/rpc') || !response.ok()) return false;
      const command = response.request().postDataJSON()?.params;
      return command?.operation === 'input' && command.input.kind === 'key' && command.input.key === 'Escape';
    }, { timeout: 5000 });
    await page.keyboard.press('Escape');
    await escapeDelivered;
    const original = await service.command({ ...scope, operation: 'status' });
    const pixels = await service.command({ ...scope, operation: 'snapshot', input: { mode: 'window' } });
    assert.equal(pixels.mimeType, 'image/png', 'native UI uses a lossless image');
    assert.deepEqual([...Buffer.from(pixels.data, 'base64').subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
    const deviceScale = pixels.dpi / 96;
    assert.ok(deviceScale >= 1);
    await page.evaluate(() => {
      const panel = document.querySelector('.software-workspace');
      const photo = panel.querySelector('img');
      window.softwarePaint = { samples: 0, dropped: 0, replaced: 0 };
      function sample() {
        const next = panel.querySelector('img');
        window.softwarePaint.samples++;
        if (!next?.complete || !next.naturalWidth) window.softwarePaint.dropped++;
        if (next !== photo) window.softwarePaint.replaced++;
        window.softwarePaint.request = requestAnimationFrame(sample);
      }
      sample();
    });
    await page.getByRole('combobox', { name: '调整软件窗口尺寸' }).selectOption('fit');
    const matchViewport = (scale) => {
      const area = document.querySelector('.software-workspace__viewport');
      const photo = area?.querySelector('img');
      const bounds = area?.getBoundingClientRect();
      return photo?.complete && bounds && photo.naturalWidth === Math.floor(bounds.width * scale) && photo.naturalHeight === Math.floor(bounds.height * scale);
    };
    await page.waitForFunction(matchViewport, deviceScale, { timeout: 8000 });
    const beforeDrag = await image.evaluate(element => element.naturalWidth);
    const splitter = await page.locator('.rail-resizer--right').boundingBox();
    await page.mouse.move(splitter.x + splitter.width / 2, splitter.y + splitter.height / 2);
    await page.mouse.down();
    await page.mouse.move(splitter.x + 60, splitter.y + splitter.height / 2);
    await page.waitForFunction(width => document.querySelector('.software-workspace__canvas img')?.naturalWidth < width,
      beforeDrag, { timeout: 8000 });
    await page.mouse.move(splitter.x + 115, splitter.y + splitter.height / 2, { steps: 6 });
    await page.mouse.up();
    await page.waitForFunction(matchViewport, deviceScale, { timeout: 8000 });
    const sideWidth = await image.evaluate(element => element.naturalWidth);
    assert.ok(sideWidth < beforeDrag - 80, 'drag resizes the actual window continuously');
    const duringDrag = await service.command({ ...scope, operation: 'status' });
    const resizedWindow = duringDrag.windows.find(window => window.id === pixels.windowId);
    assert.equal(resizedWindow.rect[2] - resizedWindow.rect[0], sideWidth);
    const beforeClicks = await image.getAttribute('src');
    const fitted = await image.boundingBox();
    const clickCount = inputs.length;
    await page.mouse.click(fitted.x + 100 / deviceScale, fitted.y + 90 / deviceScale);
    await page.mouse.click(fitted.x + 100 / deviceScale, fitted.y + 90 / deviceScale);
    await page.waitForFunction(previous => document.querySelector('.software-workspace__canvas img')?.getAttribute('src') !== previous, beforeClicks);
    assert.equal(inputs.slice(clickCount).filter(input => input.kind === 'click').length, 2);
    await page.screenshot({ path: path.join(output, 'follow-side.png') });
    await page.getByRole('button', { name: '软件工作区全屏' }).click();
    await page.waitForFunction(() => {
      const full = document.fullscreenElement;
      const bounds = full?.getBoundingClientRect();
      return full?.classList.contains('software-workspace') && bounds?.x === 0 && bounds.y === 0 && bounds.width === innerWidth && bounds.height === innerHeight;
    }, undefined, { timeout: 8000 });
    await page.waitForFunction(matchViewport, deviceScale, { timeout: 8000 });
    assert.ok(await image.evaluate(element => element.naturalWidth) > sideWidth, 'the actual window grows with fullscreen');
    assert.equal(await image.evaluate(element => element.naturalHeight), await page.evaluate(scale => Math.floor(innerHeight * scale), deviceScale), 'the native window occupies the full screen height');
    await page.getByRole('button', { name: '全屏控制', exact: true }).click();
    await page.getByRole('combobox', { name: '调整软件窗口尺寸' }).waitFor();
    await page.getByRole('button', { name: '全屏控制', exact: true }).click();
    await page.screenshot({ path: path.join(output, 'fullscreen.png') });
    await page.getByRole('button', { name: '退出软件全屏' }).click();
    await page.getByRole('button', { name: '软件工作区全屏' }).waitFor();
    await page.waitForFunction(width => document.querySelector('.software-workspace__canvas img')?.naturalWidth === width,
      sideWidth, { timeout: 8000 });
    await page.waitForFunction(matchViewport, deviceScale, { timeout: 8000 });
    assert.equal(await image.evaluate(element => element.naturalWidth), sideWidth);
    assert.equal((await service.command({ ...scope, operation: 'status' })).sessionId, original.sessionId);
    const stability = await page.evaluate(() => {
      const { request, ...result } = window.softwarePaint;
      cancelAnimationFrame(request);
      return result;
    });
    assert.ok(stability.samples > 5);
    assert.deepEqual([stability.dropped, stability.replaced], [0, 0], 'clicks, resize and fullscreen preserve a painted image node');
    await fs.writeFile(path.join(output, 'native-paint.json'), JSON.stringify(stability));
    await page.getByRole('combobox', { name: '调整软件窗口尺寸' }).selectOption('');
  }
  await page.screenshot({ path: path.join(output, 'work-live.png') });
  await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
  await page.screenshot({ path: path.join(output, 'work-dark.png') });
  await page.setViewportSize({ width: 640, height: 860 });
  await page.getByRole('combobox', { name: '画面缩放' }).selectOption('fit');
  assert.equal(await page.getByRole('region', { name: '软件画面视口' }).evaluate(element => element.scrollWidth > element.clientWidth || element.scrollHeight > element.clientHeight), false, 'fit remains fully visible on narrow layouts');
  await page.screenshot({ path: path.join(output, 'narrow.png') });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, 'no horizontal overflow');
  await page.setViewportSize({ width: 640, height: 560 });
  assert.equal(await page.getByRole('region', { name: '软件画面视口' }).evaluate(element => element.scrollWidth > element.clientWidth || element.scrollHeight > element.clientHeight), false, 'fit also respects the available height');
  await page.screenshot({ path: path.join(output, 'narrow-short.png') });
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.getByRole('button', { name: '隐藏软件工作区' }).click();
  assert.equal((await service.command({ ...scope, operation: 'status' })).applications[0].running, true, 'hiding preserves native software');
  await page.getByRole('button', { name: '软件工作区', exact: true }).click();
  await page.getByRole('button', { name: '结束软件工作区', exact: true }).click();
  await page.getByRole('button', { name: '结束工作区', exact: true }).click();
  await page.getByText('工作区已结束', { exact: true }).waitFor();
  await page.screenshot({ path: path.join(output, 'stopped.png') });
  await page.getByRole('button', { name: '切换验收对话' }).click();
  await page.getByText('把软件留在任务里').waitFor();
  assert.equal(await page.locator('.software-workspace__canvas img').count(), 0, 'conversation switch clears old pixels');
  assert.deepEqual(diagnostics, []);
  await fs.writeFile(path.join(output, 'result.json'), JSON.stringify({ ok: true, nativeDesktop: false, nativeBackend: true, paidProviderCalls: 0, diagnostics }, null, 2));
  console.log(JSON.stringify({ ok: true, output }));
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  await browser?.close(); await service.dispose(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  await fs.writeFile(path.join(output, 'input-commands.json'), JSON.stringify(inputs));
}
