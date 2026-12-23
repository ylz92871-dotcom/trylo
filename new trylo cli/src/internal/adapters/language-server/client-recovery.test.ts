import assert from "node:assert/strict";
import { test } from "node:test";
import { createLanguageServer, type LspLogEvent } from "./client.js";
import { LanguageServerPool } from "./registry.js";
import { DEFAULT_LSP_LIMITS } from "../../ports/language-server.js";

const serverScript = `
const generation = process.env.TRYLO_LSP_GENERATION;
const text = new Map();
let queries = 0;
let buffer = Buffer.alloc(0);
const reply = (id, result) => {
  const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, result }));
  process.stdout.write("Content-Length: " + body.length + "\\r\\n\\r\\n");
  process.stdout.write(body);
};
process.stdin.on("data", chunk => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const split = buffer.indexOf("\\r\\n\\r\\n");
    if (split < 0) return;
    const length = Number(/content-length: (\\d+)/i.exec(buffer.subarray(0, split).toString())[1]);
    const end = split + 4 + length;
    if (buffer.length < end) return;
    const { id, method, params } = JSON.parse(buffer.subarray(split + 4, end).toString("utf8"));
    buffer = buffer.subarray(end);
    if (method === "initialize") reply(id, { capabilities: { hoverProvider: true } });
    if (method === "textDocument/didOpen") text.set(params.textDocument.uri, params.textDocument.text);
    if (method === "textDocument/didChange" && text.has(params.textDocument.uri)) text.set(params.textDocument.uri, params.contentChanges[0].text);
    if (method === "textDocument/hover") {
      if (params.position.character === 0 && process.env.TRYLO_LSP_HANG_HOVER === "1") continue;
      if (generation === "1") {
        if (++queries === 2) process.exit(17);
      } else {
        reply(id, { contents: text.get(params.textDocument.uri) || "document was not replayed" });
      }
    }
    if (method === "shutdown") reply(id, null);
    if (method === "exit") process.exit(0);
  }
});
`;

test("LSP crash settles concurrent requests and reopens the latest documents on the replacement", { timeout: 15_000 }, async () => {
  const hostEnv = { ...process.env };
  let starts = 0;
  const events: LspLogEvent[] = [];
  const server = createLanguageServer({
    spec: { serverName: "recovery-fixture", workspaceRoot: process.cwd(), command: process.execPath, args: ["-e", serverScript] },
    preloadDocuments: [{ path: "目录 with spaces/文档.ts", languageId: "typescript", version: 1, text: "original" }],
    deps: {
      hostEnv,
      async authorize() { hostEnv.TRYLO_LSP_GENERATION = String(++starts); return { ok: true }; },
      log(event) { events.push(event); },
    },
  });
  const path = "目录 with spaces/文档.ts";
  const query = { operation: "hover" as const, path, line: 0, character: 0 };
  const signal = new AbortController().signal;
  try {
    assert.deepEqual(await server.openDocument({ path, languageId: "typescript", text: "updated 文档" }), { ok: true });
    const crashed = await Promise.all([server.query(query, signal), server.query(query, signal)]);
    assert.deepEqual(crashed.map(result => result.ok ? "success" : result.code), ["lsp_server_exited", "lsp_server_exited"]);
    const recovered = await server.query(query, signal);
    assert.ok(recovered.ok);
    assert.match(JSON.stringify(recovered.answer), /updated 文档/);
    assert.equal(starts, 2);
    assert.equal(events.filter(event => event.phase === "initialized").length, 2);
  } finally {
    await server.close();
  }
});

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !predicate(); i++) await new Promise(resolve => setTimeout(resolve, 25));
  assert.ok(predicate(), "language server lifecycle did not converge");
}

const startupCrashScript = `process.exit(19)`;

test("LSP startup crashes use exponential backoff and settle into cooldown", { timeout: 25_000 }, async () => {
  let now = 0;
  let starts = 0;
  const waits: number[] = [];
  const events: LspLogEvent[] = [];
  const server = createLanguageServer({
    spec: { serverName: "startup-crash", workspaceRoot: process.cwd(), command: process.execPath, args: ["-e", startupCrashScript] },
    deps: { hostEnv: { ...process.env }, authorize: async () => { starts++; return { ok: true }; }, log: event => events.push(event) },
    restart: { now: () => now, wait: async ms => { waits.push(ms); now += ms; } },
  });
  try {
    assert.equal((await server.ensureStarted()).ok, false);
    await waitFor(() => events.some(event => event.phase === "degraded"));
    assert.equal(starts, 4);
    assert.deepEqual(waits, [250, 500, 1000]);
    const cooled = await server.ensureStarted();
    assert.ok(!cooled.ok && /cooling down/.test(cooled.message));
    assert.equal(starts, 4);
  } finally {
    await server.close();
  }
});

test("closing an LSP during crash backoff cancels the pending restart", { timeout: 15_000 }, async () => {
  let starts = 0;
  let waiting = false;
  let aborted = false;
  const server = createLanguageServer({
    spec: { serverName: "cancel-restart", workspaceRoot: process.cwd(), command: process.execPath, args: ["-e", startupCrashScript] },
    deps: { hostEnv: { ...process.env }, authorize: async () => { starts++; return { ok: true }; }, log: () => {} },
    restart: { now: () => 0, wait: (_ms, signal) => new Promise((_resolve, reject) => {
      waiting = true;
      signal.addEventListener("abort", () => { aborted = true; reject(new Error("cancelled")); }, { once: true });
    }) },
  });
  try {
    assert.equal((await server.ensureStarted()).ok, false);
    await waitFor(() => waiting);
    await server.close();
    assert.equal(aborted, true);
    assert.equal(starts, 1);
    assert.equal((await server.ensureStarted()).ok, false);
  } finally {
    await server.close();
  }
});

test("cancelling one dispatched LSP query preserves concurrent and later queries", { timeout: 20_000 }, async () => {
  let starts = 0;
  const server = createLanguageServer({
    spec: {
      serverName: "isolated-cancellation", workspaceRoot: process.cwd(), command: process.execPath, args: ["-e", serverScript],
      env: { TRYLO_LSP_GENERATION: "2", TRYLO_LSP_HANG_HOVER: "1" },
    },
    deps: { hostEnv: { ...process.env }, authorize: async () => { starts++; return { ok: true }; }, log: () => {} },
  });
  const controller = new AbortController();
  const query = { operation: "hover" as const, path: "a.ts", line: 0, character: 0 };
  try {
    assert.deepEqual(await server.ensureStarted(), { ok: true });
    const cancelled = server.query(query, controller.signal);
    const concurrent = await server.query({ ...query, character: 1 }, new AbortController().signal);
    assert.ok(concurrent.ok);
    controller.abort();
    const result = await cancelled;
    assert.ok(!result.ok && result.code === "lsp_cancelled");
    assert.ok(server.isRunning());
    assert.ok((await server.query({ ...query, character: 1 }, new AbortController().signal)).ok);
    assert.equal(starts, 1);
  } finally {
    controller.abort();
    await server.close();
  }
});

test("closing an LSP while authorization waits prevents a late process launch", { timeout: 15_000 }, async () => {
  let releaseAuthorization: (() => void) | undefined;
  const authorization = new Promise<void>(resolve => { releaseAuthorization = resolve; });
  let authorizing = false;
  const events: LspLogEvent[] = [];
  const server = createLanguageServer({
    spec: { serverName: "close-during-authorization", workspaceRoot: process.cwd(), command: process.execPath, args: ["-e", serverScript] },
    deps: {
      hostEnv: { ...process.env },
      async authorize() { authorizing = true; await authorization; return { ok: true }; },
      log(event) { events.push(event); },
    },
  });
  const starting = server.ensureStarted();
  try {
    await waitFor(() => authorizing);
    await server.close();
    releaseAuthorization?.();
    const result = await starting;
    assert.ok(!result.ok && result.code === "lsp_cancelled");
    assert.equal(server.isRunning(), false);
    assert.equal(events.filter(event => event.phase === "starting").length, 0);
  } finally {
    releaseAuthorization?.();
    await starting;
    await server.close();
  }
});

test("pooled LSP navigation restarts after native idle retirement", { timeout: 20_000 }, async () => {
  let starts = 0;
  const pool = new LanguageServerPool({
    servers: [{ serverName: "idle-recovery", command: process.execPath, args: ["-e", serverScript], extensions: ["ts"], env: { TRYLO_LSP_GENERATION: "2" } }],
    limits: { ...DEFAULT_LSP_LIMITS, idleTtlMs: 40 },
    deps: { hostEnv: { ...process.env }, authorize: async () => { starts++; return { ok: true }; }, log: () => {} },
  });
  const document = { path: "目录 with spaces/文档.ts", languageId: "typescript", version: 1, text: "idle recovery 文档" };
  const query = { operation: "hover" as const, path: document.path, line: 0, character: 0 };
  try {
    const first = await pool.connectionFor(process.cwd(), document.path, [document]);
    assert.ok(first.ok);
    assert.ok((await first.port.query(query, new AbortController().signal)).ok);
    await waitFor(() => !first.port.isRunning());
    const next = await pool.connectionFor(process.cwd(), document.path, [document]);
    assert.ok(next.ok);
    const result = await next.port.query(query, new AbortController().signal);
    assert.ok(result.ok);
    assert.match(JSON.stringify(result.answer), /idle recovery 文档/);
    assert.equal(starts, 2);
  } finally {
    await pool.closeAll();
  }
});
