import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, X } from 'lucide-react';
import type { ToolMessage } from './types';
import {
  extractViewedImageSpec,
  resolveWorkspaceImagePath,
  useViewedImageUrl,
  type ViewedImageSpec,
  type WorkspaceImageUrlState,
} from '../../tooling/use-workspace-image-url';

interface ResolvedViewedImageItem {
  readonly spec: ViewedImageSpec;
  readonly state: WorkspaceImageUrlState;
}

function ViewedImageLoader({
  spec,
  workspacePath,
  compact,
  onOpen,
}: {
  readonly spec: ViewedImageSpec;
  readonly workspacePath?: string;
  readonly compact: boolean;
  readonly onOpen: () => void;
}): JSX.Element {
  const { url, failed } = useViewedImageUrl(spec, workspacePath);

  if (url) {
    return (
      <figure className={`viewed-images__item${compact ? ' is-compact' : ''}`}>
        <button
          type="button"
          className="viewed-images__thumb"
          onClick={onOpen}
          title={spec.meta ? `${spec.path} · ${spec.meta}` : spec.path}
          aria-label={`预览图片 ${spec.fileName}`}
        >
          <img src={url} alt={spec.fileName} loading="lazy" />
        </button>
        <figcaption className="viewed-images__caption" title={spec.path}>
          {spec.fileName}
        </figcaption>
      </figure>
    );
  }

  return (
    <div
      className={`viewed-images__fallback${failed ? ' is-failed' : ''}`}
      title={spec.path}
    >
      <span className="viewed-images__fallback-name">{spec.fileName}</span>
      <span className="viewed-images__fallback-state">
        {failed ? '原图暂不可用' : '载入中…'}
      </span>
    </div>
  );
}

function ViewedImageViewerDialog({
  items,
  workspacePath,
  activeIndex,
  onChangeIndex,
  onClose,
  onOpenArtifact,
  onInspectTool,
}: {
  readonly items: readonly ViewedImageSpec[];
  readonly workspacePath?: string;
  readonly activeIndex: number | null;
  readonly onChangeIndex: (index: number) => void;
  readonly onClose: () => void;
  readonly onOpenArtifact?: (path: string) => void;
  readonly onInspectTool?: (toolId: string) => void;
}): JSX.Element | null {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const currentIndex = activeIndex !== null && activeIndex >= 0 && activeIndex < items.length
    ? activeIndex
    : 0;
  const activeSpec = activeIndex !== null ? items[currentIndex] : undefined;
  const [dimensions, setDimensions] = useState<{ id: string; width: number; height: number } | null>(null);

  useEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    if (activeIndex !== null) {
      if (!el.open && typeof el.showModal === 'function') {
        el.showModal();
      }
    } else if (el.open) {
      el.close();
    }
  }, [activeIndex]);

  useEffect(() => {
    if (activeIndex === null || items.length <= 1) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        onChangeIndex((currentIndex - 1 + items.length) % items.length);
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        onChangeIndex((currentIndex + 1) % items.length);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeIndex, currentIndex, items.length, onChangeIndex]);

  if (!activeSpec) return null;

  const resolvedFilePath = resolveWorkspaceImagePath(activeSpec.path, workspacePath);
  const activeDim = dimensions?.id === activeSpec.id
    ? `${dimensions.width} × ${dimensions.height}`
    : activeSpec.meta;

  return (
    <dialog
      ref={dialogRef}
      className="viewed-images__viewer"
      aria-label={activeSpec ? `图片原图：${activeSpec.fileName}` : '查看图片'}
      onClose={onClose}
      onCancel={onClose}
      onClick={(event) => {
        if (event.target === dialogRef.current) onClose();
      }}
    >
      <ViewedImageDialogBody
        spec={activeSpec}
        workspacePath={workspacePath}
        resolvedFilePath={resolvedFilePath}
        dimensionLabel={activeDim}
        count={items.length}
        index={currentIndex}
        onPrev={() => onChangeIndex((currentIndex - 1 + items.length) % items.length)}
        onNext={() => onChangeIndex((currentIndex + 1) % items.length)}
        onClose={onClose}
        onOpenArtifact={onOpenArtifact}
        onInspectTool={onInspectTool}
        onLoadedDimensions={(width, height) =>
          setDimensions({ id: activeSpec.id, width, height })
        }
      />
    </dialog>
  );
}

function ViewedImageDialogBody({
  spec,
  workspacePath,
  resolvedFilePath,
  dimensionLabel,
  count,
  index,
  onPrev,
  onNext,
  onClose,
  onOpenArtifact,
  onInspectTool,
  onLoadedDimensions,
}: {
  readonly spec: ViewedImageSpec;
  readonly workspacePath?: string;
  readonly resolvedFilePath?: string;
  readonly dimensionLabel?: string;
  readonly count: number;
  readonly index: number;
  readonly onPrev: () => void;
  readonly onNext: () => void;
  readonly onClose: () => void;
  readonly onOpenArtifact?: (path: string) => void;
  readonly onInspectTool?: (toolId: string) => void;
  readonly onLoadedDimensions: (width: number, height: number) => void;
}): JSX.Element {
  const { url, failed } = useViewedImageUrl(spec, workspacePath);

  return (
    <div className="viewed-images__viewer-frame">
      <header className="viewed-images__viewer-bar">
        <div className="viewed-images__viewer-meta" title={spec.path}>
          <span className="viewed-images__viewer-name">{spec.fileName}</span>
          {dimensionLabel && (
            <span className="viewed-images__viewer-dims">{dimensionLabel}</span>
          )}
          {count > 1 && (
            <span className="viewed-images__viewer-pager">
              {index + 1} / {count}
            </span>
          )}
        </div>
        <div className="viewed-images__viewer-actions">
          {onInspectTool && (
            <button
              type="button"
              className="viewed-images__viewer-action"
              onClick={() => {
                onClose();
                onInspectTool(spec.id);
              }}
            >
              工具详情
            </button>
          )}
          {onOpenArtifact && resolvedFilePath && (
            <button
              type="button"
              className="viewed-images__viewer-action"
              onClick={() => {
                onClose();
                onOpenArtifact(resolvedFilePath);
              }}
            >
              在面板打开
            </button>
          )}
          <button
            type="button"
            className="viewed-images__viewer-close"
            onClick={onClose}
            aria-label="关闭图片预览"
          >
            <X size={18} />
          </button>
        </div>
      </header>

      <div className="viewed-images__viewer-stage">
        {count > 1 && (
          <button
            type="button"
            className="viewed-images__viewer-nav viewed-images__viewer-nav--prev"
            onClick={onPrev}
            aria-label="上一张图片"
          >
            <ChevronLeft size={18} />
          </button>
        )}

        {url ? (
          <img
            src={url}
            alt={spec.fileName}
            onLoad={(event) => {
              const img = event.currentTarget;
              if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                onLoadedDimensions(img.naturalWidth, img.naturalHeight);
              }
            }}
          />
        ) : (
          <div className="viewed-images__viewer-empty">
            {failed ? '原图暂不可用或已移出工作区' : '正在载入原图…'}
          </div>
        )}

        {count > 1 && (
          <button
            type="button"
            className="viewed-images__viewer-nav viewed-images__viewer-nav--next"
            onClick={onNext}
            aria-label="下一张图片"
          >
            <ChevronRight size={18} />
          </button>
        )}
      </div>
    </div>
  );
}

/**
 * Quiet Codex-style inline thumbnail strip + modal lightbox for `view_image` tool calls.
 * Serves both Code & Work modes and inline/side process surfaces identically.
 */
export function ViewedImageStrip({
  tools,
  workspacePath,
  compact = false,
  onOpenArtifact,
  onInspectTool,
}: {
  readonly tools: readonly ToolMessage[];
  readonly workspacePath?: string;
  readonly compact?: boolean;
  readonly onOpenArtifact?: (path: string) => void;
  readonly onInspectTool?: (toolId: string) => void;
}): JSX.Element | null {
  const specs = useMemo(() => {
    const out: ViewedImageSpec[] = [];
    for (const tool of tools) {
      const spec = extractViewedImageSpec(tool);
      if (spec) out.push(spec);
    }
    return out;
  }, [tools]);

  const [activeIndex, setActiveIndex] = useState<number | null>(null);

  if (specs.length === 0) return null;

  return (
    <div
      className={`viewed-images${compact ? ' viewed-images--compact' : ''}`}
      aria-label="查看的图片预览"
    >
      <div className="viewed-images__strip" data-multiple={specs.length > 1}>
        {specs.map((spec, index) => (
          <ViewedImageLoader
            key={spec.id}
            spec={spec}
            workspacePath={workspacePath}
            compact={compact}
            onOpen={() => setActiveIndex(index)}
          />
        ))}
      </div>
      <ViewedImageViewerDialog
        items={specs}
        workspacePath={workspacePath}
        activeIndex={activeIndex}
        onChangeIndex={setActiveIndex}
        onClose={() => setActiveIndex(null)}
        onOpenArtifact={onOpenArtifact}
        onInspectTool={onInspectTool}
      />
    </div>
  );
}

export type { ResolvedViewedImageItem };
