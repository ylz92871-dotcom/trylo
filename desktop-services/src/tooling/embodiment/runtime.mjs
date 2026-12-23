// Discover the embodiment worker without inventing a second environment policy.
//
// The isolated interpreter (Python 3.11 + MuJoCo 3.3.7) is the one `trylo-body`
// already resolves and validates (RWP-04: absolute selection, pyvenv.cfg,
// project-local venv refusal, launcher diagnosis). This module reuses that
// resolution instead of re-implementing it, then adds the checks only the
// embodiment runtime needs: its own module closure, the pinned engine version,
// and the loaded-module binding of the probe.
//
// A missing or broken environment is an explicit unavailable state, never a
// crash: health reports the reason and the rest of the Profile keeps working.

import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { statusWord } from '../physical-design/runtime.mjs';
import { EMBODIMENT, EMBODIMENT_NAMES } from './contract.mjs';

/** Every module the worker imports; each must exist as a real file. */
export const EMBODIMENT_RUNTIME_FILES = Object.freeze([
  'worker.py', 'world_compiler.py', 'runner.py', 'session.py', 'controllers.py',
  'sandbox_controller.py', 'replay_recorder.py', 'receipt.py', 'path_guard.py',
  'manifest.py', 'observer.py', 'evaluator.py', 'renderer.py',
]);

/** The pinned engine; receipts are only reproducible on the pinned version. */
export const EMBODIMENT_ENGINE = Object.freeze({ miniPython: [3, 11], mujoco: '3.3.7' });
const WORKER_CHECK_SCHEMA = 'trylo-embodiment-worker-check/1';

export class EmbodimentRuntimeError extends Error {
  constructor(code, message, detail = {}) {
    super(`${code}: ${message}`);
    this.code = code;
    this.detail = detail;
  }
}

/** Probe answers are pure functions of the bytes on disk; memoise by mtime. */
const probeCache = new Map();
const PROBE_CACHE_LIMIT = 8;

async function runtimeFiles(directory) {
  for (const name of EMBODIMENT_RUNTIME_FILES) {
    const file = path.join(directory, name);
    const stat = await fs.lstat(file).catch(error => {
      if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) throw new EmbodimentRuntimeError('embodiment_assets_missing', `missing ${name}`, { file });
      throw error;
    });
    // lstat: a symlinked module would let the runtime read outside its closure.
    if (!stat.isFile() || stat.size === 0) throw new EmbodimentRuntimeError('embodiment_integrity_failed', `not a regular file: ${name}`, { file });
  }
}

function runWorker(python, directory, args, payload, signal) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(python, ['-I', '-S', '-B', ...args], {
      cwd: directory, windowsHide: true, signal, stdio: ['pipe', 'pipe', 'pipe'],
    });
    const out = [];
    const err = [];
    child.stdout.on('data', chunk => out.push(chunk));
    child.stderr.on('data', chunk => err.push(chunk));
    child.once('error', error => {
      if (error.name === 'AbortError') reject(error);
      else reject(new EmbodimentRuntimeError('embodiment_launcher_failed', error.message, { cause: error.code ?? error.name }));
    });
    child.stdin.on('error', () => {});
    // A launcher that dies during DLL init breaks this pipe too; the exit code
    // is what names the defect, so a write failure waits for `close`.
    child.once('close', code => {
      if (code !== 0) {
        return reject(new EmbodimentRuntimeError('embodiment_launcher_failed', `worker exited ${code}`, {
          status: typeof code === 'number' ? statusWord(code) : null,
          stderr: err.join('').slice(-2048),
        }));
      }
      try {
        resolve(JSON.parse(out.join('')));
      } catch {
        reject(new EmbodimentRuntimeError('embodiment_invalid_response', 'worker did not return JSON', { stdout: out.join('').slice(-2048) }));
      }
    });
    child.stdin.end(payload ?? '');
  });
}

/** Read one `--check` report and bind it to the directory it was launched from. */
export async function probeEmbodimentWorker(python, directory, signal) {
  const entry = path.join(directory, 'worker.py');
  const payload = await runWorker(python, directory, [entry, '--check'], '', signal);
  if (payload?.schema !== WORKER_CHECK_SCHEMA) throw new EmbodimentRuntimeError('embodiment_contract_drift', 'unexpected worker schema', { schema: payload?.schema });
  if (payload.ok !== true) {
    throw new EmbodimentRuntimeError('embodiment_engine_unavailable', 'worker reports unavailable core modules', { error: payload.error });
  }

  const version = String(payload.python?.version ?? '');
  const [major, minor] = version.split('.').map(Number);
  if (major !== EMBODIMENT_ENGINE.miniPython[0] || minor < EMBODIMENT_ENGINE.miniPython[1]) {
    throw new EmbodimentRuntimeError('embodiment_engine_version_mismatch', `Python ${version} is older than 3.11`, { python: version });
  }
  const mujoco = String(payload.engine?.mujoco ?? '');
  if (mujoco !== EMBODIMENT_ENGINE.mujoco) {
    throw new EmbodimentRuntimeError('embodiment_engine_version_mismatch', `MuJoCo ${mujoco}, expected ${EMBODIMENT_ENGINE.mujoco}`, { mujoco });
  }

  // The probe proves which bytes actually loaded: every core module must come
  // from this directory, so a stray PYTHONPATH copy cannot impersonate it.
  const loaded = payload.modules ?? {};
  const canonical = await fs.realpath(directory);
  for (const key of ['worldCompiler', 'runner', 'session', 'manifest']) {
    const file = await fs.realpath(String(loaded[key] ?? '')).catch(() => '');
    if (!file || path.dirname(file) !== canonical) throw new EmbodimentRuntimeError('embodiment_integrity_failed', `module ${key} loaded from outside the runtime`, { key, file });
  }
  const optional = loaded.optional ?? {};
  for (const name of ['observer', 'evaluator', 'renderer']) {
    if (optional[name] !== true) throw new EmbodimentRuntimeError('embodiment_assets_missing', `optional module ${name} is absent`, { module: name });
  }
  const tools = payload.tools ?? {};
  const degraded = EMBODIMENT_NAMES.filter(name => tools[name] !== 'ready');
  if (degraded.length > 0) throw new EmbodimentRuntimeError('embodiment_contract_drift', `tools not ready: ${degraded.join(', ')}`, { tools });

  return {
    schema: WORKER_CHECK_SCHEMA,
    python: version,
    engine: { mujoco, numpy: String(payload.engine?.numpy ?? '') },
    tools: EMBODIMENT_NAMES.filter(name => tools[name] === 'ready'),
  };
}

/**
 * Resolve the runtime once. `design` is the already-resolved `trylo-body`
 * runtime (no extra process); `resolveDesign` is the same resolver used for
 * Profile health when nothing was resolved yet.
 */
export async function findEmbodimentRuntime(projectRoot, { design, resolveDesign, signal } = {}) {
  signal?.throwIfAborted();
  const designRuntime = design ?? (resolveDesign ? await resolveDesign(projectRoot) : null);
  if (!designRuntime?.entry) throw new EmbodimentRuntimeError('embodiment_engine_unavailable', 'the trylo-body runtime is unavailable');
  if (!designRuntime.simulationPython) {
    throw new EmbodimentRuntimeError('embodiment_interpreter_unavailable',
      designRuntime.simulationError ?? 'TRYLO_SIMULATION_PYTHON is not set', { exitCode: designRuntime.simulationExitCode ?? null });
  }

  // The toolchain ships both runtimes as siblings; derive that one root from
  // the runtime it already resolved rather than discovering a second registry.
  const directory = path.resolve(path.dirname(designRuntime.entry), '..', EMBODIMENT.id);
  await runtimeFiles(directory);

  const python = designRuntime.simulationPython;
  const entry = path.join(directory, 'worker.py');
  const stat = await fs.stat(entry);
  const key = `${python}\0${entry}\0${stat.mtimeMs}`;
  let probe = probeCache.get(key);
  if (!probe) {
    probe = await probeEmbodimentWorker(python, directory, signal);
    if (probeCache.size >= PROBE_CACHE_LIMIT) probeCache.delete(probeCache.keys().next().value);
    probeCache.set(key, probe);
  }
  return { python, entry, directory, engine: probe.engine, pythonVersion: probe.python, tools: probe.tools };
}

export function embodimentRuntimeIdentity() {
  return `${EMBODIMENT.id}@${EMBODIMENT.version}+${EMBODIMENT_ENGINE.mujoco}`;
}

const HEALTH_STATE = Object.freeze({
  embodiment_integrity_failed: 'hash-mismatch',
  embodiment_engine_version_mismatch: 'version-mismatch',
  embodiment_contract_drift: 'condition-missing',
  embodiment_assets_missing: 'condition-missing',
  embodiment_interpreter_unavailable: 'condition-missing',
  embodiment_engine_unavailable: 'condition-missing',
  embodiment_launcher_failed: 'condition-missing',
  embodiment_invalid_response: 'condition-missing',
});

/**
 * Health record for the Profile combiner. `runtime` is returned only when the
 * capability is usable; a degraded state carries the typed reason and detail.
 */
export async function embodimentHealth(resolve, projectRoot, now = Date.now, options = {}) {
  const base = {
    id: EMBODIMENT.id, serverName: EMBODIMENT.serverName, displayName: EMBODIMENT.displayName, version: EMBODIMENT.version,
    classifierId: EMBODIMENT.id, adoption: 'trial', builtIn: true, autoUpdate: false,
    runtimeIdentity: embodimentRuntimeIdentity(), checkedAt: now(), protocol: 'not-checked',
    reportedVersion: null, versionMatches: null, expectedTools: [...EMBODIMENT_NAMES],
  };
  try {
    const runtime = await findEmbodimentRuntime(projectRoot, { ...options, resolveDesign: options.resolveDesign ?? resolve });
    return { runtime, health: { ...base, state: 'installed', available: true, expectedTools: runtime.tools,
      detail: `MuJoCo ${runtime.engine.mujoco} · Python ${runtime.pythonVersion}` } };
  } catch (error) {
    const code = error?.code ?? 'embodiment_engine_unavailable';
    const detail = error?.detail && Object.keys(error.detail).length > 0 ? ` ${JSON.stringify(error.detail).slice(0, 240)}` : '';
    return { health: { ...base, state: HEALTH_STATE[code] ?? 'condition-missing', available: false,
      reasonCode: code, detail: `${error?.message ?? code}${detail}` } };
  }
}

/** One-shot worker call: one JSON request line in, one JSON response line out. */
export function runEmbodimentWorker(python, directory, request, signal) {
  return runWorker(python, directory, [path.join(directory, 'worker.py')], JSON.stringify(request), signal);
}
