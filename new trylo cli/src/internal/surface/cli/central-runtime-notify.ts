import path from "node:path";
import { isRuntimeWake, MAX_RUNTIME_SOURCE_WORKSPACE_ROOTS, runtimeSourceWorkspaceRootsMatchScope,
  type CentralRuntimeWake } from "../../adapters/central-learning-runtime/contracts.js";
import { readRuntimeIntent, readRuntimeLocator, runtimeScopePaths, tryAcquireRuntimeOwner,
  type RuntimeScopePaths } from "../../adapters/central-learning-runtime/files.js";
import { queueRuntimeWake } from "../../adapters/central-learning-runtime/startup-wake.js";
import { requestCentralRuntime } from "../../adapters/central-learning-runtime/transport.js";
import type { CliContext } from "./context.js";
import { tryloHome } from "./session-paths.js";

export type CentralRuntimeSourceNotification = CentralRuntimeWake & { readonly workspaceRoot: string };

export type CentralRuntimeSourceNotificationResult = { readonly ok: true; readonly notified: boolean; readonly queued?: true }
  | { readonly ok: false; readonly reason: string };

export function toolRequestWake(workspaceRoot: string, requestId: string): CentralRuntimeSourceNotification {
  return { workspaceRoot, reason: "tool_native_plan_queued", sourceRefs: [requestId, `plan:${requestId}`] };
}

export function notifyQueuedToolRequest(ctx: CliContext, workspaceRoot: string, requestId: string): Promise<void> {
  return notifyCommittedCentralRuntimeForSource(ctx, toolRequestWake(workspaceRoot, requestId));
}

/** An original source commit wakes the live owner or queues work under its existing intent. */
export async function notifyCentralRuntimeForSource(ctx: Pick<CliContext, "cwd" | "homeDir" | "env">,
  input: CentralRuntimeSourceNotification, signal?: AbortSignal): Promise<CentralRuntimeSourceNotificationResult> {
  const { workspaceRoot, ...wake } = input;
  if (!isRuntimeWake(wake)) return { ok: false, reason: "runtime_wake_invalid" };
  try {
    const paths = runtimeScopePaths(path.resolve(ctx.cwd, tryloHome(ctx.homeDir, ctx.env)), workspaceRoot);
    if (wake.sourceWorkspaceRoots !== undefined && !runtimeSourceWorkspaceRootsMatchScope(wake.sourceWorkspaceRoots, paths.workspaceRoot)) {
      return { ok: false, reason: "runtime_scope_mismatch" };
    }
    const intent = readRuntimeIntent(paths);
    if (!intent.ok) return intent;

    if (intent.value?.enabled !== true || intent.value.recoveryPolicy === "paused") return { ok: true, notified: false };

    const locator = readRuntimeLocator(paths);
    if (!locator.ok) return locator;

    if (locator.value === undefined) return queueOfflineWake(paths, wake, signal);

    const reply = await requestCentralRuntime(locator.value, { operation: "wake", wake }, signal);
    if (reply.ok) return { ok: true, notified: true };

    if (reply.reason === "runtime_transport_unavailable" && !signal?.aborted) {
      // A crashed owner can leave its locator. Deferring under the owner lock
      // is not a second transport request and cannot race a still-live writer.
      const deferred = queueOfflineWake(paths, wake, signal);
      if (deferred.ok && deferred.queued === true) return deferred;
    }

    return reply;
  } catch { return { ok: false, reason: "runtime_source_notify_unavailable" }; }
}

/** Uses the owner lock after a source could not reach its borrowed owner. */
export function queueOfflineWake(paths: RuntimeScopePaths, wake: CentralRuntimeWake, signal?: AbortSignal): CentralRuntimeSourceNotificationResult {
  if (signal?.aborted) return { ok: false, reason: "runtime_source_notify_cancelled" };

  const acquired = tryAcquireRuntimeOwner(paths);
  if (!acquired.ok) return acquired.reason === "runtime_owner_busy" ? { ok: true, notified: false } : acquired;

  try {
    // Re-read under the same lock used by startup, pause and the active owner.
    const current = readRuntimeIntent(paths);
    if (!current.ok) return current;
    if (current.value?.enabled !== true || current.value.recoveryPolicy === "paused") return { ok: true, notified: false };

    const roots = wake.sourceWorkspaceRoots === undefined ? current.value.sourceWorkspaceRoots
      : [...new Set([...(current.value.sourceWorkspaceRoots ?? []), ...wake.sourceWorkspaceRoots])];
    if (roots !== undefined && roots.length > MAX_RUNTIME_SOURCE_WORKSPACE_ROOTS) {
      return { ok: false, reason: "runtime_source_workspace_roots_capacity" };
    }

    const saved = acquired.value.writeIntent({ ...queueRuntimeWake(current.value, wake),
      ...(roots === undefined ? {} : { sourceWorkspaceRoots: roots }) });
    return saved.ok ? { ok: true, notified: false, queued: true } : saved;
  } finally { acquired.value.close(); }
}

/** The source transaction has already committed. A missed hint is reported
 * without undoing that fact or repeating its original native operation. */
export async function notifyCommittedCentralRuntimeForSource(ctx: CliContext,
  input: CentralRuntimeSourceNotification): Promise<void> {
  let reason: string | undefined;

  try {
    const result = await notifyCentralRuntimeForSource(ctx, input);
    if (!result.ok) reason = result.reason;
  } catch { reason = "runtime_source_notify_unavailable"; }

  if (reason !== undefined) {
    try { ctx.stderr(`warning: central_runtime_source_notify:${reason}\n`); }
    catch { /* Diagnostic delivery cannot undo an already committed source or authorize a repeat transaction. */ }
  }
}
