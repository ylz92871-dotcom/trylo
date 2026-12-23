import { useEffect, useMemo, useState } from 'react';
import { hostAdapter } from '../host-adapter';

type Observation = { readonly size: number; readonly modifiedMs: number; readonly isFile: boolean; readonly isSymlink?: boolean };
type FileState =
  | { readonly status: 'waiting' }
  | { readonly status: 'ready'; readonly version: string }
  | { readonly status: 'error'; readonly message: string };

const WAITING: FileState = { status: 'waiting' };
const STABLE_MS = 400;
const PENDING_POLL_MS = 200;
const READY_POLL_MS = 1000;
const ERROR_GRACE_MS = 1400;
const hostStat = (file: string): Promise<Observation> => hostAdapter.fs.statFile(file);
const monotonicNow = (): number => performance.now();

export function useStablePreviewFile(
  path: string, allowedRoot: string | undefined, enabled: boolean,
  stat: (path: string) => Promise<Observation> = hostStat,
  now: () => number = monotonicNow,
): FileState & { readonly retry: () => void } {
  const [attempt, setAttempt] = useState(0);
  const key = JSON.stringify([path, allowedRoot, attempt, enabled]);
  const owner = useMemo(() => ({ key }), [key]);
  const [sample, setSample] = useState<{ owner: typeof owner; file: FileState }>();

  useEffect(() => {
    if (!enabled) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let candidate: { stamp: string; since: number } | undefined;
    let unavailableAt: number | undefined;
    let version = 0;
    let last: FileState = WAITING;
    const show = (next: FileState): void => {
      if (last.status === next.status && next.status !== 'ready') return;
      last = next;
      setSample({ owner, file: next });
    };

    const probe = async (): Promise<void> => {
      try {
        const file = await stat(path);
        if (disposed) return;
        if (!(file.isFile || file.isSymlink) || file.size === 0) throw new Error('文件尚不可读取或仍在写入。');

        unavailableAt = undefined;
        const observedAt = now();
        const stamp = JSON.stringify([file.size, file.modifiedMs]);
        if (candidate?.stamp !== stamp) {
          candidate = { stamp, since: observedAt };
          show(WAITING);
        } else if (last.status !== 'ready' && observedAt - candidate.since >= STABLE_MS) {
          show({ status: 'ready', version: key + ':' + ++version });
        }
      } catch (error) {
        if (disposed) return;
        candidate = undefined;
        const observedAt = now();
        unavailableAt ??= observedAt;
        if (observedAt - unavailableAt >= ERROR_GRACE_MS) {
          show({ status: 'error', message: error instanceof Error ? error.message : String(error) });
        } else {
          show(WAITING);
        }
      }
      // A new write tears down its renderer. A replaced file can then recover
      // without a manual reload.
      timer = setTimeout(() => void probe(), last.status === 'waiting' ? PENDING_POLL_MS : READY_POLL_MS);
    };
    void probe();
    return () => { disposed = true; clearTimeout(timer); };
  }, [enabled, key, now, owner, path, stat]);

  const file = !enabled ? { status: 'ready' as const, version: key } : sample?.owner === owner ? sample.file : WAITING;
  return { ...file, retry: () => setAttempt(previous => previous + 1) };
}
