import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs/promises';
import { once } from 'node:events';
import { temporaryPath } from '../../../scripts/workspace-paths.mjs';
import { createRelayClient } from '../../src/remote/relay-client.mjs';

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

async function fixture(t) {
  const parent = temporaryPath('desktop-services-tests');
  await fs.mkdir(parent, { recursive: true });
  const directory = await fs.mkdtemp(path.join(parent, 'relay-model-session-'));
  const entered = deferred(), release = deferred();
  const token = username => `synthetic-model-session-${username}-token-for-fixture-only`;
  const server = http.createServer(async (request, response) => {
    let value = {}, status = 200;
    if (request.url === '/relay/login') {
      let body = '';
      for await (const chunk of request) body += chunk;
      const { username } = JSON.parse(body);
      value = { username, accessToken: token(username), expiresAt: Date.now() + 172800000 };
    } else if (request.url === '/relay/models') {
      entered.resolve();
      await release.promise;
      status = 401;
      value = { error: 'old model request expired' };
    }
    response.writeHead(status, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(value));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const serverUrl = `http://127.0.0.1:${server.address().port}`;
  const client = createRelayClient({ appDataDir: directory, allowLocal: true });
  t.after(async () => {
    release.resolve();
    await client.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await fs.rm(directory, { recursive: true, force: true });
  });
  await client.login({ serverUrl, username: 'original', password: 'fixture-only' });
  return { client, serverUrl, entered, release, file: path.join(directory, 'Trylo/remote/relay-session.json') };
}

test('a model-list 401 invalidates the session that actually made the request', async t => {
  const f = await fixture(t);
  const rejected = assert.rejects(f.client.models(), /old model request expired/);
  await f.entered.promise;
  f.release.resolve();
  await rejected;
  assert.equal((await f.client.status()).loggedIn, false);
  await assert.rejects(fs.readFile(f.file), { code: 'ENOENT' });
});

test('a late model-list 401 cannot clear a newly signed-in account', async t => {
  const f = await fixture(t);
  const rejected = assert.rejects(f.client.models(), /old model request expired/);
  await f.entered.promise;
  await f.client.login({ serverUrl: f.serverUrl, username: 'replacement', password: 'fixture-only' });
  f.release.resolve();
  await rejected;
  const current = await f.client.status();
  assert.equal(current.loggedIn, true);
  assert.equal(current.username, 'replacement');
  assert.equal(JSON.parse(await fs.readFile(f.file, 'utf8')).username, 'replacement');
});
