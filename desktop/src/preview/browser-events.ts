export interface ScopedBrowserEvent { readonly scope: string; readonly label: string }
export interface BrowserProcessEvent extends ScopedBrowserEvent {
  readonly kind: 'browser' | 'renderer' | 'unresponsive' | 'frame' | 'background'
  readonly recovery: 'rebuild' | 'reload' | 'none'
}
export type BrowserDownloadEvent = ScopedBrowserEvent & (
  { readonly kind: 'started'; readonly id: string; readonly name: string }
  | { readonly kind: 'progress'; readonly id: string; readonly received: number; readonly total: number }
  | { readonly kind: 'completed'; readonly id: string; readonly path: string }
  | { readonly kind: 'interrupted'; readonly id: string }
  | { readonly kind: 'rejected' }
)
export interface BrowserPermissionEvent extends ScopedBrowserEvent { readonly kind: number; readonly decision: 'denied' }
export interface BrowserDialogEvent extends ScopedBrowserEvent { readonly kind: string; readonly accepted: boolean }

function scoped(value: unknown): value is ScopedBrowserEvent & Record<string, unknown> {
  return typeof value === 'object' && value !== null
    && 'scope' in value && typeof value.scope === 'string'
    && 'label' in value && typeof value.label === 'string'
}

export function isBrowserProcessEvent(value: unknown): value is BrowserProcessEvent {
  return scoped(value) && typeof value.kind === 'string'
    && ['browser', 'renderer', 'unresponsive', 'frame', 'background'].includes(value.kind)
    && typeof value.recovery === 'string' && ['rebuild', 'reload', 'none'].includes(value.recovery)
}

export function isBrowserDownloadEvent(value: unknown): value is BrowserDownloadEvent {
  if (!scoped(value)) return false
  if (value.kind === 'rejected') return true
  if (typeof value.id !== 'string') return false
  switch (value.kind) {
    case 'started': return typeof value.name === 'string'
    case 'progress': return typeof value.received === 'number' && Number.isFinite(value.received) && value.received >= 0
      && typeof value.total === 'number' && Number.isFinite(value.total) && value.total >= -1
    case 'completed': return typeof value.path === 'string'
    case 'interrupted': return true
    default: return false
  }
}

export function isBrowserPermissionEvent(value: unknown): value is BrowserPermissionEvent {
  return scoped(value) && Number.isInteger(value.kind) && value.decision === 'denied'
}

export function isBrowserDialogEvent(value: unknown): value is BrowserDialogEvent {
  return scoped(value) && typeof value.kind === 'string' && typeof value.accepted === 'boolean'
}
