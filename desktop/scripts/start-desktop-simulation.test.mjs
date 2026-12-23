// @vitest-environment node
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const root = fileURLToPath(new URL('../../', import.meta.url));
const { scripts } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const key = 'tauri:dev:simulation';
const dataURL = source => 'data:text/javascript,' + encodeURIComponent(source);

// Exercise the package command without staging resources, looking up windows or starting Tauri.
function launch(script, { python = '', probe = 'ok', args = ['--config', 'custom.json'] } = {}) {
  const [node, entry, ...flags] = (scripts[script] ?? '').split(' ');
  expect([node, entry]).toEqual(['node', 'scripts/start-desktop-dev.mjs']);
  const modules = {
    'ensure-dev-cli.mjs': 'export function ensureDevelopmentCli() {}',
    'prepare-dev-resources.mjs': 'export function prepareDevResources() {}',
    'physical-design/runtime.mjs': `
      export async function findDesignRuntime(root) {
        process.env.PROBE_ROOT = root;
        if (process.env.PROBE_RESULT === 'missing') return { simulationError: 'simulation_venv_unavailable' };
        if (process.env.PROBE_RESULT !== 'ok') throw new Error('design_python_missing');
        return { simulationPython: process.env.TRYLO_SIMULATION_PYTHON };
      }`,
  };
  const loader = `
    export async function load(url, context, nextLoad) {
      for (const [suffix, source] of Object.entries(${JSON.stringify(modules)})) {
        if (url.endsWith('/' + suffix)) return { format: 'module', shortCircuit: true, source };
      }
      return nextLoad(url, context);
    }`;
  const preload = `
    import cp from 'node:child_process';
    import fs from 'node:fs';
    import { register, syncBuiltinESMExports } from 'node:module';
    register(${JSON.stringify(dataURL(loader))}, import.meta.url);
    fs.mkdirSync = () => undefined;
    cp.spawnSync = (cmd, argv, options) => {
      if (process.env.PROBE_RESULT !== 'ok') throw Error('unexpected child before validation');
      if (cmd === process.execPath) {
        console.log(JSON.stringify({ python: options.env.TRYLO_SIMULATION_PYTHON,
          root: process.env.PROBE_ROOT, args: argv.slice(1) }));
      }
      return { status: 0 };
    };
    syncBuiltinESMExports();`;
  const output = execFileSync(process.execPath,
    ['--import', dataURL(preload), resolve(root, 'desktop', entry), ...flags, ...args], {
      encoding: 'utf8', windowsHide: true, stdio: 'pipe',
      env: { ...process.env, TRYLO_CLI_SCRIPT: 'test-cli', TRYLO_DESKTOP_INTEGRITY: 'M',
        TRYLO_SIMULATION_PYTHON: python, PROBE_RESULT: probe, PROBE_ROOT: '' },
    });
  return JSON.parse(output);
}

it('opts into the checkout simulation environment and only forwards Tauri arguments', () => {
  const executable = process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python';
  expect(launch(key)).toEqual({
    root: resolve(root),
    python: resolve(root, '_workspace/cache/embodiment-mj337', executable),
    args: ['dev', '--config', 'custom.json'],
  });
});

it('preserves an explicit host selection and leaves ordinary dev and help alone', () => {
  const python = resolve(root, 'external venv', 'python');
  expect(launch(key, { python }).python).toBe(python);
  expect(launch('tauri:dev', { python })).toMatchObject({ root: '', python });
  expect(launch('tauri:dev')).toMatchObject({ root: '', python: '' });
  expect(launch(key, { args: ['--help'] })).toEqual({ root: '', python: '', args: ['dev', '--help'] });
});

it('explains missing dependencies before it can close a previous development window', () => {
  expect(() => launch(key, { probe: 'missing' })).toThrow(/TRYLO_SIMULATION_PYTHON.*README\.md/);
  expect(() => launch(key, { probe: 'missing-base' })).toThrow(/design_python_missing.*README\.md/);
});
