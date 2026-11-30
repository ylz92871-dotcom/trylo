import { useEffect, useState } from 'react';
import type { ToolMessage } from '../components/chat/types';
import { readPreviewBinary } from '../host-adapter/preview/resources';
import { previewExtOf } from '../components/preview/previewKind';
import { previewImageFormat } from '../preview/image-format';
import { decodeRasterPage } from '../preview/providers/raster';
import { MAX_BINARY_BYTES, type BinaryRef } from './tool-result-content';
import { useGeneratedMediaUrl } from './use-generated-media-url';

export interface ViewedImageSpec {
  readonly id: string;
  readonly path: string;
  readonly fileName: string;
  readonly detail?: string;
  readonly meta?: string;
  readonly binaryRef?: BinaryRef;
  readonly status: ToolMessage['status'];
}

export interface WorkspaceImageUrlState {
  readonly url: string | null;
  readonly failed: boolean;
  readonly loading: boolean;
}

const VIEW_IMAGE_TOOL_PATTERN = /^(?:.*__)?view_image$/i;
const WINDOWS_OR_POSIX_ABSOLUTE_PATTERN = /^(?:[a-zA-Z]:[\\/]|\\\\|\/)/;

/** Returns true when a tool message comes from the `view_image` tool (direct or namespaced). */
export function isViewImageTool(message: ToolMessage): boolean {
  return VIEW_IMAGE_TOOL_PATTERN.test(message.tool.trim());
}

/** Resolve a workspace-relative path against `allowedRoot` so host canonicalization does not use process CWD. */
export function resolveWorkspaceImagePath(
  targetPath: string | undefined,
  allowedRoot: string | undefined,
): string | undefined {
  const trimmed = targetPath?.trim() ?? '';
  if (!trimmed || !allowedRoot) return undefined;
  const root = allowedRoot.trim().replace(/[\\/]+$/, '');
  if (!root) return undefined;
  if (WINDOWS_OR_POSIX_ABSOLUTE_PATTERN.test(trimmed)) return trimmed;
  const relative = trimmed.replace(/^(?:\.[\\/])+/, '');
  if (!relative) return undefined;
  return `${root}/${relative}`;
}

function parsePathFromOutputText(outputText: string | undefined): { path?: string; meta?: string } {
  if (!outputText) return {};
  const match = outputText.match(/^(.*?)\s*path=(".*")$/s);
  if (!match) return {};
  const prefix = match[1]?.trim();
  try {
    const parsed: unknown = JSON.parse(match[2] ?? '');
    if (typeof parsed === 'string' && parsed.trim()) {
      return { path: parsed.trim(), ...(prefix ? { meta: prefix } : {}) };
    }
  } catch {
    // Ignore malformed output tail; input path takes priority.
  }
  return {};
}

/** Extract path, display filename, and optional metadata from a `view_image` tool message. */
export function extractViewedImageSpec(message: ToolMessage): ViewedImageSpec | null {
  if (!isViewImageTool(message)) return null;
  const input = message.input;
  const rawInputPath =
    typeof input?.['path'] === 'string'
      ? input['path']
      : typeof input?.['file_path'] === 'string'
        ? input['file_path']
        : undefined;
  const fromOutput = parsePathFromOutputText(message.outputText);
  const resolved = (rawInputPath?.trim() || fromOutput.path || '').trim();
  const binaryRef = message.outputContent?.find(
    (block): block is Extract<NonNullable<ToolMessage['outputContent']>[number], { type: 'image' }> =>
      block.type === 'image',
  )?.ref;
  if (!resolved && !binaryRef) return null;
  const displayPath = resolved || binaryRef?.path || '';
  const fileName = displayPath.replace(/\\/g, '/').split('/').filter(Boolean).at(-1) ?? displayPath;
  const detail = typeof input?.['detail'] === 'string' && input['detail'].trim()
    ? input['detail'].trim()
    : undefined;

  return {
    id: message.id,
    path: displayPath,
    fileName,
    ...(detail ? { detail } : {}),
    ...(fromOutput.meta ? { meta: fromOutput.meta } : {}),
    ...(binaryRef ? { binaryRef } : {}),
    status: message.status,
  };
}

/**
 * Safely load bytes and mint a scoped blob URL for a workspace `view_image` target.
 * Containment is enforced by `readPreviewBinary` (`validate_target` / `containedPreviewFile`).
 */
export function useWorkspaceImageUrl(
  targetPath: string | undefined,
  allowedRoot: string | undefined,
  status?: ToolMessage['status'],
): WorkspaceImageUrlState {
  const resolvedPath = resolveWorkspaceImagePath(targetPath, allowedRoot);
  const doneEpoch = status === 'done' ? 1 : 0;
  const targetKey = resolvedPath && allowedRoot ? `${allowedRoot}\0${resolvedPath}` : '';
  const [loaded, setLoaded] = useState<{
    key: string;
    url: string | null;
    failed: boolean;
  }>({ key: '', url: null, failed: false });

  useEffect(() => {
    if (!targetKey || !resolvedPath || !allowedRoot) return;
    if (status === 'error' || status === 'interrupted') {
      setLoaded({ key: targetKey, url: null, failed: true });
      return;
    }

    let active = true;
    let objectUrl: string | undefined;
    const abort = new AbortController();

    void readPreviewBinary(resolvedPath, allowedRoot)
      .then(async (bytes) => {
        if (!active) return;
        if (bytes.length === 0 || bytes.length > MAX_BINARY_BYTES) {
          throw new Error('Image payload outside preview size bounds');
        }
        const extension = previewExtOf(resolvedPath);
        const format = previewImageFormat(extension, bytes.subarray(0, 8192));
        if (!format) {
          throw new Error('Unsupported image format');
        }
        const decoded = format.decoder
          ? await decodeRasterPage(bytes, format.decoder, 0, abort.signal)
          : undefined;
        if (!active) return;
        const blob = decoded?.blob ?? new Blob([bytes as BlobPart], { type: format.mime });
        objectUrl = URL.createObjectURL(blob);
        setLoaded({ key: targetKey, url: objectUrl, failed: false });
      })
      .catch(() => {
        if (!active) return;
        setLoaded((prev) =>
          prev.key === targetKey && prev.url ? prev : { key: targetKey, url: null, failed: true },
        );
      });

    return () => {
      active = false;
      abort.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [targetKey, resolvedPath, allowedRoot, status, doneEpoch]);

  if (!targetKey) {
    return {
      url: null,
      failed: Boolean(targetPath?.trim()),
      loading: false,
    };
  }
  if (status === 'error' || status === 'interrupted') {
    return { url: null, failed: true, loading: false };
  }
  if (loaded.key !== targetKey) {
    return { url: null, failed: false, loading: true };
  }
  return {
    url: loaded.url,
    failed: loaded.failed,
    loading: !loaded.url && !loaded.failed,
  };
}

/** Resolve either an embedded BinaryRef or a workspace path for a viewed image. */
export function useViewedImageUrl(
  spec: ViewedImageSpec,
  workspacePath: string | undefined,
): WorkspaceImageUrlState {
  const refUrl = useGeneratedMediaUrl(
    spec.binaryRef ?? EMPTY_REF,
    spec.binaryRef ? workspacePath : undefined,
  );
  const fileUrl = useWorkspaceImageUrl(
    spec.binaryRef ? undefined : spec.path,
    workspacePath,
    spec.status,
  );
  if (spec.binaryRef) {
    return {
      url: refUrl.url,
      failed: refUrl.failed,
      loading: !refUrl.url && !refUrl.failed,
    };
  }
  return fileUrl;
}

const EMPTY_REF: BinaryRef = {
  id: '',
  storage: 'ephemeral-tool-cache',
  path: '',
  mimeType: 'image/png',
  size: 0,
  sha256: '',
};
