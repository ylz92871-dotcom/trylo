import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react';
import { ArrowDown, ArrowUp, Copy, ListVideo, Plus, Square, Trash2, Undo2 } from 'lucide-react';
import { audition, cutTime, editList, millis, projectRanges, reviewNotes, type Cut } from './video-cut-list';
import { useReaderNotice } from './SourceReaderTools';

interface Props {
  readonly path: string;
  readonly project?: string;
  readonly active: boolean;
  readonly time: number;
  readonly duration: number;
  readonly media: HTMLMediaElement;
  readonly container: HTMLDivElement;
  readonly seek: (time: number) => void;
}

export function VideoCutPanel({ active, path, project, media, time, duration, container, seek }: Props): ReactElement | null {
  const [start, setStart] = useState(0);
  const [end, setEnd] = useState(duration);
  const [items, setItems] = useState<readonly Cut[]>([]);
  const [previous, setPrevious] = useState<readonly Cut[]>();
  const [note, setNote] = useState('');
  const [editing, setEditing] = useState<number>();
  const [playing, setPlaying] = useState<number>();
  const [notice, setNotice] = useReaderNotice();
  const [manual, setManual] = useState('');
  const cancel = useRef<(() => void) | undefined>(undefined);
  const copyId = useRef(0);
  const stop = useCallback(() => {
    cancel.current?.(); cancel.current = undefined; setPlaying(undefined);
  }, []);
  const mark = useCallback((input: boolean) => {
    stop();
    const position = Math.min(duration, millis(media.currentTime));
    if (input) setStart(position);
    else setEnd(position);
  }, [duration, media, stop]);

  useEffect(() => {
    if (!active) return;
    const key = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.metaKey || event.altKey || event.isComposing ||
        (event.target as HTMLElement).closest('input:not([type="range"]),textarea,select,[contenteditable="true"]')) return;
      if (!['i', 'o'].includes(event.key.toLowerCase())) return;
      event.preventDefault(); event.stopPropagation(); mark(event.key.toLowerCase() === 'i');
    };
    container.addEventListener('keydown', key);
    return () => { container.removeEventListener('keydown', key); copyId.current++; stop(); };
  }, [active, container, mark, stop]);

  if (!active) return null;
  const valid = end - start >= 1 / 60;
  const change = (next: readonly Cut[], undo = false) => {
    if (editing !== undefined) { setEditing(undefined); setNote(''); }
    stop(); setPrevious(undo ? undefined : items); setItems(next);
    copyId.current++; setManual(''); setNotice('');
  };
  const move = (i: number, offset: number) => {
    const next = items.slice();
    next.splice(i + offset, 0, ...next.splice(i, 1));
    change(next);
  };
  const copy = async (text: string) => {
    const id = ++copyId.current;
    try {
      await navigator.clipboard.writeText(text);
      if (id === copyId.current) { setNotice('已复制，粘贴到对话即可继续剪辑。'); setManual(''); }
    } catch {
      if (id === copyId.current) { setManual(text); setNotice('请选中下方文本复制。'); }
    }
  };
  const preview = () => {
    if (playing !== undefined) { stop(); return; }
    cancel.current = audition(media, items, setPlaying, failed => {
      cancel.current = undefined; setPlaying(undefined);
      if (failed) setNotice('连播已中断，请检查视频是否能正常播放。');
    });
  };
  const total = items.reduce((sum, item) => sum + item.end - item.start, 0);
  const percent = (t: number) => Math.max(0, Math.min(100, t * 100 / duration)) + '%';
  return <div className="cut-panel" role="group" aria-label="视频选段">
    <div className="cut-panel__marks">
      <button onClick={() => mark(true)} type="button" title="将当前播放位置设为入点 (I)" aria-label="设入点"><b>入</b>{cutTime(start)} <kbd>I</kbd></button>
      <button onClick={() => mark(false)} type="button" title="将当前播放位置设为出点 (O)" aria-label="设出点"><b>出</b>{cutTime(end)} <kbd>O</kbd></button>
      <span>{valid ? cutTime(end - start) : end <= start ? '出点需晚于入点' : '请至少选取 17 毫秒'}</span>
    </div>
    <div className="cut-panel__rail">
      {valid && <i style={{ left: percent(start), width: percent(end - start) }} />}
      <span style={{ left: percent(time) }} />
      <input type="range" aria-label="选段入点" min={0} max={duration} value={start} step={.001}
        onChange={e => { stop(); setStart(+e.target.value); seek(+e.target.value); }} />
      <input type="range" aria-label="选段出点" min={0} max={duration} value={end} step={.001}
        onChange={e => { stop(); setEnd(+e.target.value); seek(+e.target.value); }} />
    </div>
    <div className="cut-panel__add">
      <input aria-label="区间批注" value={note} onChange={e => setNote(e.target.value)} placeholder="这段要怎么改？（选填）" />
      {editing !== undefined && <button type="button" onClick={() => {
        setEditing(undefined); setNote('');
      }}>取消</button>}
      <button type="button" disabled={!valid} onClick={() => {
        const cut = { start, end, note };
        change(editing === undefined ? [...items, cut] : items.map((row, i) => i === editing ? cut : row));
        setNote('');
      }}>{editing === undefined ? <><Plus size={14} />加入剪辑</> : '更新片段'}</button>
    </div>
    {!!items.length && <ol aria-label="剪辑顺序">{items.map((item, i) => <li key={i} aria-current={(playing ?? editing) === i}>
      <button type="button" className="cut-panel__range" aria-label={`定位第 ${i + 1} 段`}
        onClick={() => { stop(); media.pause(); seek(item.start); setStart(item.start); setEnd(item.end);
          setNote(item.note); setEditing(i); }}>
        <b>{i + 1}</b>{cutTime(item.start)} – {cutTime(item.end)} <span title={item.note}>{item.note}</span>
      </button>
      <button type="button" aria-label={`上移第 ${i + 1} 段`} disabled={!i} onClick={() => move(i, -1)}><ArrowUp size={14}/></button>
      <button type="button" aria-label={`下移第 ${i + 1} 段`} disabled={i === items.length - 1} onClick={() => move(i, 1)}><ArrowDown size={14}/></button>
      <button type="button" aria-label={`移除第 ${i + 1} 段`} onClick={() => change(items.filter((_, k) => k !== i))}><Trash2 size={14}/></button>
    </li>)}</ol>}
    <div className="cut-panel__actions">
      <button type="button" aria-label="撤销上次剪辑" disabled={!previous} onClick={() => previous && change(previous, true)}><Undo2 size={14}/></button>
      <span>{items.length ? `${items.length} 段 · ${cutTime(total)}` : '切换文件前请复制剪辑单'}</span>
      {items.length > 0 && <><button type="button" onClick={preview}>{playing === undefined
        ? <><ListVideo size={15}/>连播</> : <><Square size={13}/>停止</>}</button>
        {items.some(item => item.note.trim()) && <button type="button" onClick={() => void copy(reviewNotes(path, items))}>复制批注</button>}
        {project && <button type="button" title="按成片选区重剪源工程，粘贴给 video_revision"
          onClick={() => void copy(projectRanges(project, items))}>复制工程改剪</button>}
        <button type="button" title="按当前影片生成新的剪辑单"
          onClick={() => void copy(editList(path, items, media instanceof HTMLVideoElement ? media : undefined))}><Copy size={14}/>复制剪辑单</button></>}
    </div>
    {notice && <p role="status">{notice}</p>}
    {manual && <textarea readOnly aria-label="剪辑单文本" value={manual} onFocus={e => e.target.select()}/>}
  </div>;
}
