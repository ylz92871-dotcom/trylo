import { createHash } from 'node:crypto';
import { mkdir, open, readFile, readdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';

const sha = value => createHash('sha256').update(value).digest('hex');
const KEY_LIFETIME = 24 * 60 * 60 * 1000;

export const mutationError = (statusCode, message) => Object.assign(new Error(message), { statusCode });

export function validMutationKey(key, now = Date.now()) {
  const match = typeof key === 'string' && /^(\d{13})\.[a-f0-9-]{36}$/.exec(key);
  return Boolean(match && now - Number(match[1]) < KEY_LIFETIME && Number(match[1]) - now < 300_000);
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  }
  return value;
}

/** Reserve a request before forwarding. A receipt left pending by a crash
 *  represents an unknown outcome and cannot authorize a second dispatch. */
export function createMutationReceipts(directory) {
  const pending = new Map();
  let lastPrune = 0;

  async function prune() {
    const now = Date.now();
    if (now - lastPrune < 60 * 60 * 1000) return;
    lastPrune = now;
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const match = /^(\d{13}-[a-f0-9]{64})\.json(?:\.complete)?$/.exec(entry.name);
      if (entry.isFile() && match && !pending.has(match[1]) && now - Number(entry.name.slice(0, 13)) >= KEY_LIFETIME) {
        await rm(join(directory, entry.name), { force: true });
      }
    }
  }

  async function run(id, signature, dispatch) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await prune();
    const file = join(directory, id + '.json');
    let handle;
    try {
      handle = await open(file, 'wx', 0o600);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let prior;
      try { prior = JSON.parse(await readFile(file, 'utf8')); }
      catch { throw mutationError(409, 'The outcome of this request is unknown.'); }
      if (prior.signature !== signature) throw mutationError(409, 'This idempotency key belongs to a different request.');
      if (prior.state !== 'complete') throw mutationError(409, 'The outcome of this request is unknown.');
      return prior.result;
    }

    try {
      await handle.writeFile(JSON.stringify({ signature, state: 'pending' }));
      await handle.sync();
    } finally {
      await handle.close();
    }

    const result = await dispatch();
    const temporary = file + '.complete';
    try {
      const output = await open(temporary, 'wx', 0o600);
      try {
        await output.writeFile(JSON.stringify({ signature, state: 'complete', result }));
        await output.sync();
      } finally {
        await output.close();
      }
      await rename(temporary, file);
    } finally {
      await rm(temporary, { force: true });
    }
    return result;
  }

  return function once(key, route, body, dispatch) {
    if (!validMutationKey(key)) throw mutationError(400, 'Invalid or expired idempotency key.');
    const id = key.slice(0, 13) + '-' + sha(key);
    const signature = sha(JSON.stringify([route, canonical(body)]));
    const existing = pending.get(id);
    if (existing) {
      if (existing.signature !== signature) throw mutationError(409, 'This idempotency key belongs to a different request.');
      return existing.result;
    }

    const result = run(id, signature, dispatch).finally(() => pending.delete(id));
    pending.set(id, { signature, result });
    return result;
  };
}
