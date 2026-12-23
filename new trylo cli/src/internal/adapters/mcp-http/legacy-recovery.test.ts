import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { requestMessage } from "../../mcp/jsonrpc.js";
import { createLegacySseTransport } from "./legacy-sse.js";
import { RemoteRequestError } from "./wire.js";

function fixture(announceEndpoint: boolean, postStatus = 202) {
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      stream = controller;
      if (announceEndpoint) controller.enqueue(new TextEncoder().encode("event: endpoint\ndata: /message\n\n"));
    },
    cancel() { cancelled = true; },
  });
  const fetchImpl: typeof fetch = async (_url, init) => init?.method === "GET"
    ? new Response(body, { headers: { "content-type": "text/event-stream" } })
    : new Response(null, { status: postStatus });
  const transport = createLegacySseTransport({ url: "https://fixture.invalid/sse", headers: {} }, fetchImpl);
  return {
    transport, body, cancelled: () => cancelled,
    finish() { if (!cancelled) stream?.close(); },
  };
}

async function within<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("MCP cancellation left a request pending")), 300);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

test("legacy SSE cancellation before the endpoint arrives settles the request", async () => {
  const server = fixture(false);
  const controller = new AbortController();
  const request = server.transport.request(requestMessage(1, "initialize"), controller.signal);
  controller.abort();
  try {
    await assert.rejects(within(request), RemoteRequestError);
  } finally {
    await server.transport.terminate();
    server.finish();
  }
});

test("legacy SSE close settles pending calls and releases its stream reader", async () => {
  const server = fixture(true);
  const request = server.transport.request(requestMessage(1, "tools/call"));
  // Attach the observer before closing so a wire failure always has an owner.
  const rejected = assert.rejects(within(request), RemoteRequestError);
  await setImmediate();
  try {
    await server.transport.terminate();
    await rejected;
    assert.equal(server.cancelled(), true);
    assert.equal(server.body.locked, false);
  } finally {
    server.finish();
  }
});

test("legacy SSE POST 502 fails once without an unhandled pending rejection", async () => {
  const server = fixture(true, 502);
  try {
    await assert.rejects(server.transport.request(requestMessage(1, "tools/call")), error =>
      error instanceof RemoteRequestError && error.failure.code === "unreachable");
    await setImmediate();
    assert.equal(server.transport.failure()?.code, "unreachable");
  } finally {
    await server.transport.terminate();
    server.finish();
  }
});
