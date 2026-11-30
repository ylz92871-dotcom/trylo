import type { ReactElement } from 'react';
import { useEffect, useState } from 'react';
import { invalidateOfficePages, loadOfficePages } from '../../host-adapter/preview/office-pages';
import { PdfPreview } from './PdfPreview';
import { DocxPreview } from './DocxPreview';
import { XlsxPreview } from './XlsxPreview';
import { PptxPreview } from './PptxPreview';
import { PreviewFailure } from './PreviewFailure';

export function OfficePreview({ path, allowedRoot, kind }: {
  path: string; allowedRoot?: string; kind: 'docx' | 'xlsx' | 'pptx' | 'office';
}): ReactElement {
  const [mode, setMode] = useState<'pages' | 'basic'>('pages');
  const [revision, setRevision] = useState(0);
  const target = JSON.stringify([allowedRoot, path, kind]);
  const request = JSON.stringify([target, revision]);
  const [result, setResult] = useState<{ request: string; bytes?: Uint8Array; error?: string }>();
  const [readingTarget, setReadingTarget] = useState<string>();
  const pages = result?.request === request ? result : undefined;
  useEffect(() => {
    if (mode !== 'pages') return;
    const abort = new AbortController();
    setResult(undefined);
    if (!allowedRoot) { setResult({ request, error: '请先打开文件所在的项目目录。' }); return; }
    // Give a cached page result a chance to arrive before reading the source again.
    const readingTimer = kind === 'docx' ? window.setTimeout(() => setReadingTarget(target), 150) : undefined;
    void loadOfficePages(path, allowedRoot, abort.signal).then(
      (bytes) => {
        if (abort.signal.aborted) return;
        setReadingTarget(undefined);
        setResult({ request, bytes });
      },
      (error: unknown) => {
        if (abort.signal.aborted) return;
        if (kind === 'docx') setReadingTarget(target);
        setResult({ request, error: error instanceof Error ? error.message : String(error) });
      },
    ).finally(() => window.clearTimeout(readingTimer));
    return () => { abort.abort(); window.clearTimeout(readingTimer); };
  }, [path, allowedRoot, kind, mode, request, target]);
  const retry = (): void => {
    if (allowedRoot) invalidateOfficePages(path, allowedRoot);
    setRevision((n) => n + 1);
  };
  const readingWhilePreparing = mode === 'pages' && kind === 'docx' && !!allowedRoot && !pages?.bytes && readingTarget === target;
  const showWordReader = kind === 'docx' && (mode === 'basic' || readingWhilePreparing);
  const views = <div className="preview__office-views" role="group" aria-label="Office view">
    <button type="button" aria-pressed={mode === 'pages'} onClick={() => setMode('pages')}>{kind === 'pptx' ? '幻灯片' : '页面'}</button>
    {kind !== 'office' && <button type="button" aria-pressed={mode === 'basic'} onClick={() => setMode('basic')}>{kind === 'xlsx' ? '数据' : kind === 'docx' ? '阅读' : '基础预览'}</button>}
  </div>;
  const note = readingWhilePreparing ? '当前为阅读视图 · 文档内容已重排' : mode === 'pages' ? '只读页面 · 排版可能因字体与兼容性存在差异' : kind === 'xlsx' ? '仅单元格数据，不含图表与图片' : kind === 'docx' ? '阅读视图会重排内容；查看原始分页请切换页面' : '简化排版，完整内容请使用页面预览';
  return <div className="preview__paged preview__office" aria-label="Office preview">
    {mode === 'pages' && pages?.bytes ? <PdfPreview path={path} bytes={pages.bytes} presentation={kind === 'pptx' ? 'slides' : 'document'} toolbarStart={views} initialScale={kind === 'docx' || kind === 'office' ? 'auto' : 'page-width'} /> : <>
      <div className="preview__reader-toolbar">{views}</div>
      {readingWhilePreparing && <div className="preview__reader-toolbar preview__office-progress">
        <span role="status">{pages?.error || '正在准备页面，可以先阅读文档'}</span>
        {pages?.error && <button type="button" onClick={retry}>重试页面预览</button>}
      </div>}
      {showWordReader ? <DocxPreview path={path} allowedRoot={allowedRoot} />
        : mode === 'basic' ? kind === 'xlsx' ? <XlsxPreview path={path} allowedRoot={allowedRoot} /> : <PptxPreview path={path} allowedRoot={allowedRoot} />
        : pages?.error ? <PreviewFailure error={pages.error}><p><button type="button" onClick={retry}>重试页面预览</button>{kind !== 'office' && <> <button type="button" onClick={() => setMode('basic')}>{kind === 'xlsx' ? '查看单元格数据' : '切换基础预览'}</button></>}</p></PreviewFailure>
        : <div className="preview__converting" role="status"><span className="preview__spinner" /><strong>正在准备{kind === 'pptx' ? '幻灯片' : '页面'}</strong></div>}
    </>}
    <div className="preview__office-note" title={note}>{note}</div>
  </div>;
}
