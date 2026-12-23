// Host-side owner of the two things an MCP child cannot own:
//
// 1. The sandbox execution approval. `sandbox_python` runs caller-written
//    Python, so the decision to allow it must be a host record — never a flag
//    the model can set, and never a file inside the user's workspace that
//    another tool could write. One writer (`authorizeSandbox`), one scope
//    (canonical workspace + conversation), one reader (the MCP gate).
// 2. The Desktop preview read and the controlled recompute. Both read
//    `.trylo/out/embodiment` under the workspace control root and answer with
//    frame-bounded projections, because every result travels the Service Host
//    NDJSON channel (2 MiB frames).
//
// Reading is never a trust boundary relaxation: a preview file outside
// `.trylo/out/embodiment/previews` or a manifest that does not parse is a typed
// refusal, and a recompute refuses to execute a sandbox controller without the
// same approval the MCP requires.

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { FRAME_LIMIT } from '../../protocol/frames.mjs';
import { findDesignRuntime } from '../physical-design/runtime.mjs';
import { SANDBOX_CONTROLLER_KIND, EMBODIMENT_OUT_ROOT, CONTROLLER_KINDS, normalizeRoot } from './contract.mjs';
import { findEmbodimentRuntime, runEmbodimentWorker } from './runtime.mjs';

const APPROVAL_SCHEMA = 'trylo-embodiment-sandbox-approval/1';
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const PREVIEWS = `${EMBODIMENT_OUT_ROOT}/previews`;
const RUNS = `${EMBODIMENT_OUT_ROOT}/runs`;
// A quarter of the IPC frame stays free for the envelope and the caller's
// surroundings; the projection is reduced, never silently cut mid-value.
const PREVIEW_BUDGET = Math.floor(FRAME_LIMIT / 4);

const fail = (code, message, detail = {}) => Object.assign(new Error(`${code}: ${message}`), { code, detail });

export function approvalPathFor({ storageRoot, projectRoot, conversationId }) {
  if (!storageRoot || !path.isAbsolute(storageRoot)) throw fail('embodiment_storage_required', 'the Service Host storage root is not configured');
  if (typeof conversationId !== 'string' || !conversationId) throw fail('embodiment_scope_required', 'conversationId is required');
  const digest = crypto.createHash('sha256').update(`${normalizeRoot(projectRoot)}\0${conversationId}`).digest('hex').slice(0, 32);
  return path.join(storageRoot, 'embodiment', 'approvals', `${digest}.json`);
}

async function insideWorkspace(projectRoot, candidate, expectedRoot) {
  const root = await fs.realpath(projectRoot);
  const target = await fs.realpath(candidate).catch(error => {
    if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) throw fail('embodiment_preview_missing', 'the preview file does not exist', { path: candidate });
    throw error;
  });
  const relative = path.relative(path.join(root, expectedRoot), target);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw fail('embodiment_preview_outside_control_root', 'the preview is outside .trylo/out/embodiment', { path: candidate });
  }
  return target;
}

const jsonBytes = value => Buffer.byteLength(JSON.stringify(value));

/** Keep the projection inside the frame budget by degrading deliberately. */
function boundPreview(preview) {
  const full = preview;
  if (jsonBytes(full) <= PREVIEW_BUDGET) return full;
  const withoutRuns = { ...full, runs: [], truncated: true, dropped: ['runReceipts'] };
  if (jsonBytes(withoutRuns) <= PREVIEW_BUDGET) return withoutRuns;
  const withoutMedia = { ...withoutRuns,
    views: full.views.map(view => ({ kind: view.kind, id: view.id, title: view.title, runId: view.runId, compareRunId: view.compareRunId, itemCount: Array.isArray(view.items) ? view.items.length : 0 })),
    bookmarks: [], dropped: ['runReceipts', 'viewDetails'] };
  if (jsonBytes(withoutMedia) <= PREVIEW_BUDGET) return withoutMedia;
  throw fail('embodiment_preview_oversized', 'the preview cannot be reduced within one frame');
}

async function readJson(file, code) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); }
  catch (error) {
    if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) throw fail('embodiment_preview_missing', 'a referenced artifact is missing', { file });
    throw fail(code, 'the artifact is not valid JSON', { file });
  }
}

/**
 * Read one published preview plus the receipts it references. The manifest is
 * already the locked, derived form (`manifest.py` wrote it), so this only
 * projects it for the IPC frame.
 */
export async function readPreview({ projectRoot, previewId }) {
  if (typeof previewId !== 'string' || !IDENTIFIER.test(previewId)) throw fail('embodiment_preview_id_invalid', 'previewId is not an identifier');
  const relative = path.join(projectRoot, PREVIEWS, `${previewId}.json`);
  const file = await insideWorkspace(projectRoot, relative, PREVIEWS);
  const manifest = await readJson(file, 'embodiment_preview_invalid');
  if (manifest?.schema !== 'trylo-embodiment-preview/1') throw fail('embodiment_preview_invalid', 'not a trylo-embodiment-preview/1 manifest');

  // `primaryRunId` is optional in the manifest, so the whole set is filtered:
  // a preview with no primary run is valid and must not crash the read.
  const runIds = [...new Set([manifest.primaryRunId, ...(manifest.views ?? []).flatMap(view =>
    [view.runId, view.compareRunId, ...(view.runIds ?? []), ...(view.boundRunIds ?? [])])].filter(Boolean))];
  const runs = [];
  for (const runId of runIds.slice(0, 16)) {
    if (!IDENTIFIER.test(runId)) continue;
    const directory = path.join(projectRoot, RUNS, runId);
    const summary = { runId, runDir: `${RUNS}/${runId}` };
    try {
      const receipt = await readJson(path.join(directory, 'receipt.json'), 'embodiment_preview_invalid');
      summary.status = receipt.execution?.status;
      summary.simTimeS = receipt.execution?.simTimeS;
      summary.truthLevel = receipt.truthLevel;
      summary.engine = receipt.engine;
      summary.contentId = receipt.contentId;
      summary.evaluation = receipt.evaluation ? { verdict: receipt.evaluation.verdict, summary: receipt.evaluation.summary } : undefined;
      summary.artifacts = (receipt.artifacts ?? []).map(item => ({ name: item.name, path: item.path, sha256: item.sha256, bytes: item.bytes }));
      const replay = await readJson(path.join(directory, 'replay.v1.json'), 'embodiment_preview_invalid');
      summary.frameCount = replay.frameCount;
      summary.sampleHz = replay.sampleHz;
    } catch (error) {
      // A missing or unreadable per-run artifact degrades that run's summary;
      // an unexpected I/O or programming failure still reaches the caller.
      if (!String(error?.code ?? '').startsWith('embodiment_')) throw error;
      summary.error = error.message;
    }
    runs.push(summary);
  }

  return boundPreview({
    schema: manifest.schema, previewId: manifest.previewId, title: manifest.title, subtitle: manifest.subtitle,
    domainTag: manifest.domainTag, layout: manifest.layout, primaryViewId: manifest.primaryViewId,
    primaryRunId: manifest.primaryRunId, truthBadge: manifest.truthBadge, bookmarks: manifest.bookmarks ?? [],
    views: manifest.views, runs, truncated: false,
  });
}

/** Verify the approval record; expiry and scope are part of its meaning. */
async function approvalState({ storageRoot, projectRoot, conversationId, now }) {
  let file;
  try { file = approvalPathFor({ storageRoot, projectRoot, conversationId }); }
  catch (error) { return { authorized: false, reason: error.code, detail: error.message }; }
  let record;
  try { record = JSON.parse(await fs.readFile(file, 'utf8')); }
  catch { return { authorized: false, reason: 'embodiment_sandbox_python_not_authorized' }; }
  if (record?.schema !== APPROVAL_SCHEMA) return { authorized: false, reason: 'embodiment_sandbox_python_not_authorized' };
  if (record.scope?.conversationId !== conversationId || normalizeRoot(record.scope?.projectRoot) !== normalizeRoot(projectRoot)) {
    return { authorized: false, reason: 'embodiment_sandbox_python_approval_scope_mismatch' };
  }
  if (record.expiresAt !== null && record.expiresAt !== undefined && now() > record.expiresAt) {
    return { authorized: false, reason: 'embodiment_sandbox_python_approval_expired' };
  }
  return { authorized: true, expiresAt: record.expiresAt ?? null, issuedAt: record.issuedAt ?? null };
}

export function createEmbodimentService({ storageRoot, resolveRuntime, emit = () => {}, now = Date.now, log = null } = {}) {
  const reruns = new Map();
  // The isolated MuJoCo interpreter is the one `trylo-body` resolves; the
  // service only adds its own module and engine checks on top.
  const runtimeResolver = resolveRuntime
    ?? ((projectRoot, options = {}) => findEmbodimentRuntime(projectRoot, { ...options, resolveDesign: findDesignRuntime }));

  async function runtimeFor(projectRoot) {
    return runtimeResolver(projectRoot, {});
  }

  return {
    /** Explicit host approval for sandbox execution in one conversation. */
    async authorizeSandbox({ projectRoot, conversationId, ttlMs } = {}) {
      const file = approvalPathFor({ storageRoot, projectRoot, conversationId });
      const issuedAt = now();
      if (ttlMs !== undefined && ttlMs !== null && typeof ttlMs !== 'number') {
        throw fail('embodiment_sandbox_python_approval_invalid', 'ttlMs must be a number of milliseconds or omitted');
      }
      const expiresAt = ttlMs === undefined || ttlMs === null ? null : issuedAt + ttlMs;
      if (expiresAt !== null && (!Number.isFinite(expiresAt) || expiresAt <= issuedAt)) {
        throw fail('embodiment_sandbox_python_approval_invalid', 'ttlMs must be a positive number of milliseconds');
      }
      const record = { schema: APPROVAL_SCHEMA,
        scope: { projectRoot: normalizeRoot(projectRoot), conversationId }, issuedAt, expiresAt,
        token: crypto.randomBytes(24).toString('hex') };
      await fs.mkdir(path.dirname(file), { recursive: true });
      const temporary = `${file}.${crypto.randomBytes(6).toString('hex')}.tmp`;
      await fs.writeFile(temporary, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
      await fs.rename(temporary, file);
      emit('tooling.embodimentSandboxApproval', { conversationId, scope: 'conversation', issuedAt, expiresAt });
      return { ok: true, authorized: true, issuedAt, expiresAt };
    },

    async revokeSandbox({ projectRoot, conversationId } = {}) {
      const file = approvalPathFor({ storageRoot, projectRoot, conversationId });
      await fs.rm(file, { force: true });
      emit('tooling.embodimentSandboxRevoked', { conversationId });
      return { ok: true, authorized: false };
    },

    async sandboxStatus({ projectRoot, conversationId } = {}) {
      return approvalState({ storageRoot, projectRoot, conversationId, now });
    },

    /** Bounded preview projection for the Desktop renderer. */
    readPreview,

    /**
     * Recompute one recorded run from its own artifacts. Returns immediately
     * with a request id; the outcome arrives as `tooling.embodimentRerun`, so a
     * long simulation never holds the IPC call open.
     */
    async rerun({ projectRoot, conversationId, runId, durationS, sampleHz, overrides, perturbations } = {}) {
      if (typeof runId !== 'string' || !IDENTIFIER.test(runId)) throw fail('embodiment_rerun_run_invalid', 'runId is not an identifier');
      const directory = await insideWorkspace(projectRoot, path.join(projectRoot, RUNS, runId), RUNS);
      const receipt = await readJson(path.join(directory, 'receipt.json'), 'embodiment_rerun_source_invalid');
      const controllerPayload = await readJson(path.join(directory, 'controller.json'), 'embodiment_rerun_source_invalid');
      // A run recorded without a replay still has a duration; the sample rate
      // then falls back to the runner's default.
      const replay = await readJson(path.join(directory, 'replay.v1.json'), 'embodiment_rerun_source_invalid').catch(error => {
        if (String(error?.code ?? '').startsWith('embodiment_')) return {};
        throw error;
      });

      // Two shapes on disk: a plain run writes `{kind, spec}`; a finalized
      // session writes the same pair under `controller` with its own schema.
      const controller = controllerPayload?.controller ?? controllerPayload;
      if (!controller || !CONTROLLER_KINDS.includes(controller.kind)) throw fail('embodiment_rerun_source_invalid', 'the recorded controller is not replayable');
      // Recomputing a sandbox controller executes caller Python again, so the
      // same host approval the MCP needs is required here.
      let allowSandbox = false;
      if (controller.kind === SANDBOX_CONTROLLER_KIND) {
        const state = await approvalState({ storageRoot, projectRoot, conversationId, now });
        if (!state.authorized) throw fail(state.reason, 'rerunning sandbox_python needs host approval for this conversation');
        allowSandbox = true;
      }

      const duration = durationS ?? receipt.execution?.simTimeS;
      if (!Number.isFinite(duration) || duration <= 0) throw fail('embodiment_rerun_source_invalid', 'the receipt has no usable duration');
      const rate = sampleHz ?? replay.sampleHz;
      const request = { op: 'embodiment_run_simulation', params: {
        workspace_dir: projectRoot,
        mjcf_path: `${RUNS}/${runId}/model.mjcf`,
        duration_s: duration,
        ...(Number.isFinite(rate) && rate > 0 ? { sample_hz: rate } : {}),
        controller: { kind: controller.kind, spec: controller.spec ?? {} },
        ...(overrides ? { overrides } : {}),
        ...(perturbations ? { perturbations } : {}),
        allow_sandbox_python: allowSandbox,
      } };

      const runtime = await runtimeFor(projectRoot);
      const controllerAbort = new AbortController();
      const requestId = crypto.randomUUID();
      reruns.set(requestId, { projectRoot, conversationId, runId, controller: controllerAbort });
      const startedAt = now();
      void (async () => {
        try {
          const response = await runEmbodimentWorker(runtime.python, path.dirname(runtime.entry), request, controllerAbort.signal);
          if (!response?.ok) throw fail(response?.error?.code ?? 'embodiment_rerun_failed', response?.error?.message ?? 'the worker refused the recompute');
          const result = response.result ?? {};
          const fresh = result.receipt ?? {};
          // The replay index embeds the run id, so `contentId` can never match a
          // recompute that lands in a new directory. What must match is the
          // simulation itself: model, scene, controller and the recorded frames.
          const reproduced = ['sceneSha256', 'mjcfSha256', 'controllerSha256', 'replayBinSha256']
            .every(field => fresh.digests?.[field] === receipt.digests?.[field]);
          emit('tooling.embodimentRerun', {
            requestId, conversationId, sourceRunId: runId, runId: result.runId,
            status: result.status, contentId: fresh.contentId ?? null,
            expectedContentId: receipt.contentId ?? null,
            contentIdMatch: fresh.contentId === receipt.contentId,
            reproduced,
            simTimeS: result.simTimeS, frameCount: result.frameCount, durationMs: now() - startedAt,
          });
        } catch (error) {
          emit('tooling.embodimentRerun', { requestId, conversationId, sourceRunId: runId,
            error: error?.code ?? 'embodiment_rerun_failed', detail: String(error?.message ?? error) });
        } finally { reruns.delete(requestId); }
      })();
      return { ok: true, requestId, sourceRunId: runId, durationS: duration };
    },

    async cancelRerun({ requestId } = {}) {
      const entry = reruns.get(requestId);
      if (!entry) return { ok: false, cancelled: false };
      reruns.delete(requestId);
      entry.controller.abort();
      emit('tooling.embodimentRerun', { requestId, conversationId: entry.conversationId, sourceRunId: entry.runId, cancelled: true });
      return { ok: true, cancelled: true };
    },

    async dispose() {
      for (const [requestId, entry] of reruns) {
        entry.controller.abort();
        emit('tooling.embodimentRerun', { requestId, conversationId: entry.conversationId, sourceRunId: entry.runId, cancelled: true });
      }
      reruns.clear();
      if (log) log('embodiment: disposed');
    },
  };
}
