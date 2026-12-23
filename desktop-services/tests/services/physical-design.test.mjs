import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { temporaryPath } from '../../../scripts/workspace-paths.mjs';
import { createToolingServices } from '../../src/tooling/index.mjs';
import { createToolProfileService } from '../../src/tooling/tool-profile-service.mjs';
import { findDesignRuntime } from '../../src/tooling/physical-design/runtime.mjs';
import { DESIGN, SIMULATION_TOOLS } from '../../src/tooling/physical-design/contract.mjs';

async function scratch(t) {
  const dir = temporaryPath('physical-design-profile');
  await mkdir(dir, { recursive: true });
  const root = await mkdtemp(path.join(dir, 'profile-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('Service health and every Code/Work profile offer the same isolated design tools', async t => {
  const root = await scratch(t);
  const services = createToolingServices({ appDataDir: root, seam: { manifests: [], designRuntime: findDesignRuntime } });
  t.after(() => services.dispose());
  const listed = await services.health({ id: DESIGN.id });
  assert.equal(listed.packages.length, 1);
  assert.equal(listed.packages[0].available, true);
  const simulation = (await findDesignRuntime(root)).simulationPython;
  const expected = simulation ? DESIGN.expectedTools
    : DESIGN.expectedTools.filter(name => !SIMULATION_TOOLS.some(t => t.name === name));
  assert.deepEqual(listed.packages[0].expectedTools, expected);
  for (const requestedProfileId of ['code.core.v1', 'work.core.v1', 'work.cad.v1', 'work.browser-debug.v1', 'work.cad-browser-debug.v1']) {
    const surface = requestedProfileId.split('.')[0];
    const result = await services.resolveProfile({ surface, requestedProfileId, projectRoot: root, conversationId: 'sample', computerUse: false });
    assert.equal(result.ok, true);
    assert.equal(result.spawnEnv.TRYLO_MCP_RUNTIME_MODE, surface === 'code' ? 'overlay' : 'exclusive');
    const servers = JSON.parse(await readFile(result.spawnEnv.TRYLO_MCP_RUNTIME_REGISTRY, 'utf8')).servers;
    const entry = servers.filter(item => item.name === DESIGN.serverName);
    assert.equal(entry.length, 1);
    assert.equal(entry[0].args[1], '--physical-design-mcp');
    assert.ok(entry[0].args.slice(2).every(arg => path.isAbsolute(arg)));
    assert.ok(!JSON.stringify(entry[0].args.slice(0, 4)).includes('_workspace'));
    assert.deepEqual(entry[0].args.slice(4), simulation ? [simulation] : []);
    assert.deepEqual(result.packageHealth.find(pkg => pkg.id === DESIGN.id).expectedTools, expected);
    const rules = JSON.parse(await readFile(result.permissionSettingsPath, 'utf8'));
    assert.ok(rules.permissions.ask.includes('mcp__trylo-body__*'));
    assert.ok(result.packageHealth.some(pkg => pkg.id === DESIGN.id && pkg.active));
  }
});

test('failed design dependency does not break conversation or advertise an active tool', async t => {
  const root = await scratch(t);
  const service = createToolProfileService({
    storageRoot: root, catalog: { get: () => undefined, list: () => [] },
    designRuntime: async () => { throw new Error('design_python_missing'); },
  });
  const result = await service.resolve({ surface: 'work', projectRoot: root, conversationId: 'one' });
  assert.equal(result.ok, true);
  assert.ok(!result.serverNames.includes(DESIGN.serverName));
  assert.ok(result.unavailableCapabilities.some(c => c.id === DESIGN.id));
});
