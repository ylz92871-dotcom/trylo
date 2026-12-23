import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, lstat, readFile, realpath } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { discoverRepositoryToolRegistry } from '../tool-package-manager.mjs';
import { DESIGN, DESIGN_TOOLS, SIMULATION_TOOLS } from './contract.mjs';

export function toolsForRuntime(runtime) {
  return runtime.simulationPython ? DESIGN_TOOLS : DESIGN_TOOLS.filter(t => !SIMULATION_TOOLS.includes(t));
}

export const DESIGN_RUNTIME_FILES = ['worker', 'assess', 'body_spec', 'body_choice', 'body_make', 'body_model',
  'body_execute', 'body_learn', 'body_inputs', 'body_observation', 'body_loop', 'body_robustness', 'body_resilience', 'body_solid',
  'body_chain', 'body_topology', 'body_recut', 'body_synthesis',
  'delay', 'design', 'dynamics', 'identify', 'model_xml', 'motion', 'qos', 'tracking', 'wiring'].map(name => name + '.py');
const source = fileURLToPath(new URL('../../../toolchain/tool-sources.json', import.meta.url));

function contains(directory, file) {
  const rel = path.relative(directory, file);
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
}

async function pythonOnPath(projectRoot, explicit = process.env.TRYLO_PYTHON_EXE) {
  const windows = process.platform === 'win32';
  const dirs = (process.env.PATH ?? '').split(path.delimiter).map(s => s.replace(/^"|"$/g, '')).filter(path.isAbsolute);
  const names = windows ? ['python.exe'] : ['python3', 'python'];
  const candidates = explicit && path.isAbsolute(explicit) ? [explicit] : dirs.flatMap(dir => names.map(n => path.join(dir, n)));
  const root = projectRoot && await realpath(projectRoot);
  for (const candidate of candidates) {
    if (path.basename(path.dirname(candidate)).toLowerCase() === 'windowsapps') continue;
    try {
      const file = await realpath(candidate);
      if (root && contains(root, file)) continue;
      await access(file, constants.X_OK);
      if ((await lstat(file)).isFile()) return file;
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP'].includes(error.code)) throw error;
    }
  }
  throw new Error('design_python_missing');
}

async function checkSimulationPython(selected, projectRoot, ownCheckout) {
  if (!path.isAbsolute(selected)) throw new Error('simulation_venv_required');
  const root = projectRoot && await realpath(projectRoot);
  // Only an explicit host selection when developing the service itself may
  // share its source root. Never discover a Python from a conversation folder.
  const development = ownCheckout && root && !path.relative(root, path.resolve(path.dirname(source), '../..'));
  const prefix = await realpath(path.resolve(path.dirname(selected), '..'));
  if (root && !development && contains(root, prefix)) throw new Error('simulation_project_venv');
  if (!(await lstat(path.join(prefix, 'pyvenv.cfg'))).isFile()) throw new Error('simulation_venv_required');
  await pythonOnPath(development ? undefined : root, selected);
}

// A worker that exits without a report never reached the packages: Node keeps
// the raw status (0xC0000142 arrives as -1073741502), so the reason names the
// launcher and the status word keeps the exact code.
export function statusWord(code) {
  return '0x' + (code >>> 0).toString(16).toUpperCase().padStart(8, '0');
}

export function simulationFailure(error) {
  if (error?.message === 'design_worker_failed') {
    return { reason: 'simulation_launcher_failed',
      status: typeof error.exitCode === 'number' ? statusWord(error.exitCode) : null };
  }
  if (error?.message === 'simulation_dependency_missing') return { reason: 'simulation_dependency_missing', status: null };
  return { reason: 'simulation_venv_unavailable', status: null };
}

// No shell, user-selected script or project imports. Cancellation reaches the CPU process.
export function compute({ python, entry, simulationPython }, request, signal) {
  if (SIMULATION_TOOLS.some(tool => request?.name === tool.name)) {
    if (!simulationPython) return Promise.reject(new Error('simulation_venv_required: TRYLO_SIMULATION_PYTHON'));
    python = simulationPython;
  }
  return runWorker(python, entry, request, signal);
}

function runWorker(python, entry, request, signal, probe = '--check') {
  signal?.throwIfAborted();
  const payload = request ? JSON.stringify(request) : '';
  return new Promise((resolve, reject) => {
    const args = ['-I', '-S', '-B', entry, ...(request ? [] : [probe])];
    const child = spawn(python, args, { cwd: path.dirname(entry), windowsHide: true, signal,
      stdio: ['pipe', 'pipe', 'ignore'] });
    const data = [];
    child.stdout.on('data', chunk => data.push(chunk));
    child.once('error', reject);
    // A launcher that dies in DLL init also breaks this pipe, but the exit code
    // is what names the defect, so a write failure waits for `close` instead of
    // replacing the diagnosis.
    child.stdin.on('error', () => {});
    child.once('close', code => {
      if (code !== 0) {
        const error = new Error('design_worker_failed');
        if (typeof code === 'number') error.exitCode = code;
        return reject(error);
      }
      try {
        const result = JSON.parse(Buffer.concat(data).toString('utf8'));
        if (result.error) return reject(new Error(result.error));
        resolve(result.value);
      } catch { reject(new Error('design_invalid_response')); }
    });
    child.stdin.end(payload);
  });
}

async function digest(file) {
  return createHash('sha256').update(await readFile(file)).digest('hex');
}

export async function findDesignRuntime(projectRoot, registry, signal) {
  signal?.throwIfAborted();
  // Resolve a checkout relative to this module. Packaged hosts use the existing tool registry.
  const checkout = path.basename(path.dirname(fileURLToPath(import.meta.url))) === 'physical-design';
  const file = registry ?? (process.env.TRYLO_LOCAL_TOOL_REGISTRY || (checkout ? source : discoverRepositoryToolRegistry()));
  if (!file || !path.isAbsolute(file)) throw new Error('design_assets_missing');
  const root = path.dirname(file);
  const definition = JSON.parse(await readFile(file, 'utf8'));
  const computer = definition.tools?.['windows-mcp'];
  const bundled = computer?.policy === 'bundled';
  const inventory = bundled && JSON.parse(await readFile(path.join(root, 'inventory.json'), 'utf8')).files;
  const directory = path.join(root, DESIGN.id);
  if (!(await lstat(directory)).isDirectory()) throw new Error('design_assets_missing');
  await Promise.all(DESIGN_RUNTIME_FILES.map(async name => {
    const asset = path.join(directory, name);
    if (!(await lstat(asset)).isFile() || (bundled && inventory?.[DESIGN.id + '/' + name] !== await digest(asset))) {
      throw new Error('design_integrity_failed');
    }
  }));
  let python;
  if (bundled) {
    python = path.join(root, 'computer/python/python.exe');
    if (computer.entry !== 'computer/python/python.exe' || !(await lstat(python)).isFile()
        || computer.sha256 !== await digest(python)) throw new Error('design_integrity_failed');
  } else {
    python = await pythonOnPath(projectRoot);
  }
  const runtime = { python, entry: path.join(directory, 'worker.py') };
  const probe = await compute(runtime, undefined, signal);
  if (probe.python[0] !== 3 || probe.python[1] < 10) throw new Error('design_python_missing');
  if (probe.methods.length !== DESIGN.expectedTools.length || DESIGN.expectedTools.some(name => !probe.methods.includes(name))) {
    throw new Error('design_contract_drift');
  }
  const selected = process.env.TRYLO_SIMULATION_PYTHON;
  if (selected) {
    try {
      await checkSimulationPython(selected, projectRoot, checkout && !bundled && file === source);
      // Keep a venv's symlink spelling on Unix so sys.executable identifies its prefix.
      const interpreter = selected;
      const check = await runWorker(interpreter, runtime.entry, null, signal, '--check-simulation');
      if (SIMULATION_TOOLS.every(t => check.methods.includes(t.name))) runtime.simulationPython = interpreter;
    } catch (error) {
      signal?.throwIfAborted();
      // Optional simulation failures must not disable the other offline tools.
      const failure = simulationFailure(error);
      runtime.simulationError = failure.reason;
      if (failure.status) runtime.simulationExitCode = failure.status;
    }
  }
  return runtime;
}

export async function designHealth(resolve, projectRoot, now = Date.now) {
  const base = { ...DESIGN, classifierId: DESIGN.id, adoption: 'trial', builtIn: true, autoUpdate: false,
    runtimeIdentity: DESIGN.id + '@' + DESIGN.version, checkedAt: now(), protocol: 'not-checked',
    reportedVersion: null, versionMatches: null };
  try {
    const runtime = await resolve(projectRoot);
    if (!runtime) throw new Error('design_python_missing');
    const detail = runtime.simulationPython ? 'Offline CPU analysis + MuJoCo 3.3.7'
      : 'Offline CPU analysis / ' + (runtime.simulationError
        ? runtime.simulationError + (runtime.simulationExitCode ? ' ' + runtime.simulationExitCode : '')
        : 'TRYLO_SIMULATION_PYTHON not set');
    const expectedTools = toolsForRuntime(runtime).map(t => t.name);
    return { runtime, health: { ...base, state: 'installed', available: true, detail, expectedTools } };
  } catch (error) {
    const reasonCode = error.message === 'design_python_missing' ? error.message : 'design_runtime_unavailable';
    return { health: { ...base, available: false, reasonCode, detail: reasonCode,
      state: error.message === 'design_integrity_failed' ? 'hash-mismatch' : 'condition-missing' } };
  }
}
