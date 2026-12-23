import { useState } from 'react';
import { ChevronRight, Eraser, Magnet } from 'lucide-react';
import { difference } from './modelMeasurement';
import type { Measurement } from './useModelMeasurement';

function format(value: number): string {
  return Number(value.toPrecision(9)).toString();
}

function compact(value: number): string {
  const text = Number(value.toPrecision(6)).toString();
  return text.length <= 9 ? text : value.toExponential(3);
}

export function ModelMeasurementPanel({ measurement, clear, toggleSnap, adjust }: {
  measurement: Measurement; clear: () => void; toggleSnap: () => void; adjust: (index: 0 | 1) => void;
}) {
  const [open, setOpen] = useState(false);
  const { points, snap, miss, editing } = measurement;
  const [a, b] = points;
  const result = a && b ? difference(a.point, b.point) : undefined;
  return (
    <div className="model-measure" role="group" aria-label="测量结果">
      <div className="model-measure__row">
        <button type="button" aria-label="测量详情" aria-expanded={open} title="测量详情和快捷键" className="model-measure__summary"
          onClick={() => setOpen(value => !value)}>
          <ChevronRight size={14} aria-hidden />
          {editing !== undefined ? <strong>重选 {'AB'[editing]} 点</strong> : result ? <>
            <strong aria-label="两点距离" title={String(result.length)}>{format(result.length)}</strong>
            <span>文件单位</span>
          </> : <strong>{a ? '选择 B 点' : '选择 A 点'}</strong>}
        </button>
        <button type="button" aria-pressed={snap} aria-label="吸附顶点" onClick={toggleSnap}
          title="优先吸附命中面上 10 像素内的最近顶点"><Magnet size={14} aria-hidden />吸附</button>
        <button type="button" onClick={clear} aria-label="清除测量" title="清除测量 (Delete)"
          disabled={!a && !miss}><Eraser size={14} aria-hidden />清除</button>
      </div>
      <div className="model-review__hint" role="status">
        {miss ? '未命中网格，请在模型表面重新选点' : editing !== undefined ? '点选新位置 · Esc 取消重选' : result ? (
          <span className="model-measure__delta" aria-label="三轴差值">
            {result.delta.map((value, i) => <span key={i} title={String(value)}>
              <b>Δ{'XYZ'[i]}</b> {compact(value)}
            </span>)}
          </span>
        ) : a ? `A · ${a.source === 'vertex' ? '顶点' : '表面'} (${a.point.map(format).join(', ')})`
          : '点选表面 · 方向键移动，回车选点 · Esc 退出'}
      </div>
      {open && <dl>
        {points.map(({ source, point }, i) => (
          <div key={i}>
            <dt><button type="button" aria-pressed={editing === i} onClick={() => adjust(i === 0 ? 0 : 1)}>
              重选 {'AB'[i]}
            </button></dt>
            <dd>{source === 'vertex' ? '顶点' : '表面'} ({point.join(', ')})</dd>
          </div>
        ))}
        {result && <div><dt>直线距离</dt><dd>{result.length} 文件单位</dd></div>}
        {result && <div><dt>B − A</dt><dd>{result.delta.join('，')}</dd></div>}
        <div><dt>坐标</dt><dd>文件坐标按 X、Y、Z 排列，线框模式仍取实体表面。</dd></div>
        <div><dt>吸附</dt><dd>优先取命中面上 10 像素内的可见顶点。</dd></div>
        <div><dt>快捷键</dt><dd>A / B 重选端点，Shift + 方向键微调，Home 居中，Delete 清除。</dd></div>
      </dl>}
    </div>
  );
}
