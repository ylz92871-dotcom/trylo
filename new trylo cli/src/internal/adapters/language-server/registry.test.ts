import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { LanguageServerPool, mayStartCommand, type LspServerConfig } from "./registry.js";
import type { LanguageServerPort } from "../../ports/language-server.js";
import { DEFAULT_LSP_LIMITS } from "../../ports/language-server.js";

/**
 * The start gate: only configured programs run, and the comparison is exact.
 * A looser rule (basename, prefix, PATH search) would let a neighbouring
 * program through, which `needsApproval: false` forbids — the model chooses
 * the question, never what executes.
 */
describe("pool limit enforcement", () => {
  it("truncates through a pooled connection", async () => {
    const locations = Array.from({ length: 12 }, (_, index) => ({
      path: `src/f${index}.ts`,
      line: index,
      character: 0,
    }));
    const port: LanguageServerPort = {
      serverName: "ts",
      workspaceRoot: "D:/w",
      ensureStarted: async () => ({ ok: true }),
      openDocument: async () => ({ ok: true }),
      query: async (q) => ({
        ok: true,
        operation: q.operation,
        answer: { status: "answered", locations },
        truncated: false,
      }),
      isRunning: () => true,
      close: async () => undefined,
    };
    const pool = new LanguageServerPool({
      servers: [{ serverName: "ts", command: "tsserver", args: [], extensions: ["ts"] }],
      deps: { authorize: async () => ({ ok: true }), hostEnv: {}, log: () => undefined },
      limits: { requestTimeoutMs: 1000, maxConcurrentRequests: 8, maxMessageBytes: 1_000_000, maxLocationsPerAnswer: 5, maxServers: 4, idleTtlMs: 300_000 },
      createServer: () => port,
    });
    const connected = await pool.connectionFor("D:/w", "src/a.ts");

    assert.equal(connected.ok, true);

    if (!connected.ok) return;

    const result = await connected.port.query(
      { operation: "references", path: "src/a.ts", line: 0, character: 0 },
      new AbortController().signal,
    );

    assert.equal(result.ok, true);

    if (!result.ok) return;

    // The pool wraps every connection in the limits decorator: ceilings
    // belong to the pool, not to each caller.
    assert.equal(result.truncated, true);

    if (result.answer.status !== "answered") return;

    assert.equal(result.answer.locations.length, 5);
    await pool.closeAll();
  });

  it("replaces an idle-closed owner before the next pooled query", async () => {
    let created = 0;
    let closed = 0;
    const pool = new LanguageServerPool({
      servers: [{ serverName: "ts", command: "tsserver", args: [], extensions: ["ts"] }],
      deps: { authorize: async () => ({ ok: true }), hostEnv: {}, log: () => undefined },
      limits: { ...DEFAULT_LSP_LIMITS, idleTtlMs: 20 },
      createServer: options => {
        created++;
        let released = false;
        return {
          serverName: options.spec.serverName,
          workspaceRoot: options.spec.workspaceRoot,
          ensureStarted: async () => released ? { ok: false, code: "lsp_server_exited", message: "owner closed" } : { ok: true },
          openDocument: async () => ({ ok: true }),
          query: async query => released
            ? { ok: false, code: "lsp_server_exited", message: "owner closed" }
            : { ok: true, operation: query.operation, answer: { status: "hover", markdown: "recovered" }, truncated: false },
          isRunning: () => !released,
          close: async () => { released = true; closed++; },
        };
      },
    });
    try {
      const first = await pool.connectionFor("D:/w", "src/a.ts");
      assert.ok(first.ok);
      assert.deepEqual(await first.port.ensureStarted(), { ok: true });
      for (let attempt = 0; closed === 0 && attempt < 100; attempt++) await new Promise(resolve => setTimeout(resolve, 10));
      assert.equal(closed, 1);
      const next = await pool.connectionFor("D:/w", "src/a.ts");
      assert.ok(next.ok);
      assert.ok((await next.port.query({ operation: "hover", path: "src/a.ts", line: 0, character: 0 }, new AbortController().signal)).ok);
      assert.equal(created, 2);
    } finally {
      await pool.closeAll();
    }
  });

  it("closeAll waits for idle retirement and preserves a replacement created during shutdown", async () => {
    let releaseRetirement: (() => void) | undefined;
    const retiring = new Promise<void>(resolve => { releaseRetirement = resolve; });
    let reportRetirement: (() => void) | undefined;
    const retirementStarted = new Promise<void>(resolve => { reportRetirement = resolve; });
    let created = 0;
    const released: string[] = [];
    const closes: number[] = [];
    const pool = new LanguageServerPool({
      servers: [{ serverName: "ts", command: "tsserver", args: [], extensions: ["ts"] }],
      deps: { authorize: async () => ({ ok: true }), hostEnv: {}, log: () => undefined },
      limits: { ...DEFAULT_LSP_LIMITS, idleTtlMs: 20 },
      onReleased: key => released.push(key),
      createServer: options => {
        const generation = ++created;
        return {
          serverName: options.spec.serverName,
          workspaceRoot: options.spec.workspaceRoot,
          ensureStarted: async () => ({ ok: true }),
          openDocument: async () => ({ ok: true }),
          query: async () => ({ ok: false, code: "lsp_unsupported", message: "unused" }),
          isRunning: () => true,
          async close() {
            closes.push(generation);
            if (generation === 1) { reportRetirement?.(); await retiring; }
          },
        };
      },
    });
    try {
      const first = await pool.connectionFor("D:/w", "src/a.ts");
      assert.ok(first.ok);
      await first.port.ensureStarted();
      await retirementStarted;
      let replacementResolved = false;
      const waitingForRetirement = pool.connectionFor("D:/w", "src/a.ts").then(result => {
        replacementResolved = true;
        return result;
      });
      await Promise.resolve();
      await Promise.resolve();
      assert.equal(replacementResolved, false);
      let shutdownFinished = false;
      const shuttingDown = pool.closeAll().then(() => { shutdownFinished = true; });
      await Promise.resolve();
      assert.equal(shutdownFinished, false);
      const replacement = await pool.connectionFor("D:/w", "src/a.ts");
      assert.ok(replacement.ok);
      releaseRetirement?.();
      await shuttingDown;
      const resumed = await waitingForRetirement;
      assert.ok(resumed.ok);
      assert.equal(resumed.port, replacement.port);
      const reused = await pool.connectionFor("D:/w", "src/a.ts");
      assert.ok(reused.ok);
      assert.equal(reused.port, replacement.port);
      assert.equal(created, 2);
      assert.deepEqual(closes, [1]);
      assert.deepEqual(released, ["ts::D:/w"]);
    } finally {
      releaseRetirement?.();
      await pool.closeAll();
    }
    assert.deepEqual(closes, [1, 2]);
    assert.deepEqual(released, ["ts::D:/w", "ts::D:/w"]);
  });
});

describe("mayStartCommand", () => {
  const servers: ReadonlyArray<LspServerConfig> = [
    { serverName: "ts", command: "typescript-language-server", args: ["--stdio"], extensions: ["ts"] },
    { serverName: "py", command: "D:/tools/pylsp.exe", args: [], extensions: ["py"], enabled: false },
  ];

  it("allows exactly what the configuration named", () => {
    assert.equal(mayStartCommand(servers, "typescript-language-server"), true);
  });

  it("refuses neighbours, absolute variants, and disabled servers", () => {
    assert.equal(mayStartCommand(servers, "typescript-language-server.exe"), false);
    assert.equal(mayStartCommand(servers, "D:/tools/typescript-language-server"), false);
    assert.equal(mayStartCommand(servers, "D:/tools/pylsp.exe"), false);
    assert.equal(mayStartCommand(servers, "pylsp"), false);
    assert.equal(mayStartCommand(servers, ""), false);
  });
});
