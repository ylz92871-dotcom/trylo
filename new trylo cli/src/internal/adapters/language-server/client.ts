/**
 * The one module allowed to know a language server exists as a process.
 *
 * Everything upstream — the tools, the loop, the journal — speaks the
 * `LanguageServerPort` contract in `ports/language-server.ts`. This file and its
 * siblings are the only place `vscode-*` types appear, and they convert at the
 * boundary. That containment is not tidiness: it is what makes the transport
 * replaceable and a stored result stable when the protocol package changes.
 *
 * Reused from the legacy CLI's `services/lsp/` (LSPClient / LSPServerInstance /
 * LSPServerManager, ~2 400 lines). What was kept is the mechanical shape —
 * spawn, stdio framing, initialize handshake, capability bookkeeping, shutdown.
 * What was dropped is everything that made it a second runtime: the legacy global
 * config singleton, its logger, its own permission path, and its restart policy.
 * Those are now the caller's to inject, because permission has exactly one owner
 * in Trylo and a language server that quietly started itself would be a second.
 *
 * Two facts about the current dependency versions shape this file, both found by
 * probe rather than by reading the legacy source:
 *   - the entry is `vscode-jsonrpc/node`, not `vscode-jsonrpc/node.js`; 9.x
 *     dropped the `.js` subpath from its exports map;
 *   - `connection.listen()` must happen before any request, or the first
 *     `sendRequest` throws `Call listen() first.`
 */

import { type ChildProcess } from "child_process";
import { spawnOwnedProcess } from "../process-session/owned-process.js";
import { terminateProcessTree } from "../process-session/process-tree.js";
import { createMessageConnection, type MessageConnection, StreamMessageReader, StreamMessageWriter } from "vscode-jsonrpc/node";
import type {
  LanguageServerPort,
  LspDocument,
  LspFailure,
  LspLimits,
  LspLocation,
  LspQuery,
  LspQueryResult,
  LspServerCapabilities,
  LspServerSpec,
} from "../../ports/language-server.js";
import { DEFAULT_LSP_LIMITS } from "../../ports/language-server.js";
import { createBoundedStdout, isLimitError } from "./lsp-limits.js";
import { mapLspError, type RequestSender } from "./lsp-request.js";
import { runOperation, serverSupports, toCancellationToken } from "./lsp-operations.js";
import { toCapabilities } from "./lsp-capabilities.js";
import { pathToUri, uriToPath } from "./lsp-uri.js";
import { withDeadline } from "./lsp-deadline.js";
import { ConnectionSlots } from "./lsp-slots.js";
import { DocumentSynchroniser } from "./lsp-documents.js";
import { handshake, sendNotification, type LspPreloadDocument } from "./lsp-handshake.js";
import { describe } from "./lsp-failure-text.js";
import { LspRestart, type LspRestartOptions } from "./lsp-restart.js";

/**
 * Dependencies injected so this module has no hidden owner of its own.
 *
 * `hostEnv` is here because of the gate, and the gate is right: `process.env` in
 * this file would be a second, invisible source of the environment, and the
 * ambient scan exists to stop exactly that. The caller passes the environment it
 * already holds, which also makes "what does a language server inherit?"
 * answerable instead of assumed.
 */
export type LspProcessDeps = {
  /** Ask the permission layer whether a program may be started. */
  authorize(command: string, args: ReadonlyArray<string>): Promise<LspFailure | { readonly ok: true }>;
  /**
   * The environment a language server inherits, before `spec.env` is layered on
   * top. Required rather than defaulted to `process.env`: a default would put
   * the ambient read back, only one indirection away.
   */
  hostEnv: Readonly<Record<string, string | undefined>>;
  /** Surface for structured logs. No console, no legacy logger. */
  log(event: LspLogEvent): void;
};

export type LspLogEvent = {
  readonly serverName: string;
  readonly phase: "starting" | "initialized" | "ready" | "exited" | "closed" | "refused" | "timeout" | "reconnecting" | "degraded";
  readonly detail?: string;
};

export type CreateLanguageServerOptions = {
  readonly spec: LspServerSpec;
  readonly limits?: LspLimits;
  readonly deps: LspProcessDeps;
  /**
   * Open documents handed over on `textDocument/didOpen` before the first query.
   * A server cannot resolve a position in a file it was never told about, which
   * is the usual cause of an "answered, but empty" hover.
   */
  readonly preloadDocuments?: ReadonlyArray<LspPreloadDocument>;
  /**
   * How long `close()` and idle expiry wait for a server to leave on its own
   * after `shutdown`/`exit` before killing it. A server that ignores the exit
   * notification must not become a zombie: the process belongs to this
   * connection, and the connection is ending either way.
   */
  readonly stopGraceMs?: number;
  readonly restart?: LspRestartOptions;
};

export type { LspPreloadDocument };

/**
 * Lifecycle, stated once. Every transition lists what it may assume, because
 * the failure this file exists to prevent is a request answered against a server
 * that has already gone away.
 *
 *   stopped --start--> starting --> ready --> closing --> stopped
 *      ^                   |          |           |
 *      +------- failed <---+          +-----------+   (exited, any crash)
 */
export type LspConnectionState = "stopped" | "starting" | "ready" | "closing";

export function createLanguageServer(options: CreateLanguageServerOptions): LanguageServerPort {
  const limits = options.limits ?? DEFAULT_LSP_LIMITS;
  const { spec } = options;
  // Guards concurrency and shutdown races. One mutable owner, not scattered booleans.
  const slots = new ConnectionSlots();

  let state: LspConnectionState = "stopped";
  let connection: MessageConnection | undefined;
  let child: ChildProcess | undefined;
  let capabilities: LspServerCapabilities | undefined;
  let startPromise: Promise<LspFailure | { ok: true }> | undefined;
  const lifetime = new AbortController();
  const restart = new LspRestart(options.restart);
  let closePromise: Promise<void> | undefined;
  let cleanup: Promise<void> = Promise.resolve();
  let recovery: Promise<void> | undefined;
  const stopGraceMs = options.stopGraceMs ?? 2000;
  // Owns the didOpen/didChange choice and the version history behind it.
  let documents = new DocumentSynchroniser(spec.workspaceRoot);
  const openedDocuments = new Map<string, LspDocument | LspPreloadDocument>(
    (options.preloadDocuments ?? []).map(doc => [pathToUri(doc.path, spec.workspaceRoot), doc]),
  );

  function fail(code: LspFailure["code"], message: string): LspFailure {
    return { ok: false, code, message };
  }

  function exited(detail: string): Error {
    const error = new Error(`language server exited: ${detail}`);
    error.name = "LspServerExited";
    return error;
  }

  /** Only the generation that owns proc can settle its requests and close its pipes. */
  function disconnect(proc: ChildProcess, detail: string): void {
    if (proc !== child) return;
    const wasActive = state === "ready" || state === "starting";
    const open = connection;
    connection = undefined;
    child = undefined;
    capabilities = undefined;
    state = lifetime.signal.aborted ? "closing" : "stopped";
    slots.settleAllPending(exited(detail));

    try {
      open?.dispose();
    } catch (error) {
      options.deps.log({ serverName: spec.serverName, phase: "closed", detail: describe(error) });
    }

    cleanup = reap(proc);
    if (lifetime.signal.aborted) return;
    restart.failed();
    options.deps.log({ serverName: spec.serverName, phase: "exited", detail });
    if (wasActive && recovery === undefined) {
      recovery = recover().finally(() => { recovery = undefined; });
    }
  }

  async function reap(proc: ChildProcess): Promise<void> {
    try {
      const stopped = await terminateProcessTree(proc, undefined, { includeExitedGroup: true });
      if (!stopped.ok) options.deps.log({ serverName: spec.serverName, phase: "closed", detail: stopped.message });
      await waitForExit(proc, stopGraceMs);
    } catch (error) {
      options.deps.log({ serverName: spec.serverName, phase: "closed", detail: describe(error) });
    } finally {
      proc.stdin?.destroy();
      proc.stdout?.destroy();
      proc.stderr?.destroy();
    }
  }

  async function recover(): Promise<void> {
    // A startup crash can arrive before that generation's promise has cleared.
    // Retrying that same promise would stop recovery without launching a replacement.
    await startPromise;
    while (!lifetime.signal.aborted && restart.cooldownMs === 0) {
      options.deps.log({ serverName: spec.serverName, phase: "reconnecting" });
      const failuresBefore = restart.consecutiveFailures;
      const started = await start();
      if (started.ok && state === "ready") return;
      // A refusal at the authorization boundary cannot trigger a restart loop.
      if (restart.consecutiveFailures <= failuresBefore) return;
    }
    if (!lifetime.signal.aborted) options.deps.log({ serverName: spec.serverName, phase: "degraded", detail: "restart cooldown" });
  }

  function start(): Promise<LspFailure | { ok: true }> {
    if (lifetime.signal.aborted) return Promise.resolve(fail("lsp_server_exited", "language server connection is closed"));
    if (state === "ready") return Promise.resolve({ ok: true });
    if (startPromise !== undefined) return startPromise;

    if (restart.cooldownMs > 0) {
      return Promise.resolve(fail("lsp_start_failed", `language server restart cooling down for ${restart.cooldownMs} ms`));
    }

    state = "starting";
    startPromise = startGeneration().finally(() => { startPromise = undefined; });
    return startPromise;
  }

  async function startGeneration(): Promise<LspFailure | { ok: true }> {
    await cleanup;
    try {
      await restart.awaitRetry(lifetime.signal);
      const permitted = await options.deps.authorize(spec.command, spec.args);
      if (!permitted.ok) {
        options.deps.log({ serverName: spec.serverName, phase: "refused", detail: permitted.code });
        return permitted;
      }
      if (lifetime.signal.aborted) return fail("lsp_cancelled", "language server owner closed during startup");
    } catch (error) {
      if (lifetime.signal.aborted) return fail("lsp_cancelled", "language server owner closed during startup");
      options.deps.log({ serverName: spec.serverName, phase: "refused", detail: describe(error) });
      return fail("lsp_start_denied", "language server authorization failed");
    } finally {
      if (child === undefined && state === "starting") state = "stopped";
    }

    state = "starting";
    try {
      return await launch();
    } catch (error) {
      if (child !== undefined) disconnect(child, describe(error));
      else if (state === "starting") {
        state = "stopped";
        restart.failed();
      }
      return mapLspError(error, `start ${spec.serverName}`);
    }
  }

  async function launch(): Promise<LspFailure | { ok: true }> {
    options.deps.log({ serverName: spec.serverName, phase: "starting", detail: spec.command });
    const spawned = spawnOwnedProcess(spec.command, spec.args, {
      cwd: spec.workspaceRoot,
      // The server inherits the host environment plus whatever its own config
      // adds. A server that found no PATH would fail with ENOENT and blame the
      // user's installation, so the base layer is not optional.
      env: { ...options.deps.hostEnv, ...spec.env },
      stdio: ["pipe", "pipe", "pipe"],
      // A language server must never inherit a TTY and then sit on it.
      windowsHide: true,
    });

    child = spawned;

    spawned.on("error", error => disconnect(spawned, describe(error)));
    spawned.once("exit", (code, signal) => disconnect(spawned, `exit=${String(code)} signal=${String(signal)}`));
    // stderr of a language server is diagnostic output, not a protocol channel.
    // Draining it is required: an unread pipe fills and blocks the server.
    spawned.stderr?.resume();

    if (spawned.stdout === null || spawned.stdin === null) {
      disconnect(spawned, "no stdio pipes");
      return fail("lsp_unsupported_transport", `language server ${spec.serverName} exposed no stdio pipes`);
    }

    // Bounded before framed: a message that declares more than the cap is
    // refused before its body is allocated, not after the reader parsed it.
    const open = createMessageConnection(
      new StreamMessageReader(createBoundedStdout(spawned.stdout, limits.maxMessageBytes)),
      new StreamMessageWriter(spawned.stdin),
    );

    connection = open;

    // Registering crash handling before listen(): a server that dies during
    // initialize must still settle whatever we have already asked of it.
    // A size refusal settles pending callers as over-limit first: teardown's
    // own exit settlement then finds nothing left and stays silent.
    open.onError((event) => {
      if (child !== spawned || lifetime.signal.aborted) return;
      const error = event[0];
      if (isLimitError(error)) slots.settleAllPending(error);
      disconnect(spawned, "connection error");
    });
    open.onClose(() => {
      if (!lifetime.signal.aborted) disconnect(spawned, "connection closed");
    });
    // 9.x requires listen() before any request; see the header note.
    open.listen();

    const initialize = await handshake(open, spec, limits.requestTimeoutMs, detail => disconnect(spawned, detail));
    if (!initialize.ok) {
      disconnect(spawned, "initialize failed");
      return initialize;
    }
    if (child !== spawned || lifetime.signal.aborted) return mapLspError(exited("during initialize"), spec.serverName);

    capabilities = toCapabilities(initialize.value.capabilities);
    documents = new DocumentSynchroniser(spec.workspaceRoot);
    await withDeadline(synchronize(open, documents), limits.requestTimeoutMs, () => disconnect(spawned, "document replay timed out"));
    if (child !== spawned || lifetime.signal.aborted) return mapLspError(exited("during document replay"), spec.serverName);

    state = "ready";
    options.deps.log({ serverName: spec.serverName, phase: "initialized" });

    return { ok: true };
  }

  async function synchronize(open: MessageConnection, synchroniser: DocumentSynchroniser): Promise<void> {
    await sendNotification(open, "initialized", {});
    for (const doc of openedDocuments.values()) {
      const result = await synchroniser.push(open, doc);
      if (!result.ok) throw exited(result.message);
    }
  }

  async function stopServer(): Promise<void> {
    const proc = child;
    const open = connection;
    const wasReady = state === "ready";
    lifetime.abort();
    state = "closing";
    slots.settleAllPending(exited("closed by owner"));

    if (open !== undefined && wasReady) {
      try {
        await withDeadline(open.sendRequest("shutdown", null, toCancellationToken(undefined)), stopGraceMs, () => undefined);
        await withDeadline(sendNotification(open, "exit", null), stopGraceMs, () => undefined);
        await waitForExit(proc, stopGraceMs);
      } catch (error) {
        options.deps.log({ serverName: spec.serverName, phase: "closed", detail: describe(error) });
      }
    }

    if (proc !== undefined) disconnect(proc, "closed by owner");
    await cleanup;
    openedDocuments.clear();
  }

  async function waitForExit(proc: ChildProcess | undefined, timeoutMs: number): Promise<void> {
    if (proc === undefined || proc.exitCode !== null || proc.signalCode !== null) return;
    await new Promise<void>(resolve => {
      const done = (): void => {
        clearTimeout(timer);
        proc.removeListener("exit", done);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      proc.once("exit", done);
    });
  }

  /**
   * Hand the server a file's current text. Delegates the open/change decision to
   * the synchroniser, which is the only thing that remembers the versions.
   */
  async function openDocument(document: LspDocument): Promise<LspFailure | { ok: true }> {
    const started = await start();
    if (!started.ok) {
      return started;
    }

    const open = connection;
    if (open === undefined || state !== "ready") {
      return fail("lsp_server_exited", `language server ${spec.serverName} is not running`);
    }

    const result = await documents.push(open, document);
    if (connection !== open) return fail("lsp_server_exited", "language server exited while synchronizing a document");
    if (!result.ok) return fail("lsp_start_failed", result.message);
    openedDocuments.set(pathToUri(document.path, spec.workspaceRoot), { ...document });

    return { ok: true };
  }

  function startForQuery(signal: AbortSignal): Promise<LspFailure | { ok: true }> {
    return new Promise((resolve, reject) => {
      const onAbort = (): void => {
        release();
        resolve(fail("lsp_cancelled", "cancelled while waiting for language server startup"));
      };
      const release = (): void => signal.removeEventListener("abort", onAbort);
      signal.addEventListener("abort", onAbort, { once: true });
      void start().then(
        result => { release(); resolve(result); },
        error => { release(); reject(error); },
      );
    });
  }

  async function query(lspQuery: LspQuery, signal: AbortSignal): Promise<LspQueryResult> {
    if (signal.aborted) {
      return fail("lsp_cancelled", "cancelled before dispatch");
    }

    // Checked before start() on purpose: a caller that is already over the
    // concurrency ceiling should not cause a server to be launched for a query
    // that is then refused.
    if (slots.load >= limits.maxConcurrentRequests) {
      return fail(
        "lsp_limit_exceeded",
        `${spec.serverName} already has ${slots.load} requests in flight, the configured maximum of ${limits.maxConcurrentRequests}`,
      );
    }

    const started = await startForQuery(signal);
    if (!started.ok) {
      return started;
    }

    const open = connection;
    if (open === undefined || state !== "ready") {
      return fail("lsp_server_exited", `language server ${spec.serverName} is not running`);
    }

    if (capabilities !== undefined && !serverSupports(capabilities, lspQuery.operation)) {
      return fail("lsp_unsupported", `${spec.serverName} does not provide ${lspQuery.operation}`);
    }

    const timeout = new AbortController();
    const requestSignal = AbortSignal.any([signal, timeout.signal]);
    const sender: RequestSender = {
      request: (method, params) => {
        if (connection !== open) return Promise.reject(exited("before dispatch"));
        const pending = open.sendRequest(method, params, toCancellationToken(requestSignal));
        return slots.track(pending, requestSignal);
      },
      notify: (method, params) => sendNotification(open, method, params),
    };

    if (signal.aborted) return fail("lsp_cancelled", "cancelled before dispatch");
    if (slots.load >= limits.maxConcurrentRequests) return fail("lsp_limit_exceeded", "request concurrency limit reached");

    try {
      const answer = await withDeadline(runOperation(sender, lspQuery, spec.workspaceRoot), limits.requestTimeoutMs, () => timeout.abort());
      if (connection === open) restart.healthy();
      return { ok: true, operation: lspQuery.operation, answer, truncated: false };
    } catch (error) {
      return mapLspError(error, `${lspQuery.operation} ${lspQuery.path}`);
    }
  }

  return {
    serverName: spec.serverName,
    workspaceRoot: spec.workspaceRoot,
    ensureStarted: start,
    openDocument,
    query,
    isRunning: () => state === "ready",
    close: () => closePromise ??= stopServer(),
  };
}

export { describe };

/** Exported for the tool layer, which must build the same URIs the server got. */
export { pathToUri, uriToPath };
export type { LspLocation };
