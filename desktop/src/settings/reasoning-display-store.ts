import { useSyncExternalStore } from 'react';

export type ReasoningDisplayMode = 'inline' | 'side';

const KEY = 'trylo.reasoning.display.v1';
const listeners = new Set<() => void>();

let mode: ReasoningDisplayMode = 'inline';
try {
  const saved = localStorage.getItem(KEY);
  if (saved === 'side' || saved === 'inline') mode = saved;
} catch {
  /* A restricted webview can still use a session preference. */
}

function notify(): void {
  listeners.forEach((listener) => listener());
}

export function getReasoningDisplayMode(): ReasoningDisplayMode {
  return mode;
}

export function setReasoningDisplayMode(next: ReasoningDisplayMode): void {
  if (mode === next) return;
  mode = next;
  try {
    localStorage.setItem(KEY, next);
  } catch {
    /* Session fallback when storage is unavailable. */
  }
  notify();
}

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if (event.key !== KEY) return;
    mode = event.newValue === 'side' ? 'side' : 'inline';
    notify();
  });
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useReasoningDisplayMode(): ReasoningDisplayMode {
  return useSyncExternalStore(subscribe, getReasoningDisplayMode);
}
