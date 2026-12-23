import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import { createEventFeed } from '../../src/remote/event-feed.mjs';

class SlowSocket extends EventEmitter {
  readyState = WebSocket.OPEN;
  frames = [];
  callbacks = [];

  send(frame, callback) {
    this.frames.push(JSON.parse(frame));
    this.callbacks.push(callback);
  }

  async deliver() {
    this.callbacks.shift()?.();
    await setImmediate();
  }

  terminate() { this.close(); }

  close(code) {
    this.closeCode = code;
    this.readyState = WebSocket.CLOSED;
    this.emit('close');
  }
}

test('heartbeats bypass remaining large-event fragments while data keeps its exact order', async t => {
  const text = '弱网输出🙂'.repeat(40_000);
  const feed = createEventFeed(() => ({ conversation: [{ id: 'reply', text }] }));
  t.after(() => feed.close());
  const socket = new SlowSocket();
  feed.subscribe(socket, { versioned: true });
  assert.ok(socket.frames[0].count > 1);

  socket.emit('message', Buffer.from(JSON.stringify({ type: 'remote.ping', nonce: 'slow-reader' })));
  await socket.deliver();
  assert.equal(socket.frames[1].type, 'remote.pong');
  assert.equal(socket.frames[1].nonce, 'slow-reader');

  while (socket.callbacks.length) await socket.deliver();
  const fragments = socket.frames.filter(frame => frame.type === 'remote.event');
  assert.deepEqual(fragments.map(frame => frame.part), Array.from({ length: fragments.length }, (_, index) => index));
  assert.equal(JSON.parse(fragments.map(frame => frame.data).join('')).snapshot.conversation[0].text, text);
  assert.equal(socket.frames.at(-1).type, 'remote.synced');
  assert.equal(socket.readyState, WebSocket.OPEN);
});
