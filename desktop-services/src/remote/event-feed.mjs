import { randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';

const JOURNAL_SIZE = 16 * 1024 * 1024;
const FRAME_CHARS = 64 * 1024;
const MAX_EVENTS = 512;

export function createEventFeed(snapshot) {
  const epoch = randomUUID();
  const clients = new Set();
  const journal = [];
  let sequence = 0, retainedBytes = 0, pendingSnapshot;

  function publish(message) {
    const data = JSON.stringify(message);
    const bytes = Buffer.byteLength(data);
    journal.push({ sequence: ++sequence, data, bytes });
    retainedBytes += bytes;
    while (retainedBytes > JOURNAL_SIZE || journal.length > MAX_EVENTS) {
      retainedBytes -= journal.shift().bytes;
    }
    for (const client of clients) client.pump();
  }

  function update() {
    // A full projection supersedes earlier snapshots within a streaming burst.
    pendingSnapshot ??= setTimeout(flush, 40).unref();
  }

  function flush() {
    if (!pendingSnapshot) return;
    clearTimeout(pendingSnapshot);
    pendingSnapshot = undefined;
    publish({ type: 'snapshot_update', snapshot: snapshot(), at: Date.now() });
  }

  function subscribe(socket, { versioned, cursor }) {
    const initial = () => JSON.stringify({ type: 'snapshot', snapshot: snapshot(), at: Date.now() });
    const match = versioned && /^(?<epoch>[a-f0-9-]{36}):(?<seq>\d{1,15})$/.exec(cursor || '');
    const previous = match?.groups?.epoch === epoch ? Number(match.groups.seq) : -1;
    const oldest = () => journal[0]?.sequence ?? sequence + 1;
    const replay = previous >= oldest() - 1 && previous <= sequence;
    let last = replay ? previous : sequence, sending = false, messages = [], index = 0;
    let initialFrame = replay ? null : { data: initial(), reset: cursor ? 'cursor_unavailable' : undefined };
    let syncThrough = sequence, synchronized = false;
    let pong;

    const encode = (data, seq, reset) => {
      if (!versioned) return [data];
      const count = Math.ceil(data.length / FRAME_CHARS);
      return Array.from({ length: count }, (_, part) => JSON.stringify({
        type: 'remote.event', cursor: epoch + ':' + seq, part, count,
        ...(reset ? { reset } : {}), data: data.slice(part * FRAME_CHARS, (part + 1) * FRAME_CHARS),
      }));
    };

    function nextFrame() {
      if (pong !== undefined) {
        const value = JSON.stringify({ type: 'remote.pong', nonce: pong });
        pong = undefined;
        return value;
      }
      // Control traffic can run between fragments without changing their
      // cursor or order. A healthy slow reader must still answer a probe.
      if (index < messages.length) return messages[index++];
      if (!initialFrame && last < oldest() - 1) {
        // A slow reader can resume on a new socket. Repeated resets on the
        // same congested socket would amplify load and conceal missing events.
        socket.close(1013, 'Event cursor fell behind');
        return undefined;
      }
      if (initialFrame) {
        messages = encode(initialFrame.data, last, initialFrame.reset);
        initialFrame = null;
      } else if (versioned && !synchronized && last >= syncThrough) {
        synchronized = true;
        return JSON.stringify({ type: 'remote.synced', cursor: epoch + ':' + last });
      } else if (last < sequence) {
        const entry = journal[last + 1 - oldest()];
        last = entry.sequence;
        messages = encode(entry.data, last);
      } else {
        return undefined;
      }
      index = 1;
      return messages[0];
    }

    function pump() {
      if (sending || socket.readyState !== WebSocket.OPEN) return;
      const frame = nextFrame();
      if (!frame) return;
      sending = true;
      socket.send(frame, error => {
        sending = false;
        if (error) socket.terminate();
        else setImmediate(pump);
      });
    }

    const client = { pump };
    clients.add(client);
    socket.once('close', () => clients.delete(client));
    socket.on('error', () => socket.terminate());
    socket.on('message', bytes => {
      if (!versioned || bytes.length > 128) return socket.close(1008, 'Unsupported control frame');
      let value;
      try { value = JSON.parse(bytes.toString()); } catch { return socket.close(1008, 'Invalid control frame'); }
      if (value?.type !== 'remote.ping' || typeof value.nonce !== 'string' || !/^[a-z0-9-]{1,48}$/.test(value.nonce)) {
        return socket.close(1008, 'Invalid control frame');
      }
      pong = value.nonce;
      pump();
    });
    pump();
  }

  return {
    update,
    subscribe,
    action(action, payload) { flush(); publish({ type: 'action_event', action, payload, at: Date.now() }); },
    close() { clearTimeout(pendingSnapshot); for (const client of clients) clients.delete(client); },
  };
}
