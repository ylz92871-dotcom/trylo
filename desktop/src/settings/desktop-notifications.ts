/** Desktop notification preferences (native OS toasts).
 *
 *  Persisted inside `TryloSettings.desktopNotifications`. The master switch
 *  gates every event family; each family can then be muted on its own, and
 *  `onlyWhenBackground` keeps toasts quiet while the user is already looking
 *  at the window. */
export interface DesktopNotificationSettings {
  readonly enabled: boolean;
  /** Approval / permission requests waiting for the user. */
  readonly approvals: boolean;
  /** Structured questions (`input_request`) waiting for an answer. */
  readonly inputRequests: boolean;
  /** A run finished or failed. Cancelled runs never notify. */
  readonly runFinished: boolean;
  /** Suppress toasts while the Trylo window is visible and focused. */
  readonly onlyWhenBackground: boolean;
}

export const DEFAULT_DESKTOP_NOTIFICATIONS: DesktopNotificationSettings = {
  enabled: true,
  approvals: true,
  inputRequests: true,
  runFinished: true,
  onlyWhenBackground: true,
};

function boolField(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

/** Field-tolerant parse: malformed or missing fields fall back individually,
 *  matching how every other settings group migrates stored user data. */
export function desktopNotifications(value: unknown): DesktopNotificationSettings {
  const stored =
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  return {
    enabled: boolField(stored['enabled'], DEFAULT_DESKTOP_NOTIFICATIONS.enabled),
    approvals: boolField(stored['approvals'], DEFAULT_DESKTOP_NOTIFICATIONS.approvals),
    inputRequests: boolField(stored['inputRequests'], DEFAULT_DESKTOP_NOTIFICATIONS.inputRequests),
    runFinished: boolField(stored['runFinished'], DEFAULT_DESKTOP_NOTIFICATIONS.runFinished),
    onlyWhenBackground: boolField(
      stored['onlyWhenBackground'],
      DEFAULT_DESKTOP_NOTIFICATIONS.onlyWhenBackground,
    ),
  };
}

/** Whether an event may raise a toast right now. `foreground` means the
 *  Trylo window is visible and focused. */
export function desktopNotificationAllowed(
  settings: DesktopNotificationSettings,
  foreground: boolean,
): boolean {
  if (!settings.enabled) return false;
  return !settings.onlyWhenBackground || !foreground;
}