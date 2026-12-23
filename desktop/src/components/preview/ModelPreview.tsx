import { useEffect, useState, type ReactElement } from 'react';
import { BoxSelect, ChevronRight, Grid2X2, RotateCcw, Ruler, Scan } from 'lucide-react';
import { useModelPreview } from './useModelPreview';
import { useModelMeasurement } from './useModelMeasurement';
import { ModelMeasurementPanel } from './ModelMeasurementPanel';
import { ModelGuides } from './ModelGuides';
import type { ModelPreviewProps, ModelSceneSummary } from './modelPreviewController';

export type {
  ModelPreviewProps, ModelPreviewController, ModelPreviewState, ModelPreviewCapture,
  ModelCameraPreset, ModelCameraPose, ModelCaptureOptions, ModelPreviewRevision, ModelVector, ModelSceneSummary,
} from './modelPreviewController';

const views = [
  ['isometric', '等轴', '沿 XYZ 等角方向观察'],
  ['front', '正视', '从 +Z 方向观察'],
  ['right', '右视', '从 +X 方向观察'],
  ['top', '俯视', '从 +Y 方向观察'],
] as const;

function measure(value: number): string {
  return Number(value.toPrecision(6)).toString();
}

function LoadError({ message = '' }: { message?: string }) {
  let hint: string | undefined;
  if (message === 'model_preview_file_changed_before_render') {
    hint = '文件已更新，请等待最新版本同步，或重新打开模型。';
  } else if (message === 'model_preview_signature_verification_unavailable') {
    hint = '当前窗口无法校验文件版本，请在桌面端重新打开。';
  } else if (/bufferView|accessor|GLTFLoader/i.test(message)) {
    hint = '无法读取模型数据，请检查 GLB 或 glTF 文件及其配套资源。';
  } else if (/WebGL/i.test(message)) {
    hint = '无法启动 3D 渲染，请检查图形加速是否可用。';
  }
  return <>
    <strong>无法显示模型</strong>
    <span>{hint ?? message}</span>
    {hint && <details><summary>错误详情</summary>{message}</details>}
  </>;
}

function ModelFacts({ scene, path, linked }: { scene: ModelSceneSummary; path: string; linked: boolean }) {
  const { min, max } = scene.bounds;
  return (
    <details className="model-review__facts">
      <summary aria-label="模型信息">
        <ChevronRight size={14} aria-hidden />
        <span className="model-review__dimensions" aria-label="模型尺寸" title="世界坐标轴对齐包围盒 · 文件坐标单位">
          {['X', 'Y', 'Z'].map((axis, i) =>
            <span key={axis}><b>{axis}</b>{measure(max[i]! - min[i]!)}</span>)}
        </span>
        <span className="model-review__unit">文件单位</span>
      </summary>
      <dl>
        <dt>文件</dt><dd>{path}</dd>
        <dt>几何体</dt><dd>{scene.meshes.toLocaleString()} 个网格 · {scene.triangles.toLocaleString()} 个三角形 · {scene.vertices.toLocaleString()} 个顶点</dd>
        <dt>最小坐标</dt><dd>{min.map(measure).join('，')}</dd>
        <dt>最大坐标</dt><dd>{max.map(measure).join('，')}</dd>
        <dt>尺寸</dt><dd>沿世界 X、Y、Z 轴的包围盒尺寸，保留文件坐标单位。</dd>
        {linked && <><dt>模型截图</dt><dd>仅返回当前模型画面和版本信息，不包含界面和辅助线。</dd></>}
      </dl>
    </details>
  );
}

export function ModelPreview(props: ModelPreviewProps): ReactElement {
  const { mountRef, guidesRef, state, controller, pick } = useModelPreview(props);
  const [bounds, setBounds] = useState(false);
  useEffect(() => setBounds(false), [props.path, props.allowedRoot]);
  const ready = state.status === 'ready';
  const available = ready && props.interactive !== false && !!state.scene?.triangles;
  const tool = useModelMeasurement(mountRef, available ? state.readyVersion : null, pick);
  const { measurement } = tool;
  return (
    <div className="model-review" role="region" aria-label="3D preview" onKeyDown={tool.escape}>
      <div className="model-review__toolbar" role="group" aria-label="模型视角">
        <div className="model-review__views">
          {views.map(([key, label, title]) =>
            <button type="button" key={key} disabled={!ready} title={title}
              onClick={() => controller.setCamera(key)}>{label}</button>)}
        </div>
        <div className="model-review__tools">
          <button type="button" aria-label="完整取景" title="完整取景，保留方向" disabled={!ready}
            onClick={() => controller.setCamera('fit')}><Scan size={15} aria-hidden /><span>适配</span></button>
          <button type="button" aria-label="重置视角" title="重置视角" disabled={!ready}
            onClick={() => controller.setCamera('reset')}><RotateCcw size={15} aria-hidden /></button>
          <button type="button" aria-label="线框" title="切换线框" aria-pressed={state.wireframe}
            disabled={!ready} onClick={() => controller.setWireframe(!state.wireframe)}>
            <Grid2X2 size={15} aria-hidden /><span>线框</span>
          </button>
          <button type="button" aria-label="显示边界框" title="显示边界框" aria-pressed={bounds}
            disabled={!ready} onClick={() => setBounds(value => !value)}>
            <BoxSelect size={15} aria-hidden /><span>边界</span>
          </button>
          <button type="button" ref={tool.trigger} aria-label="两点测距" title="两点测距" aria-pressed={!!measurement}
            disabled={!available} onClick={event => tool.toggle(event.detail === 0)}>
            <Ruler size={15} aria-hidden /><span>测距</span>
          </button>
        </div>
      </div>
      <div className="model-review__stage" data-status={state.status}>
        <div ref={mountRef} className="model-review__canvas" {...tool.handlers} />
        <ModelGuides ref={guidesRef} bounds={bounds} points={measurement?.points} cursor={tool.cursor} />
        {state.status === 'loading' && <div className="model-review__notice" role="status">正在读取模型和材质…</div>}
        {state.status === 'error' && <div className="model-review__notice" role="alert">
          <LoadError message={state.message} />
          <button type="button" onClick={() => { void controller.reload().catch(() => {
            // The active load publishes its own error. Superseded reads stay silent.
          }); }}>重新加载</button>
        </div>}
      </div>
      {measurement ? (
        <ModelMeasurementPanel measurement={measurement} clear={tool.clear}
          toggleSnap={tool.toggleSnap} adjust={tool.adjust} />
      ) : <>
        {ready && state.scene && <ModelFacts scene={state.scene} path={state.path} linked={!!props.onController} />}
        <div className="model-review__hint">拖动旋转 · 右键平移 · 滚轮缩放</div>
      </>}
    </div>
  );
}
