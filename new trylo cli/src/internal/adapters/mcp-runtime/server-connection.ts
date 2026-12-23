import { isDeepStrictEqual } from "node:util";
import { emitWarning } from "node:process";
import { setTimeout as sleep } from "node:timers/promises";
import type { McpStdioClient, McpToolSpec } from "../../ports/mcp-client.js";
import type { McpClientOpen } from "./factory.js";

type Failure = { readonly ok: false; readonly code: string; readonly detail: string };
type Started = { readonly ok: true; readonly tools: ReadonlyArray<McpToolSpec> } | Failure;
type Ready = { readonly kind: "ready"; readonly client: McpStdioClient; readonly tools: ReadonlyArray<McpToolSpec> };
type Acquired = ({ readonly ok: true } & Ready) | Failure;
type Reconnect = {
  readonly controller: AbortController;
  readonly result: Promise<Acquired>;
  waiters: number;
};
type ConnectionState =
  | Ready
  | { readonly kind: "degraded"; readonly retryAt: number; readonly cleanup: Promise<void> }
  | { readonly kind: "reconnecting"; readonly attempt: Reconnect }
  | { readonly kind: "closed" };

export type McpRecoveryOptions = {
  readonly now?: () => number;
  readonly wait?: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly warn?: (diagnostic: { readonly serverId: string; readonly code: string }) => void;
};

const BASE_DELAY_MS = 250;
const COOLDOWN_MS = 30_000;
const MAX_CONSECUTIVE_FAILURES = 3;

const failure = (code: string, detail: string): Failure => ({ ok: false, code, detail });
const cancelled = () => failure("cancelled", "MCP connection acquisition cancelled");

/** Recovery only replaces connections. Every acquired tool call runs once on its own generation. */
export class McpServerConnection {
  private state: ConnectionState;
  private closing: Promise<void> | undefined;
  private consecutiveFailures = 0;
  private readonly now: () => number;
  private readonly wait: NonNullable<McpRecoveryOptions["wait"]>;
  private readonly warn: NonNullable<McpRecoveryOptions["warn"]>;

  constructor(
    private readonly serverId: string,
    private readonly create: () => McpClientOpen,
    client: McpStdioClient,
    private readonly tools: ReadonlyArray<McpToolSpec>,
    options: McpRecoveryOptions = {},
  ) {
    this.state = { kind: "ready", client, tools };
    this.now = options.now ?? Date.now;
    this.wait = options.wait ?? ((ms, signal) => sleep(ms, undefined, { signal }));
    this.warn = options.warn ?? ((event) => emitWarning(`MCP server ${event.serverId} changed its tool catalog during reconnect`, { code: event.code }));
  }

  async acquire(signal?: AbortSignal): Promise<Acquired> {
    if (signal?.aborted) return cancelled();

    if (this.state.kind === "ready") {
      const client = this.state.client;
      if (client.isConnected()) return { ok: true, ...this.state };
      this.recordResult(client, "unconfirmed");
    }

    const state = this.state;
    if (state.kind === "closed") return failure("mcp_connection_closed", "MCP connection is closed");
    if (state.kind === "ready") return { ok: true, ...state };
    if (state.kind === "reconnecting") return this.join(state.attempt, signal);

    const delay = Math.max(0, state.retryAt - this.now());
    if (this.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES && delay > 0) {
      return failure("mcp_reconnect_cooldown", `MCP server ${this.serverId} is in cooldown. Retry in ${delay} ms.`);
    }
    if (this.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) this.consecutiveFailures = 0;

    const controller = new AbortController();
    const attempt: Reconnect = {
      controller,
      result: this.reconnect(state.cleanup, delay, controller.signal),
      waiters: 0,
    };
    this.state = { kind: "reconnecting", attempt };
    return this.join(attempt, signal);
  }

  recordResult(client: McpStdioClient, outcome: "confirmed" | "cancelled" | "unconfirmed"): void {
    if (this.state.kind !== "ready" || this.state.client !== client) return;
    if (!client.isConnected()) {
      const cleanup = closeMcpClient(client);
      if (outcome === "cancelled") {
        this.state = { kind: "degraded", retryAt: this.now(), cleanup };
      } else {
        this.degrade(cleanup);
      }
    } else if (outcome === "confirmed") {
      this.consecutiveFailures = 0;
    }
  }

  close(): Promise<void> {
    this.closing ??= this.closeConnection();
    return this.closing;
  }

  private async closeConnection(): Promise<void> {
    const state = this.state;
    this.state = { kind: "closed" };
    if (state.kind === "ready") await closeMcpClient(state.client);
    if (state.kind === "degraded") await state.cleanup;
    if (state.kind === "reconnecting") {
      state.attempt.controller.abort();
      await state.attempt.result;
    }
  }

  private degrade(cleanup: Promise<void>): void {
    const failures = ++this.consecutiveFailures;
    const delay = failures >= MAX_CONSECUTIVE_FAILURES ? COOLDOWN_MS : BASE_DELAY_MS * 2 ** (failures - 1);
    this.state = { kind: "degraded", retryAt: this.now() + delay, cleanup };
  }

  private async join(attempt: Reconnect, signal?: AbortSignal): Promise<Acquired> {
    attempt.waiters++;
    try {
      return signal === undefined ? await attempt.result : await untilAborted(attempt.result, signal, cancelled());
    } finally {
      attempt.waiters--;
      if (attempt.waiters === 0 && signal?.aborted) {
        attempt.controller.abort();
        await attempt.result;
      }
    }
  }

  private async reconnect(cleanup: Promise<void>, delay: number, signal: AbortSignal): Promise<Acquired> {
    await cleanup;
    let candidate: McpStdioClient | undefined;
    let result: Acquired;
    try {
      if (delay > 0) await this.wait(delay, signal);
      if (signal.aborted) return cancelled();
      const opened = this.create();
      if (!opened.ok) {
        result = opened;
      } else {
        candidate = opened.client;
        const started = await untilAborted(startMcpClient(candidate, this.serverId), signal, cancelled());
        result = started.ok ? this.publish(candidate, started.tools, signal) : started;
      }
    } catch (error) {
      result = signal.aborted ? cancelled() : adapterFailure(error);
    } finally {
      if (this.state.kind !== "ready") {
        const nextCleanup = candidate === undefined ? Promise.resolve() : closeMcpClient(candidate);
        if (this.state.kind !== "closed") {
          if (signal.aborted) {
            this.state = { kind: "degraded", retryAt: this.now(), cleanup: nextCleanup };
          } else {
            this.degrade(nextCleanup);
          }
        }
        await nextCleanup;
      }
    }
    return result;
  }

  acceptsTool(acquired: Ready, name: string): boolean {
    const mounted = this.tools.find(tool => tool.serverToolName === name);
    const current = acquired.tools.find(tool => tool.serverToolName === name);
    return isDeepStrictEqual(mounted, current);
  }

  private publish(client: McpStdioClient, tools: ReadonlyArray<McpToolSpec>, signal: AbortSignal): Acquired {
    if (signal.aborted) return cancelled();
    if (!client.isConnected()) return failure("mcp_connection_interrupted", "MCP connection closed during initialization");

    const before = new Map(this.tools.map(tool => [tool.serverToolName, tool]));
    const after = new Map(tools.map(tool => [tool.serverToolName, tool]));
    if (!isDeepStrictEqual(before, after)) {
      this.warn({ serverId: this.serverId, code: "mcp_tool_catalog_changed" });
    }

    this.state = { kind: "ready", client, tools };
    return { ok: true, ...this.state };
  }
}

function untilAborted<T, U>(operation: Promise<T>, signal: AbortSignal, aborted: U): Promise<T | U> {
  return new Promise<T | U>((resolve, reject) => {
    const onAbort = (): void => {
      signal.removeEventListener("abort", onAbort);
      resolve(aborted);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    const finish = (): void => signal.removeEventListener("abort", onAbort);
    void operation.then(value => { finish(); resolve(value); }, error => { finish(); reject(error); });
  });
}

export function adapterFailure(error: unknown): Failure {
  return failure("adapter_exception", error instanceof Error ? error.message : "mcp_adapter_exception");
}

export async function startMcpClient(client: McpStdioClient, serverId: string): Promise<Started> {
  try {
    const connected = await client.connect();
    if (!connected.ok) return connected;

    const listed = await client.listTools();
    return listed.ok ? { ok: true, tools: listed.value } : listed;
  } catch (error) {
    return failure("adapter_exception", `${serverId}: ${adapterFailure(error).detail}`);
  }
}

export async function closeMcpClient(client: McpStdioClient): Promise<void> {
  try {
    await client.close();
  } catch (error) {
    // Cleanup failures are diagnostics. Other servers still own their connections.
    emitWarning(adapterFailure(error).detail, { code: "mcp_cleanup_failed" });
  }
}
