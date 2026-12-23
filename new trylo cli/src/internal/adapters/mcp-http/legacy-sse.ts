import {
  type JsonRpcId,
  type JsonRpcIncomingRequest,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type JsonRpcResponse,
} from "../../mcp/jsonrpc.js";
import { freshSseOpen, scanSse } from "./sse.js";
import {
  decodeWireMessage,
  deliveryFailureOf,
  httpStatusFailure,
  isResponse,
  isConnectionFailure,
  postJson,
  RemoteRequestError,
  type RemoteTransport,
  type RemoteTransportFailure,
  type RemoteWireSpec,
  type WireDeps,
} from "./wire.js";

/**
 * The `sse` transport: legacy HTTP + Server-Sent Events (2024-11-05 era).
 *
 * The shape of the conversation is inverted from Streamable HTTP: the client
 * opens one long-lived GET first, the server's first `event: endpoint` names
 * where POSTs go, and every reply comes back *on the stream*, matched by id.
 * Two consequences are load-bearing here:
 *
 *  - the GET stream must be open before the first request is legal, so
 *    `request` awaits the endpoint instead of guessing a POST target;
 *  - the stream ending is the remote server's version of a child process
 *    dying — every pending request fails, and `failure()` reports
 *    `server_gone`.
 */

type SseState = {
  readonly deps: WireDeps;
  readonly spec: RemoteWireSpec;
  readonly pending: Map<JsonRpcId, PendingCall>;
  readonly incoming: Set<(message: JsonRpcIncomingRequest | JsonRpcNotification) => void>;
  readonly failureListeners: Set<(failure: RemoteTransportFailure) => void>;
  readonly controller: AbortController;
  readonly endpointReady: Promise<EndpointResult>;
  readonly resolveEndpoint: (result: EndpointResult) => void;
  reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  pump: Promise<void> | undefined;
  termination: Promise<void> | undefined;
  endpoint: string | undefined;
  failure: RemoteTransportFailure | undefined;
};

type EndpointResult =
  | { readonly ok: true; readonly endpoint: string }
  | { readonly ok: false; readonly failure: RemoteTransportFailure };

/** One in-flight request waiting for its reply on the event stream. */
type PendingCall = {
  readonly resolve: (response: JsonRpcResponse) => void;
  readonly reject: (error: RemoteRequestError) => void;
};

export function createLegacySseTransport(
  spec: RemoteWireSpec,
  fetchImpl: typeof fetch,
): RemoteTransport {
  const controller = new AbortController();
  let resolveEndpoint!: (result: EndpointResult) => void;
  const endpointReady = new Promise<EndpointResult>((resolve) => {
    resolveEndpoint = resolve;
  });
  const state: SseState = {
    deps: {
      fetchImpl,
      onIncoming: (message) => {
        for (const listener of state.incoming) {
          listener(message);
        }
      },
      onFailure: (failure) => {
        reportFailure(state, failure);
      },
    },
    spec,
    pending: new Map(),
    incoming: new Set(),
    failureListeners: new Set(),
    controller,
    endpointReady,
    resolveEndpoint,
    reader: undefined,
    pump: undefined,
    termination: undefined,
    endpoint: undefined,
    failure: undefined,
  };

  state.pump = openEventStream(state);

  return {
    request: (message, signal) => requestSse(state, message, signal),
    notify: (message, signal) => postToEndpoint(state, message, signal),
    respond: (response) => {
      void postToEndpoint(state, response);
    },
    onIncoming: (listener) => {
      state.incoming.add(listener);
      return () => state.incoming.delete(listener);
    },
    onFailure: (listener) => {
      state.failureListeners.add(listener);
      return () => state.failureListeners.delete(listener);
    },
    failure: () => state.failure,
    terminate: () => terminateSse(state),
  };
}

/** Opens the GET stream and pumps it for the life of the connection. */
async function openEventStream(state: SseState): Promise<void> {
  try {
    const response = await state.deps.fetchImpl(state.spec.url, {
      method: "GET",
      headers: {
        ...state.spec.headers,
        accept: "text/event-stream",
      },
      signal: state.controller.signal,
    });
    if (response.status < 200 || response.status >= 300 || response.body === null) {
      throw new RemoteRequestError(httpStatusFailure(response.status, "GET event stream"));
    }

    if (state.controller.signal.aborted) {
      await response.body.cancel();
      return;
    }

    await pumpEventStream(state, response.body);
  } catch (error) {
    if (error instanceof RemoteRequestError) {
      reportFailure(state, error.failure);
      return;
    }
    // An abort is reported too: swallowing it would leave `endpointReady`
    // pending forever, and a waiter must never outlive the wire's death.
    reportFailure(state, {
      code: "unreachable",
      detail: `GET event stream failed: ${error instanceof Error ? error.name : "connection error"}`,
    });
  }
}

async function pumpEventStream(state: SseState, body: ReadableStream<Uint8Array>): Promise<void> {
  const reader = body.getReader();
  state.reader = reader;
  const decoder = new TextDecoder();
  let buffered = "";
  // The open event is threaded across reads: an event whose terminator lands
  // in a later chunk must survive the read boundary.
  let open = freshSseOpen;

  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;

      buffered += decoder.decode(next.value, { stream: true });
      const scanned = scanSse(buffered, open);

      buffered = scanned.rest;
      open = scanned.open;

      for (const event of scanned.events) handleStreamEvent(state, event);
    }
    reportFailure(state, { code: "server_gone", detail: "the event stream closed" });
  } finally {
    try {
      await reader.cancel();
    } catch {
      // The first stream failure remains the connection's diagnostic.
    } finally {
      state.reader = undefined;
      reader.releaseLock();
    }
  }
}

/** One SSE event: either the endpoint announcement or a JSON-RPC message. */
function handleStreamEvent(state: SseState, event: { readonly event: string; readonly data: string }): void {
  if (event.event === "endpoint") {
    if (state.endpoint === undefined) {
      state.endpoint = new URL(event.data, state.spec.url).toString();
      state.resolveEndpoint({ ok: true, endpoint: state.endpoint });
    }
    return;
  }

  const message = decodeWireMessage(event.data);
  if (isResponse(message)) {
    // A response with a null id is one the server could not attribute; it
    // matches no pending request, so it is dropped rather than guessed at.
    if (message.id !== null) {
      const pending = state.pending.get(message.id);
      if (pending !== undefined) {
        state.pending.delete(message.id);
        pending.resolve(message);
      }
    }
    return;
  }

  state.deps.onIncoming(message);
}

async function requestSse(
  state: SseState,
  message: JsonRpcRequest,
  signal?: AbortSignal,
): Promise<JsonRpcResponse> {
  const requestSignal = signal === undefined ? state.controller.signal : AbortSignal.any([signal, state.controller.signal]);
  const endpoint = await waitForEndpoint(state, requestSignal);
  if (requestSignal.aborted) throw new RemoteRequestError({ code: "server_gone", detail: "MCP request cancelled before it was sent" });
  if (state.failure !== undefined) throw new RemoteRequestError(state.failure);

  // The pending resolver is armed *before* the POST: the reply travels on the
  // event stream, so it can arrive the moment the server sees the request —
  // before this caller has finished awaiting its own POST. Arming late is how
  // a reply is silently dropped and the request hangs forever.
  // Observe both outcomes immediately. A rejected POST can precede the await
  // of its SSE reply, and must never create an unhandled pending rejection.
  const reply = armPending(state, message.id, requestSignal).then(
    response => ({ ok: true as const, response }),
    (error: unknown) => ({ ok: false as const, error }),
  );

  try {
    const posted = await postJson(state.deps, { ...state.spec, url: endpoint }, message, requestSignal);
    if (posted.status < 200 || posted.status >= 300) {
      const failure = httpStatusFailure(posted.status, "POST");
      throw new RemoteRequestError(failure);
    }
  } catch (error) {
    dropPending(state, message.id);
    if (error instanceof RemoteRequestError && !requestSignal.aborted && isConnectionFailure(error.failure)) {
      reportFailure(state, error.failure);
    }
    throw error;
  }

  const result = await reply;
  if (!result.ok) throw result.error;
  return result.response;
}

async function waitForEndpoint(state: SseState, signal: AbortSignal): Promise<string> {
  const result = await new Promise<EndpointResult>((resolve) => {
    const onAbort = (): void => resolve({ ok: false, failure: { code: "server_gone", detail: "MCP request cancelled before the endpoint arrived" } });
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    void state.endpointReady.then(endpoint => {
      signal.removeEventListener("abort", onAbort);
      resolve(endpoint);
    });
  });
  if (!result.ok) throw new RemoteRequestError(result.failure);
  return result.endpoint;
}

/**
 * Arms the pending resolver for one request. The returned promise rejects
 * when the wire fails, the stream dies, or the caller's deadline aborts —
 * never hangs past its own signal.
 */
function armPending(state: SseState, id: JsonRpcId, signal?: AbortSignal): Promise<JsonRpcResponse> {
  return new Promise<JsonRpcResponse>((resolve, reject) => {
    const fail = (failure: RemoteTransportFailure): void => {
      reject(new RemoteRequestError(failure));
    };

    if (signal?.aborted === true) {
      fail({ code: "framing", detail: "aborted before the request was sent" });
      return;
    }

    if (state.failure !== undefined) {
      fail(state.failure);
      return;
    }

    let onAbort: (() => void) | undefined;

    if (signal !== undefined) {
      onAbort = () => {
        state.pending.delete(id);
        fail({ code: "framing", detail: "aborted while waiting for the reply on the event stream" });
      };
      signal.addEventListener("abort", onAbort, { once: true });
    }

    state.pending.set(id, {
      resolve: (response) => {
        if (onAbort !== undefined) {
          signal?.removeEventListener("abort", onAbort);
        }
        resolve(response);
      },
      reject: (error) => {
        if (onAbort !== undefined) {
          signal?.removeEventListener("abort", onAbort);
        }
        reject(error);
      },
    });
  });
}

/** Cancels a pending entry after the POST itself failed; never throws. */
function dropPending(state: SseState, id: JsonRpcId): void {
  const pending = state.pending.get(id);
  if (pending !== undefined) {
    state.pending.delete(id);
    pending.reject(new RemoteRequestError({ code: "framing", detail: "request abandoned" }));
  }
}

/** Refusals and notifications share the POST-to-endpoint path. */
async function postToEndpoint(
  state: SseState,
  message: JsonRpcNotification | JsonRpcResponse,
  signal?: AbortSignal,
): Promise<void> {
  if (state.endpoint === undefined) {
    return;
  }
  try {
    const lifetime = state.controller.signal;
    const posted = await postJson(state.deps, { ...state.spec, url: state.endpoint }, message,
      signal === undefined ? lifetime : AbortSignal.any([lifetime, signal]));
    if (posted.status < 200 || posted.status >= 300) {
      reportFailure(state, {
        code: "write_failed",
        detail: `POST to the endpoint returned HTTP ${posted.status}`,
      });
    }
  } catch (error) {
    // Fire-and-forget surface: the failure is reported, never thrown.
    reportFailure(state, deliveryFailureOf("method" in message ? "notification" : "response", error));
  }
}

function reportFailure(state: SseState, failure: RemoteTransportFailure): void {
  if (state.failure === undefined) {
    state.failure = failure;
    state.resolveEndpoint({ ok: false, failure });
  }

  // Every in-flight request fails with the wire failure, never with silence.
  for (const [id, pending] of [...state.pending]) {
    state.pending.delete(id);
    pending.reject(new RemoteRequestError(failure));
  }

  for (const listener of state.failureListeners) {
    listener(failure);
  }
}

function terminateSse(state: SseState): Promise<void> {
  if (state.termination !== undefined) return state.termination;
  state.controller.abort();
  reportFailure(state, { code: "server_gone", detail: "the MCP connection was closed" });
  state.termination = releaseEventStream(state);
  return state.termination;
}

async function releaseEventStream(state: SseState): Promise<void> {
  const reader = state.reader;
  if (reader !== undefined) {
    try {
      await reader.cancel();
    } catch {
      // The pump reports stream failures and releases its reader lock.
    }
    await state.pump;
  }
  state.incoming.clear();
  state.failureListeners.clear();
}
