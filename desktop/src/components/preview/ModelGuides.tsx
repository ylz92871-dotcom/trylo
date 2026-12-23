import { forwardRef, useCallback, useImperativeHandle, useLayoutEffect, useRef } from 'react';
import { Vector3, type Box3, type PerspectiveCamera } from 'three';
import { boxCorners } from './modelCamera';
import { projectPoint, type Pixel, type SurfacePoint, type ViewSize } from './modelMeasurement';

export type ProjectGuides = (camera: PerspectiveCamera, box: Box3, size: ViewSize) => void;

const axes = ['X', 'Y', 'Z'];
const unitAxes = [new Vector3(1, 0, 0), new Vector3(0, 1, 0), new Vector3(0, 0, 1)];

function edges(camera: PerspectiveCamera, bounds: Box3, width: number, height: number): string {
  const points = boxCorners(bounds).map(corner => corner.project(camera));
  // Hide the guide if the near plane cuts the box instead of drawing mirrored edges.
  if (points.some(v => v.z < -1 || v.z > 1)) return '';
  const pixels = points.map(v => `${(v.x + 1) * width / 2},${(1 - v.y) * height / 2}`);
  return pixels.map((p, i) => [1, 2, 4].map(bit =>
    (i & bit) === 0 ? `M${p}L${pixels[i | bit]}` : '').join('')).join('');
}

/** Project on camera changes only. Measurement aids stay out of the model
 * graph, its mesh counts, and the bridge's model-only JPEG. */
interface ModelGuideProps {
  bounds: boolean;
  points?: readonly SurfacePoint[];
  cursor?: Pixel;
}

export const ModelGuides = forwardRef<ProjectGuides, ModelGuideProps>(function ModelGuides({ bounds, points, cursor }, ref) {
  const outline = useRef<SVGPathElement>(null);
  const compass = useRef<SVGGElement>(null);
  const markers = useRef<SVGSVGElement>(null);
  const line = useRef<SVGPathElement>(null);
  const lastView = useRef<{ camera: PerspectiveCamera; size: ViewSize }>();
  const projectSelection = useCallback((camera: PerspectiveCamera, size: ViewSize) => {
    const svg = markers.current;
    if (!points || !svg || !line.current) return;
    const projected = points.map(({ point }) => projectPoint(point, camera, size));
    const [a, b] = projected;
    line.current.setAttribute('d', a && b ? `M${a.x},${a.y}L${b.x},${b.y}` : '');
    for (const [i, point] of projected.entries()) {
      const pin = svg.children[i + 1];
      if (!pin) continue;
      pin.setAttribute('visibility', point ? 'visible' : 'hidden');
      if (!point) continue;
      pin.setAttribute('transform', `translate(${point.x},${point.y})`);
      const label = pin.querySelector('text');
      const left = a && b ? (a.x <= b.x) === (i === 0) : point.x > size.width / 2;
      label?.setAttribute('x', String(point.x < 20 || (!left && point.x < size.width - 20) ? 13 : -13));
      label?.setAttribute('y', String(point.y < 24 ? 14 : -12));
    }
  }, [points]);
  useLayoutEffect(() => {
    if (lastView.current) projectSelection(lastView.current.camera, lastView.current.size);
  }, [projectSelection]);

  useImperativeHandle(ref, () => (camera, box, size) => {
    lastView.current = { camera, size };
    projectSelection(camera, size);
    const path = outline.current;
    if (!path || !compass.current) return;
    path.setAttribute('d', edges(camera, box, size.width, size.height));

    const inverse = camera.quaternion.clone().invert();
    for (const [i, axis] of unitAxes.entries()) {
      const item = compass.current.children[i];
      if (!item) continue;
      const { x, y } = axis.clone().applyQuaternion(inverse);
      const length = Math.hypot(x, y);
      item.setAttribute('visibility', length > .18 ? 'visible' : 'hidden');
      const line = item.children[0];
      const label = item.children[1];
      line?.setAttribute('d', `M0,0 L${18 * x},${-18 * y}`);
      const offset = 18 + 8 / Math.max(length, .18);
      label?.setAttribute('x', String(offset * x));
      label?.setAttribute('y', String(-offset * y));
    }
  }, [projectSelection]);

  return (
    <div className="model-review__guides" aria-hidden="true">
      <svg className="model-review__box"><path visibility={bounds ? 'visible' : 'hidden'} ref={outline} /></svg>
      {!!points?.length && <svg className="model-measure__markers" ref={markers}>
        <path ref={line} />
        {points.map((point, i) => (
          <g key={i} data-source={point.source}>
            <circle r="4" />
            <text textAnchor="middle" dominantBaseline="central">{'AB'[i]}</text>
          </g>
        ))}
      </svg>}
      {cursor && <svg className="model-measure__cursor" viewBox="-14 -14 28 28"
        style={{ left: `${cursor.x * 100}%`, top: `${cursor.y * 100}%` }}>
        <path d="M-12 0H-4M12 0H4M0 -12V-4M0 12V4" />
      </svg>}
      <svg className="model-review__compass" viewBox="-34 -34 68 68">
        <g ref={compass}>
          {axes.map(axis => <g key={axis} data-axis={axis}>
            <path /><text textAnchor="middle" dominantBaseline="central">{axis}</text>
          </g>)}
        </g>
      </svg>
    </div>
  );
});
