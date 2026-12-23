import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import { WebSocketServer } from 'ws';
import { createEventFeed } from './event-feed.mjs';
import { mutationError } from './mutation-receipts.mjs';

const MAX_BODY = 256 * 1024;
const MAX_JSON_DEPTH = 64;
const TICKET_TTL = 30_000;
const MAX_TICKETS = 128;
const MAX_CLIENTS = 16;
const origins = new Set(['capacitor://localhost', 'http://localhost', 'https://localhost']);
const allowedOrigin = origin => origins.has(origin) || /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(origin || '');
const digest = value => createHash('sha256').update(value).digest();

async function readBody(request) {
  if (Number(request.headers['content-length']) > MAX_BODY) throw mutationError(413, 'Request too large.');
  const chunks = [];
  let length = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > MAX_BODY) throw mutationError(413, 'Request too large.');
    chunks.push(chunk);
  }
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw mutationError(400, 'Invalid JSON body.'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw mutationError(400, 'Expected a JSON object.');
  const stack = [[body, 1]];
  while (stack.length) {
    const [value, depth] = stack.pop();
    if (depth > MAX_JSON_DEPTH) throw mutationError(400, 'JSON body is too deeply nested.');
    for (const item of Object.values(value)) if (item && typeof item === 'object') stack.push([item, depth + 1]);
  }
  return body;
}

function proxy(request, response, privatePort) {
  const upstream = http.request({ host: '127.0.0.1', port: privatePort, path: request.url, method: request.method, headers: request.headers }, incoming => {
    if (incoming.headers['access-control-allow-headers']) {
      incoming.headers['access-control-allow-headers'] += ', Idempotency-Key';
    }
    response.writeHead(incoming.statusCode, incoming.headers);
    incoming.on('error', () => response.destroy());
    incoming.pipe(response);
  });
  upstream.on('error', () => {
    if (response.headersSent) response.destroy();
    else response.writeHead(502).end();
  });
  response.once('close', () => upstream.destroy());
  request.on('error', () => upstream.destroy());
  request.pipe(upstream);
}

/** Owns public delivery and keyed mutations. The legacy gateway remains the
 *  only projection owner and handles the existing unkeyed HTTP contract. */
export function createGatewayTransport({ token, privatePort, snapshot, forward, once }) {
  const tokenHash = digest(token);
  const tickets = new Map();
  const events = createEventFeed(snapshot);
  const ws = new WebSocketServer({ noServer: true, maxPayload: 128, perMessageDeflate: false });
  let activeMutations = 0;

  const trimTickets = now => {
    for (const [ticket, expiresAt] of tickets) if (expiresAt <= now) tickets.delete(ticket);
  };

  async function handle(request, response) {
    const path = request.url;
    const ticketRoute = request.method === 'POST' && path === '/v1/socket-ticket';
    const key = request.headers['idempotency-key'];
    if (!ticketRoute && key === undefined) return proxy(request, response, privatePort);
    const permissionMatch = request.method === 'POST' && /^\/v1\/permissions\/([^/?#]+)\/decision$/.exec(path);
    const task = request.method === 'POST' && path === '/v1/chat/messages';

    const origin = request.headers.origin;
    if (allowedOrigin(origin)) {
      response.setHeader('Access-Control-Allow-Origin', origin);
      response.setHeader('Vary', 'Origin');
    }
    const json = (status, value) => {
      if (response.destroyed) return;
      response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      response.end(JSON.stringify(value));
    };
    const match = /^Bearer\s+(.+)$/i.exec(request.headers.authorization || '');
    if (!match || !timingSafeEqual(digest(match[1]), tokenHash)) return json(401, { error: 'Unauthorized' });

    try {
      if (ticketRoute) {
        const now = Date.now();
        trimTickets(now);
        if (tickets.size >= MAX_TICKETS) throw mutationError(429, 'Event ticket capacity reached.');
        const ticket = randomBytes(32).toString('base64url');
        tickets.set(ticket, now + TICKET_TTL);
        return json(201, { ticket, expiresInMs: TICKET_TTL, streamVersion: 2 });
      }

      if (!task && !permissionMatch) throw mutationError(400, 'An idempotency key requires an exact mutation endpoint.');
      if (activeMutations >= 16) throw mutationError(429, 'Desktop is busy.');
      activeMutations++;
      try {
        const body = await readBody(request);
        const dispatch = async (name, payload, onEmit) => {
          try {
            await forward(name, payload, onEmit);
          } catch (error) {
            if (Number.isInteger(error.statusCode) && error.statusCode >= 400 && error.statusCode < 500) {
              return { status: error.statusCode, body: {
                error: error.message, ...(typeof error.code === 'string' ? { code: error.code } : {}),
              } };
            }
            throw error;
          }
          return null;
        };
        const result = await once(key, path, body, async () => {
          if (task) {
            const text = typeof body.text === 'string' ? body.text.trim() : '';
            const attachments = Array.isArray(body.attachments) ? body.attachments : [];
            if (!text && !attachments.length) return { status: 400, body: { error: 'Message is empty.' } };
            const requestId = randomUUID();
            const rejected = await dispatch('task', {
              type: 'task_send', text, attachments, requestId, surface: body.surface === 'work' ? 'work' : 'code',
              ...(typeof body.teamProfileId === 'string' ? { teamProfileId: body.teamProfileId } : {}),
              ...(typeof body.projectId === 'string' ? { expectedProjectId: body.projectId } : {}),
              ...(typeof body.sessionId === 'string' ? { expectedSessionId: body.sessionId } : {}),
            }, payload => events.action('task', payload));
            return rejected ?? { status: 202, body: { accepted: true, requestId } };
          }
          const decision = body.decision;
          if (decision !== 'allow' && decision !== 'deny') return { status: 400, body: { error: 'Decision must be allow or deny.' } };
          let requestId;
          try { requestId = decodeURIComponent(permissionMatch[1]); }
          catch { return { status: 400, body: { error: 'Invalid approval id.' } }; }
          const rejected = await dispatch('permission', { requestId, decision });
          return rejected ?? { status: 200, body: { ok: true, decision } };
        });
        events.update();
        json(result.status, result.body);
      } finally {
        activeMutations--;
      }
    } catch (error) {
      const status = error.statusCode || 500;
      json(status, { error: status < 500 ? error.message : 'Desktop request outcome is unknown.' });
    }
  }

  const server = http.createServer({ requestTimeout: 40_000, headersTimeout: 10_000 }, (request, response) => {
    request.on('error', () => { /* The caller may disconnect while a receipt is being persisted. */ });
    void handle(request, response).catch(() => response.destroy());
  });
  server.on('upgrade', (request, socket, head) => {
    let url;
    try { url = new URL(request.url, 'http://127.0.0.1'); }
    catch { return socket.destroy(); }
    const ticket = url.searchParams.get('ticket');
    const expiresAt = tickets.get(ticket);
    if (request.method !== 'GET' || url.pathname !== '/v1/events' || !expiresAt || expiresAt <= Date.now() ||
        (request.headers.origin && !allowedOrigin(request.headers.origin))) {
      return socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
    }
    tickets.delete(ticket);
    if (ws.clients.size >= MAX_CLIENTS) return socket.end('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n');
    ws.handleUpgrade(request, socket, head, client => {
      client.alive = true;
      client.on('pong', () => { client.alive = true; });
      events.subscribe(client, { versioned: url.searchParams.get('stream') === '2', cursor: url.searchParams.get('cursor') });
    });
  });
  const heartbeat = setInterval(() => {
    trimTickets(Date.now());
    for (const socket of ws.clients) {
      if (!socket.alive) socket.terminate();
      else { socket.alive = false; socket.ping(); }
    }
  }, 10_000).unref();

  return {
    events,
    start(port) {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => resolve(server.address()));
      });
    },
    stop() {
      clearInterval(heartbeat);
      events.close();
      for (const client of ws.clients) client.terminate();
      server.closeAllConnections();
      return new Promise(resolve => server.close(resolve));
    },
  };
}
