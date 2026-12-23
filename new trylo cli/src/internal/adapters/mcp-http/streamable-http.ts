import {
  paramsAsObject,
  type JsonRpcId,
  type JsonRpcIncomingRequest,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type JsonRpcResponse,
} from "../../mcp/jsonrpc.js";
import { freshSseOpen, scanSse } from "./sse.js";
import {
  decodeWireMessage,
  cancelReaderOnAbort,
  deliveryFailureOf,
  httpStatusFailure,
  isResponse,
  isConnectionFailure,
  openJsonPost,
  postFailure,
  postJson,
  readPostText,
  RemoteRequestError,
  type RemoteTransport,
  type RemoteTransportFailure,
  type WireDeps,
  type RemoteWireSpec,
} from "./wire.js";

/**
 * The `http` transport: MCP Streamable HTTP.
 *
 * One endpoint. Every message is a POST; the reply is either the POST response
 * body itself (`application/json`) or a per-request `text/event-stream` that
 * carries the response — and possibly server-initiated traffic — alongside it.
 * A per-request stream is released as soon as the matching response arrives.
 * Server-initiated messages before that response go through the client handler.
 *
 * Failure mapping lives in the code paths below, not in the client: the wire
 * knows whether bytes never left (`unreachable`) or came back wrong
 * (`framing`), and says so.
 */

type StreamableState = {
  readonly deps: WireDeps;
  readonly spec: RemoteWireSpec;
  readonly incoming: Set<(message: JsonRpcIncomingRequest | JsonRpcNotification) => void>;
  readonly failureListeners: Set<(failure: RemoteTransportFailure) => void>;
  readonly lifetime: AbortController;
  sessionId: string | undefined;
  protocolVersion: string | undefined;
  failure: RemoteTransportFailure | undefined;
};

export function createStreamableHttpTransport(
  spec: RemoteWireSpec,
  fetchImpl: typeof fetch,
): RemoteTransport {
  const state: StreamableState = {
    deps: {
      fetchImpl,
      onIncoming: (message) => dispatchIncoming(state, message),
      onFailure: (failure) => reportFailure(state, failure),
    },
    spec,
    incoming: new Set(),
    failureListeners: new Set(),
    lifetime: new AbortController(),
    sessionId: undefined,
    protocolVersion: undefined,
    failure: undefined,
  };
  return {
    request: (message, signal) => requestStreamable(state, message, signal),
    notify: (message, signal) => notifyStreamable(state, message, signal),
    respond: (response) => {
      // A server-initiated request refused over streamable HTTP goes back as
      // its own POST; there is no return channel to write into.
      void respondStreamable(state, response);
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
    async terminate() {
      state.lifetime.abort();
      state.incoming.clear();
      state.failureListeners.clear();
    },
  };
}

function dispatchIncoming(
  state: StreamableState,
  message: JsonRpcIncomingRequest | JsonRpcNotification,
): void {
  for (const listener of state.incoming) {
    listener(message);
  }
}

function reportFailure(state: StreamableState, failure: RemoteTransportFailure): void {
  if (state.failure === undefined) {
    state.failure = failure;
  }
  for (const listener of state.failureListeners) {
    listener(failure);
  }
}

async function requestStreamable(
  state: StreamableState,
  message: JsonRpcRequest,
  signal?: AbortSignal,
): Promise<JsonRpcResponse> {
  const requestSignal = signal === undefined ? state.lifetime.signal : AbortSignal.any([signal, state.lifetime.signal]);
  try {
    const response = await openJsonPost(state.deps, sessionWire(state), message, requestSignal);
    if (!response.ok) {
      void response.body?.cancel().catch(() => {
        // The HTTP status already identifies this failure.
      });
      throw new RemoteRequestError(httpStatusFailure(response.status, "POST"));
    }

    const reply = isEventStream(response.headers.get("content-type") ?? "")
      ? await consumeEvents(state, message.id, response.body, requestSignal)
      : decodeWireMessage(await readPostText(response, requestSignal));
    if (!isResponse(reply) || reply.id !== message.id) {
      throw new RemoteRequestError({ code: "framing", detail: "MCP response did not match the request id" });
    }

    if (message.method === "initialize") {
      state.sessionId = response.headers.get("mcp-session-id") ?? undefined;
      const version = "result" in reply ? paramsAsObject(reply.result)?.["protocolVersion"] : undefined;
      if (typeof version === "string") state.protocolVersion = version;
    }
    return reply;
  } catch (error) {
    if (error instanceof RemoteRequestError && !requestSignal.aborted && isConnectionFailure(error.failure)) {
      reportFailure(state, error.failure);
    }
    throw error;
  }
}

async function notifyStreamable(state: StreamableState, message: JsonRpcNotification, signal?: AbortSignal): Promise<void> {
  try {
    const lifetime = state.lifetime.signal;
    const posted = await postJson(state.deps, sessionWire(state), message,
      signal === undefined ? lifetime : AbortSignal.any([lifetime, signal]));
    if (posted.status < 200 || posted.status >= 300) {
      reportFailure(state, { code: "write_failed", detail: `notification POST returned HTTP ${posted.status}` });
    }
  } catch (error) {
    reportFailure(state, deliveryFailureOf("notification", error));
  }
}

async function respondStreamable(state: StreamableState, response: JsonRpcResponse): Promise<void> {
  try {
    const posted = await postJson(state.deps, sessionWire(state), response, state.lifetime.signal);
    if (posted.status < 200 || posted.status >= 300) {
      reportFailure(state, { code: "write_failed", detail: `response POST returned HTTP ${posted.status}` });
    }
  } catch (error) {
    reportFailure(state, deliveryFailureOf("response", error));
  }
}

function sessionWire(state: StreamableState): RemoteWireSpec {
  return {
    ...state.spec,
    headers: {
      ...state.spec.headers,
      ...(state.sessionId === undefined ? {} : { "mcp-session-id": state.sessionId }),
      ...(state.protocolVersion === undefined ? {} : { "mcp-protocol-version": state.protocolVersion }),
    },
  };
}

const isEventStream = (contentType: string): boolean => contentType.includes("text/event-stream");

/**
 * Reads one per-request event stream until the response with `id` arrives.
 * Server-initiated traffic seen on the way is dispatched, never swallowed.
 */
async function consumeEvents(
  state: StreamableState,
  id: JsonRpcId,
  body: ReadableStream<Uint8Array> | null,
  signal: AbortSignal,
): Promise<JsonRpcResponse> {
  if (body === null) throw endOfEventStream();
  const reader = body.getReader();
  const stopListening = cancelReaderOnAbort(reader, signal);
  const decoder = new TextDecoder();
  let rest = "";
  let open = freshSseOpen;

  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) throw endOfEventStream();
      const scanned = scanSse(rest + decoder.decode(chunk.value, { stream: true }), open);
      rest = scanned.rest;
      open = scanned.open;

      for (const event of scanned.events) {
        const message = decodeWireMessage(event.data);
        if (isResponse(message)) {
          if (message.id === id) return message;
        } else {
          dispatchIncoming(state, message);
        }
      }
    }
  } catch (error) {
    throw error instanceof RemoteRequestError ? error : postFailure(error);
  } finally {
    stopListening();
    try {
      await reader.cancel();
    } catch {
      // An already-failed stream still needs its reader lock released.
    } finally {
      reader.releaseLock();
    }
  }
}

function endOfEventStream(): RemoteRequestError {
  return new RemoteRequestError({ code: "server_gone", detail: "event stream ended without a response for this request" });
}
