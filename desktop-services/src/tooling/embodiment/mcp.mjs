// Thin MCP transport for the embodied tool set.
//
// Three boundaries this module owns, and nothing else:
//
// 1. Arguments are validated against the one schema owner (`contract.mjs`) and
//    worker params are built field by field. The model can therefore never
//    smuggle `workspace_dir`, `run_dir` or `allow_sandbox_python` into a call.
// 2. Observation results are returned as native MCP image content blocks. The
//    text/structured copies carry the metadata with the base64 removed, so the
//    model sees the pixels once instead of megabytes of duplicated text.
// 3. `sandbox_python` runs caller-written Python. It executes only when the
//    host's approval record for this workspace and conversation verifies; a
//    missing, stale or foreign approval is a typed refusal the model can read.
//
// Cancellation stops the process that is actually working: one-shot tools own
// their child, and a cancelled session call stops the session worker (its
// in-memory sessions are reported lost rather than silently replayed).

import readline from 'node:readline';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { serveStdioTools } from '../stdio-tools.mjs';
import { EMBODIMENT, EMBODIMENT_TOOLS, normalizeRoot, sandboxControllerOf, validateToolInput } from './contract.mjs';
import { runEmbodimentWorker } from './runtime.mjs';

const APPROVAL_SCHEMA = 'trylo-embodiment-sandbox-approval/1';
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const SESSION_STOPPED = 'embodiment_session_worker_stopped';

const pick = (input, keys) => Object.fromEntries(keys.filter(key => input[key] !== undefined).map(key => [key, input[key]]));

/** `record` is public snake_case; the runner reads its native camelCase keys. */
function runnerRecord(record) {
  if (!record) return undefined;
  const mapped = pick(record, ['contacts', 'render_keyframes']);
  if (record.joint_state !== undefined) mapped.jointState = record.joint_state;
  if (record.sample_hz !== undefined) mapped.sampleHz = record.sample_hz;
  return mapped;
}

/** Explicit worker params per tool. Never spread the model's object. */
function workerRequest(name, input, { projectRoot, sandboxApproved }) {
  switch (name) {
    case 'embodiment_compile_world':
      return { op: name, params: { workspace_dir: projectRoot, ...pick(input, ['mjcf_path', 'mjcf_xml', 'asset_dirs', 'overrides']) } };
    case 'embodiment_run_simulation':
      return { op: name, params: {
        workspace_dir: projectRoot,
        ...pick(input, ['mjcf_path', 'mjcf_xml', 'asset_dirs', 'overrides', 'duration_s', 'sample_hz', 'keyframe', 'initial_state', 'parent_run_id', 'perturbations']),
        ...(input.controller ? { controller: { kind: input.controller.kind, spec: input.controller.spec ?? {} } } : {}),
        ...(input.record ? { record: runnerRecord(input.record) } : {}),
        allow_sandbox_python: Boolean(sandboxApproved),
      } };
    case 'embodiment_observe':
      return { op: name, params: { workspace_dir: projectRoot, ...pick(input, ['run_id', 'query', 'failure_window']) } };
    case 'embodiment_evaluate':
      return { op: name, params: { workspace_dir: projectRoot, ...pick(input, ['run_id', 'objective', 'write']) } };
    case 'embodiment_session':
      return { op: name, params: sessionRequest(input, projectRoot, sandboxApproved) };
    case 'embodiment_render_media':
      return { op: name, params: { workspace_dir: projectRoot, ...pick(input, ['run_id', 'request']) } };
    case 'embodiment_publish_preview':
      return { op: name, params: { workspace_dir: projectRoot, manifest: input.manifest, ...pick(input, ['write']) } };
    default:
      throw new Error(`embodiment_unknown_tool: ${name}`);
  }
}

function sessionRequest(input, projectRoot, sandboxApproved) {
  const { operation } = input;
  const base = { operation, workspace_dir: projectRoot };
  switch (operation) {
    case 'create':
      return { ...base,
        ...pick(input, ['mjcf_path', 'mjcf_xml', 'asset_dirs', 'keyframe', 'sample_hz', 'record_trace', 'contact_limit', 'joint_state']),
        ...(input.overrides ? { hidden_overrides: input.overrides } : {}),
        ...(input.controller ? { controller: { kind: input.controller.kind, spec: input.controller.spec ?? {} } } : {}),
        allow_sandbox_python: Boolean(sandboxApproved) };
    case 'step':
      return { ...base, ...pick(input, ['session_id', 'duration_s', 'ctrl']),
        ...(input.controller ? { controller: { kind: input.controller.kind, spec: input.controller.spec ?? {} } } : {}) };
    case 'observe':
      return { ...base, ...pick(input, ['session_id', 'channels', 'render']) };
    case 'perturb':
      return { ...base, ...pick(input, ['session_id', 'body', 'force_n', 'torque_nm', 'duration_s']) };
    case 'fork':
      return { ...base, ...pick(input, ['session_id', 'new_session_id', 'run_id']),
        ...(input.controller ? { controller: { kind: input.controller.kind, spec: input.controller.spec ?? {} } } : {}) };
    case 'close':
      return { ...base, ...pick(input, ['session_id', 'finalize_run']) };
    case 'cancel':
    case 'state_digest':
      return { ...base, session_id: input.session_id };
    case 'list':
      return base;
    default:
      throw new Error(`embodiment_unknown_session_operation: ${operation}`);
  }
}

/** Move every inline base64 payload into an MCP image block, once. */
export function splitImageContent(result) {
  const view = structuredClone(result);
  const blocks = [];
  const adopt = image => {
    if (!image || typeof image !== 'object') return;
    const data = typeof image.data === 'string' ? image.data : typeof image.dataBase64 === 'string' ? image.dataBase64 : null;
    if (!data || !BASE64.test(data)) return;
    blocks.push({ type: 'image', data, mimeType: image.mimeType === 'image/png' ? 'image/png' : 'image/jpeg' });
    delete image.data;
    delete image.dataBase64;
    image.inline = true;
  };
  for (const image of Array.isArray(view?.images) ? view.images : []) adopt(image);
  for (const image of Array.isArray(view?.render?.images) ? view.render.images : []) adopt(image);
  return { view, blocks };
}

/** Verify the host's approval record for exactly this workspace and conversation. */
async function sandboxApproval({ approvalFile, canonicalRoot, conversationId, now }) {
  if (!approvalFile || !canonicalRoot) return { approved: false, reason: 'embodiment_sandbox_python_not_authorized' };
  let record;
  try { record = JSON.parse(await fs.readFile(approvalFile, 'utf8')); }
  catch { return { approved: false, reason: 'embodiment_sandbox_python_not_authorized' }; }
  if (record?.schema !== APPROVAL_SCHEMA) return { approved: false, reason: 'embodiment_sandbox_python_not_authorized' };
  if (record.scope?.conversationId !== conversationId) return { approved: false, reason: 'embodiment_sandbox_python_approval_scope_mismatch' };
  if (typeof record.scope?.projectRoot !== 'string' || normalizeRoot(record.scope.projectRoot) !== normalizeRoot(canonicalRoot)) {
    return { approved: false, reason: 'embodiment_sandbox_python_approval_scope_mismatch' };
  }
  if (record.expiresAt !== null && record.expiresAt !== undefined) {
    if (!Number.isFinite(record.expiresAt) || now() > record.expiresAt) return { approved: false, reason: 'embodiment_sandbox_python_approval_expired' };
  }
  return { approved: true };
}

const refusal = (reason) => Object.assign(new Error(
  `${reason}: sandbox_python runs caller-written Python, which this run has no host approval for. `
  + 'Ask the user to approve sandbox execution for this conversation and retry, or use a declarative controller (trajectory, pd_law, state_machine).'),
  { code: reason });

/**
 * The session worker stays alive between calls so sessions, forks and their
 * replay recorders survive. One process, serialized calls, one response line.
 */
function createSessionWorker({ python, entry }) {
  let child = null;
  let waiter = null;
  let serial = 0;
  let tail = Promise.resolve();

  function start() {
    if (child) return child;
    const worker = spawn(python, ['-I', '-S', '-B', entry], {
      cwd: path.dirname(entry), windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    });
    const reader = readline.createInterface({ input: worker.stdout, crlfDelay: Infinity });
    reader.on('line', line => {
      if (!waiter) return;
      let response;
      try { response = JSON.parse(line); }
      catch { return fail(new Error('embodiment_invalid_response: session worker returned a non-JSON line')); }
      const current = waiter;
      waiter = null;
      current.settle(response);
    });
    worker.once('close', () => {
      // A replaced worker must not clobber its successor: after a cancel the
      // next call has already spawned a fresh child, and this late close must
      // stay silent about it.
      if (child !== worker) return;
      child = null;
      fail(new Error(`${SESSION_STOPPED}: the session worker stopped; live sessions are gone`));
    });
    worker.stdin.on('error', () => {});
    child = worker;
    return worker;
  }

  function fail(error) {
    const current = waiter;
    waiter = null;
    current?.reject(error);
  }

  function call(request, signal) {
    const run = async () => {
      signal?.throwIfAborted();
      const worker = start();
      const id = ++serial;
      const line = `${JSON.stringify({ ...request, id })}\n`;
      return new Promise((resolve, reject) => {
        const onAbort = () => {
          waiter = null;
          // The worker is blocked on this one request; a kill is the only
          // honest cancel. Its in-memory sessions are reported as lost.
          kill();
          reject(Object.assign(new Error('embodiment_cancelled: session call cancelled'), { code: 'embodiment_cancelled' }));
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        waiter = {
          id,
          settle: response => {
            signal?.removeEventListener('abort', onAbort);
            if (response?.id !== id) reject(new Error('embodiment_invalid_response: session response id mismatch'));
            else resolve(response);
          },
          reject: error => { signal?.removeEventListener('abort', onAbort); reject(error); },
        };
        worker.stdin.write(line);
      });
    };
    const queued = tail.then(run, run);
    tail = queued.then(() => {}, () => {});
    return queued;
  }

  function kill() {
    const worker = child;
    child = null;
    try { worker?.stdin.write(`${JSON.stringify({ op: 'shutdown' })}\n`); } catch { /* pipe already closed */ }
    worker?.kill();
  }

  return { call, kill };
}

export async function runEmbodimentMcp({ python, entry, projectRoot, conversationId, approvalFile, stdin, stdout, now = Date.now }) {
  if (!python || !entry || !path.isAbsolute(python) || !path.isAbsolute(entry)) throw new Error('embodiment_runtime_required');
  if (!projectRoot || !conversationId) throw new Error('embodiment_scope_required');

  const canonicalRoot = await fs.realpath(projectRoot);
  const directory = path.dirname(entry);
  const sessions = createSessionWorker({ python, entry });
  const cleanup = () => sessions.kill();
  process.once('exit', cleanup);
  stdin?.once?.('close', cleanup);

  const server = serveStdioTools({
    name: EMBODIMENT.serverName, version: EMBODIMENT.version, tools: EMBODIMENT_TOOLS, errorPrefix: 'embodiment', stdin, stdout,
    async call(tool, rawInput, signal) {
      signal?.throwIfAborted();
      const input = validateToolInput(tool.name, rawInput);

      const sandbox = sandboxControllerOf(tool.name, input);
      if (sandbox) {
        const approval = await sandboxApproval({ approvalFile, canonicalRoot, conversationId, now });
        if (!approval.approved) throw refusal(approval.reason);
      }

      const request = workerRequest(tool.name, input, { projectRoot: canonicalRoot, sandboxApproved: Boolean(sandbox) });
      const response = tool.name === 'embodiment_session'
        ? await sessions.call(request, signal)
        : await runEmbodimentWorker(python, directory, request, signal);

      if (!response?.ok) {
        const error = response?.error ?? {};
        const detail = error.detail && Object.keys(error.detail).length > 0 ? ` ${JSON.stringify(error.detail)}` : '';
        throw new Error(`${error.code ?? 'embodiment_worker_failed'}: ${error.message ?? 'worker refused the call'}${detail}`);
      }

      const { view, blocks } = splitImageContent(response.result ?? {});
      return {
        content: [{ type: 'text', text: JSON.stringify(view) }, ...blocks],
        structuredContent: view,
      };
    },
  });

  return { ...server, stop() { process.removeListener('exit', cleanup); cleanup(); server.stop(); } };
}
