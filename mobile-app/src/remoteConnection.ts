import type { FunChatEvent, GatewayConnectionState, RemoteChatEvent, RemoteSnapshot } from './gateway';

/** One subscription owns its ticket, socket, timers and foreground listeners.
 * A socket is usable only after its authoritative initial snapshot arrives. */
export function connectRemoteGateway(options: {
  baseUrl: string;
  ticket: (signal: AbortSignal) => Promise<{ ticket: string; streamVersion?: number }>;
  snapshot: (signal: AbortSignal) => Promise<RemoteSnapshot>;
  onSnapshot: (snapshot: RemoteSnapshot) => void;
  onState: (state: GatewayConnectionState) => void;
  onRecoveryGap?: () => void;
  onChatEvent?: (event: RemoteChatEvent) => void;
  onFunEvent?: (event: FunChatEvent) => void;
}): () => void {
  let disposed = false;
  let authenticationRequired = false;
  let generation = 0;
  let attempt = 0;
  let socket: WebSocket | null = null;
  let pending: AbortController | null = null;
  let timer: number | undefined;
  let probeTimer: number | undefined;
  let probeDeadline: number | undefined;
  let revision = 0;
  let synchronized = false;
  let cursor = '';
  let heartbeatTimer: number | undefined;
  let heartbeatDeadline: number | undefined;

  const parseCursor = (value: unknown) => typeof value === 'string'
    ? /^(?<epoch>[a-f0-9-]{36}):(?<seq>\d{1,15})$/.exec(value)?.groups
    : undefined;

  const clear = () => {
    window.clearTimeout(timer);
    window.clearTimeout(probeTimer);
    window.clearTimeout(probeDeadline);
    window.clearTimeout(heartbeatTimer);
    window.clearTimeout(heartbeatDeadline);
    pending?.abort();
    pending = null;
    const previous = socket;
    socket = null;
    synchronized = false;
    previous?.close();
  };
  const valid = (value: unknown): value is RemoteSnapshot => {
    const s = value as RemoteSnapshot | null;
    return !!s?.device && !!s.agent && Array.isArray(s.agent.timeline)
      && Array.isArray(s.sessions) && Array.isArray(s.projects)
      && Array.isArray(s.approvals) && Array.isArray(s.conversation)
      && typeof s.activeSessionId === 'string';
  };
  const retry = (id: number) => {
    if (disposed || id !== generation) return;
    ++generation; // Late events from this socket/ticket can no longer mutate state.
    clear();
    options.onState(navigator.onLine === false ? 'offline' : 'reconnecting');
    const cap = Math.min(15000, 800 * 2 ** Math.min(++attempt, 5));
    const delay = Math.round(cap * (0.5 + Math.random() * 0.5));
    timer = window.setTimeout(() => void connect(), delay);
  };
  const failed = (id: number, failure: unknown) => {
    if (disposed || id !== generation) return;
    if (failure && typeof failure === 'object' && 'status' in failure && failure.status === 401) {
      ++generation;
      clear();
      authenticationRequired = true;
      options.onState('pairing_required');
      return;
    }
    retry(id);
  };
  const probe = (id: number) => {
    probeTimer = window.setTimeout(async () => {
      if (disposed || id !== generation) return;
      if (document.visibilityState === 'hidden') { probe(id); return; }
      const before = revision;
      const controller = new AbortController();
      pending = controller;
      const deadline = window.setTimeout(() => { controller.abort(); retry(id); }, 12000);
      probeDeadline = deadline;
      try {
        const next = await options.snapshot(controller.signal);
        if (disposed || id !== generation) return;
        if (!valid(next)) throw new Error('Invalid remote snapshot');
        // A slower REST response must not replace a newer WebSocket frame.
        if (before === revision) options.onSnapshot(next);
        pending = null;
        probe(id);
      } catch (failure) { failed(id, failure); }
      finally { window.clearTimeout(deadline); }
    }, 25000);
  };
  const connect = async () => {
    if (disposed || authenticationRequired) return;
    const id = ++generation;
    clear();
    if (navigator.onLine === false) {
      options.onState('offline');
      return;
    }
    options.onState(attempt ? 'reconnecting' : 'connecting');
    const controller = new AbortController();
    pending = controller;
    timer = window.setTimeout(() => retry(id), 12000);
    try {
      const { ticket, streamVersion } = await options.ticket(controller.signal);
      if (disposed || id !== generation) return;
      if (!ticket) throw new Error('Missing socket ticket');
      const url = new URL('/v1/events', options.baseUrl);
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
      url.searchParams.set('ticket', ticket);
      const versioned = streamVersion === 2;
      if (versioned) {
        url.searchParams.set('stream', '2');
        if (cursor) url.searchParams.set('cursor', cursor);
      }
      const current = new WebSocket(url.toString());
      socket = current;
      let parts: string[] = [], size = 0, receiving = '', expectedParts = 0;
      let nonce: string | undefined;
      let probeNumber = 0;

      const heartbeat = () => {
        heartbeatTimer = window.setTimeout(() => {
          if (id !== generation || socket !== current) return;
          if (document.visibilityState === 'hidden') { heartbeat(); return; }
          nonce = String(id) + '-' + String(++probeNumber);
          try { current.send(JSON.stringify({ type: 'remote.ping', nonce })); }
          catch { retry(id); return; }
          heartbeatDeadline = window.setTimeout(() => retry(id), 5_000);
        }, 8_000);
      };
      const ready = () => {
        synchronized = true;
        attempt = 0;
        pending = null;
        window.clearTimeout(timer);
        options.onState('connected');
        if (versioned) heartbeat();
        else probe(id);
      };
      const apply = (message: Record<string, unknown>) => {
        if (valid(message.snapshot)) {
          ++revision;
          options.onSnapshot(message.snapshot);
          return true;
        }
        if (message.type !== 'action_event' || !message.payload || typeof message.payload !== 'object') return false;
        ++revision;
        if (message.action === 'chat') options.onChatEvent?.(message.payload as RemoteChatEvent);
        if (message.action === 'fun') options.onFunEvent?.(message.payload as FunChatEvent);
        return true;
      };
      current.addEventListener('message', event => {
        if (disposed || id !== generation || current !== socket) return;
        let message;
        try { message = JSON.parse(String(event.data)); } catch { if (versioned) retry(id); return; }
        if (!message || typeof message !== 'object' || Array.isArray(message)) return;
        if (!versioned) {
          if (valid(message.snapshot)) {
            apply(message);
            if (!synchronized) ready();
          } else if (synchronized) apply(message);
          return;
        }

        if (message.type === 'remote.pong') {
          if (nonce !== undefined && message.nonce === nonce) {
            nonce = undefined;
            window.clearTimeout(heartbeatDeadline);
            heartbeat();
          }
          return;
        }
        if (message.type === 'remote.synced') {
          if (message.cursor !== cursor || parts.length) return retry(id);
          if (!synchronized) ready();
          return;
        }
        const next = parseCursor(message.cursor);
        const previous = parseCursor(cursor);
        if (message.type !== 'remote.event' || !next || typeof message.data !== 'string' ||
            message.data.length > 65_536 || !Number.isInteger(message.count) ||
            message.count < 1 || message.count > 256) return retry(id);
        const reset = message.reset === 'cursor_unavailable' && !synchronized;
        if (!reset && previous?.epoch === next.epoch && Number(previous.seq) >= Number(next.seq)) return;
        if (!reset && previous && (previous.epoch !== next.epoch || Number(next.seq) !== Number(previous.seq) + 1)) return retry(id);
        if (!parts.length) { receiving = message.cursor; expectedParts = message.count; }
        if (receiving !== message.cursor || expectedParts !== message.count || message.part !== parts.length) return retry(id);
        size += message.data.length;
        if (size > 16 * 1024 * 1024) return retry(id);
        parts.push(message.data);
        if (!synchronized) {
          window.clearTimeout(timer);
          timer = window.setTimeout(() => retry(id), 12_000);
        }
        if (parts.length !== expectedParts) return;

        let entry;
        try { entry = JSON.parse(parts.join('')); } catch { return retry(id); }
        parts = [];
        size = 0;
        if ((!previous || reset) && !valid(entry?.snapshot)) return retry(id);
        if (!entry || !apply(entry)) return retry(id);
        cursor = receiving;
        if (reset) options.onRecoveryGap?.();
      });
      current.addEventListener('close', () => retry(id));
      current.addEventListener('error', () => retry(id));
    } catch (failure) { failed(id, failure); }
  };
  const resume = () => { if (document.visibilityState !== 'hidden') void connect(); };
  const offline = () => {
    if (authenticationRequired) return;
    ++generation;
    clear();
    options.onState('offline');
  };
  window.addEventListener('online', resume);
  window.addEventListener('offline', offline);
  document.addEventListener('visibilitychange', resume);
  void connect();
  return () => {
    disposed = true;
    ++generation;
    clear();
    window.removeEventListener('online', resume);
    window.removeEventListener('offline', offline);
    document.removeEventListener('visibilitychange', resume);
  };
}
