import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import { createRemoteAdapter } from '../../src/remote/gateway-adapter.mjs';
import { createIdentityStore } from '../../src/remote/identity.mjs';

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'trylo-gateway-delivery-'));
  const reservation = createServer().listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const port = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  const seen = [];
  const identity = createIdentityStore({ appDataDir: directory });
  const adapter = createRemoteAdapter({
    identity, handlerTimeoutMs: 1000,
    emit(topic, data) { if (topic === 'host.remoteRequest') seen.push(data); },
  });
  await adapter.enable({ port, tunnelMode: 'off' });
  t.after(async () => { await adapter.disable(); await rm(directory, { recursive: true, force: true }); });
  const { baseUrl, token } = adapter.relayTarget();
  const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  const post = (path, value, key) => fetch(baseUrl + path, {
    method: 'POST', headers: { ...headers, ...(key ? { 'Idempotency-Key': key } : {}) }, body: JSON.stringify(value),
  });
  return { adapter, baseUrl, token, seen, post, port };
}

const key = () => Date.now() + '.' + randomUUID();
async function until(predicate) {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail('Expected operation did not arrive.');
}

test('both keyed mutations join in flight, reject key conflicts and replay after gateway restart', async t => {
  const f = await fixture(t);
  let dispatches = 0;
  for (const [route, body, status] of [
    ['/v1/chat/messages', { text: 'remote text', surface: 'work' }, 202],
    ['/v1/permissions/id-1/decision', { decision: 'allow' }, 200],
  ]) {
    const id = key();
    const first = f.post(route, body, id);
    const second = f.post(route, body, id);
    await until(() => f.seen.length > dispatches);
    dispatches++;
    assert.equal((await f.post(route, { ...body, changed: true }, id)).status, 409);
    assert.equal(f.seen.length, dispatches);
    await f.adapter.respond({ requestId: f.seen.at(-1).requestId, ok: true, result: {} });
    const responses = await Promise.all([first, second]);
    for (const result of responses) assert.equal(result.status, status);
    const firstBody = await responses[0].json();
    assert.deepEqual(await responses[1].json(), firstBody);
    await f.adapter.enable({ port: f.port, tunnelMode: 'off' });
    const retry = await f.post(route, body, id);
    assert.equal(retry.status, status);
    assert.deepEqual(await retry.json(), firstBody);
    assert.equal(f.seen.length, dispatches);
  }
});

test('snapshot replay restores pending approvals and a matching ping traverses the stream', async t => {
  const f = await fixture(t);
  async function connect(cursor) {
    const ticketResponse = await f.post('/v1/socket-ticket', {});
    const { ticket, streamVersion } = await ticketResponse.json();
    assert.equal(streamVersion, 2);
    const url = new URL(f.baseUrl.replace('http:', 'ws:') + '/v1/events');
    url.searchParams.set('ticket', ticket);
    url.searchParams.set('stream', '2');
    if (cursor) url.searchParams.set('cursor', cursor);
    const socket = new WebSocket(url);
    const received = [];
    socket.on('message', bytes => received.push(JSON.parse(bytes.toString())));
    t.after(() => socket.terminate());
    await until(() => received.some(event => event.type === 'remote.synced'));
    return { socket, received };
  }

  const initial = await connect();
  const cursor = initial.received.find(event => event.type === 'remote.synced').cursor;
  initial.socket.terminate();
  await f.adapter.publish({ type: 'permissionRequestState', requests: [{ requestId: 'offline-approval' }] });
  await new Promise(resolve => setTimeout(resolve, 60));
  const replay = await connect(cursor);
  const data = replay.received.filter(event => event.type === 'remote.event');
  assert.equal(data.length, 1);
  assert.equal(JSON.parse(data[0].data).snapshot.approvals[0].id, 'offline-approval');
  replay.socket.send(JSON.stringify({ type: 'remote.ping', nonce: 'probe-1' }));
  await until(() => replay.received.some(event => event.type === 'remote.pong' && event.nonce === 'probe-1'));
});

test('a known unaccepted decision keeps its machine code through the gateway receipt', async t => {
  const f = await fixture(t);
  const id = key();
  const route = '/v1/permissions/undelivered/decision';
  const response = f.post(route, { decision: 'allow' }, id);
  await until(() => f.seen.length === 1);
  await f.adapter.respond({ requestId: f.seen[0].requestId, ok: false,
    error: { code: 'APPROVAL_UNAVAILABLE', message: 'Approval was not accepted.', statusCode: 409 } });
  const result = await response;
  assert.equal(result.status, 409);
  assert.equal((await result.json()).code, 'APPROVAL_UNAVAILABLE');
  const replay = await f.post(route, { decision: 'allow' }, id);
  assert.equal((await replay.json()).code, 'APPROVAL_UNAVAILABLE');
  assert.equal(f.seen.length, 1);
});

