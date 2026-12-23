// Trylo Desktop — native desktop notification bridge.
//
// Delivers OS toasts through the Rust `show_desktop_notification` command
// (notify-rust) and subscribes to click activations echoed back on
// `trylo://notification-activated`. Dynamic imports behind `isTauri()` keep
// browser mode and Vitest decoupled from `@tauri-apps/api`.

import { isTauri } from './tauri-detect';

export interface DesktopNotificationTarget {
  readonly projectKey: string;
  readonly conversationId: string;
}

export interface DesktopNotificationRequest {
  /** Stable per-event identity; the host echoes it back on activation. */
  readonly id: string;
  readonly title: string;
  readonly body: string;
  readonly target?: DesktopNotificationTarget;
}

export const DESKTOP_NOTIFICATION_ACTIVATED_EVENT = 'trylo://notification-activated';

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

/** Runtime-validate the event payload at the IPC boundary. */
function parseActivatedRequest(payload: unknown): DesktopNotificationRequest | null {
  if (!payload || typeof payload !== 'object') return null;
  const raw = payload as Record<string, unknown>;
  const id = nonEmptyString(raw['id']);
  const title = typeof raw['title'] === 'string' ? raw['title'] : undefined;
  const body = typeof raw['body'] === 'string' ? raw['body'] : undefined;
  if (!id || title === undefined || body === undefined) return null;

  const rawTarget = raw['target'];
  let target: DesktopNotificationTarget | undefined;
  if (rawTarget && typeof rawTarget === 'object') {
    const fields = rawTarget as Record<string, unknown>;
    const projectKey = nonEmptyString(fields['projectKey']);
    const conversationId = nonEmptyString(fields['conversationId']);
    if (projectKey && conversationId) target = { projectKey, conversationId };
  }
  return { id, title, body, ...(target ? { target } : {}) };
}

/** Show one native toast. Returns false outside Tauri or when the host rejects
 *  the call (older builds without the command); a missing toast is never an
 *  app error. */
export async function showDesktopNotification(
  request: DesktopNotificationRequest,
): Promise<boolean> {
  if (!isTauri()) return false;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('show_desktop_notification', { request });
    return true;
  } catch {
    return false;
  }
}

/** Subscribe to notification clicks. The host focuses the main window before
 *  echoing the request so the renderer only owns navigation. */
export function subscribeDesktopNotificationActivation(
  handler: (request: DesktopNotificationRequest) => void,
): () => void {
  if (!isTauri()) return () => {};

  let disposed = false;
  let unlisten: (() => void) | null = null;

  void (async () => {
    try {
      const { listen } = await import('@tauri-apps/api/event');
      if (disposed) return;
      const stop = await listen<unknown>(DESKTOP_NOTIFICATION_ACTIVATED_EVENT, (event) => {
        if (disposed) return;
        const request = parseActivatedRequest(event.payload);
        if (request) handler(request);
      });
      if (disposed) stop();
      else unlisten = stop;
    } catch {
      // Listener registration is best-effort; navigation simply stays manual.
    }
  })();

  return () => {
    disposed = true;
    unlisten?.();
    unlisten = null;
  };
}