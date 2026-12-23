import {
  InstancedMesh, Matrix4, Mesh, Raycaster, Vector2, Vector3,
  type Intersection, type Object3D, type PerspectiveCamera,
} from 'three';
import type { ModelVector } from './modelPreviewController';

export type ViewSize = { width: number; height: number };
export type Pixel = { x: number; y: number };
export type SurfaceSample = ViewSize & Pixel;
export interface SurfacePoint {
  readonly point: ModelVector;
  readonly source: 'surface' | 'vertex';
}

export function difference(a: ModelVector, b: ModelVector) {
  const delta: ModelVector = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
  return { delta, length: Math.hypot(...delta) };
}

export function projectPoint(point: ModelVector, camera: PerspectiveCamera, size: ViewSize): Pixel | undefined {
  const p = new Vector3(...point).project(camera);
  if (!Number.isFinite(p.x + p.y + p.z) || p.z < -1 || p.z > 1) return;
  return { x: (1 + p.x) * size.width / 2, y: (1 - p.y) * size.height / 2 };
}

type Corners = readonly [ModelVector, ModelVector, ModelVector];

function worldCorners(hit: Intersection<Mesh>): Corners | undefined {
  const { object, face, instanceId } = hit;
  if (!face) return;
  const transform = object.matrixWorld.clone();
  if (object instanceof InstancedMesh && instanceId !== undefined) {
    const instance = new Matrix4();
    object.getMatrixAt(instanceId, instance);
    transform.multiply(instance);
  }
  const vertex = (index: number): ModelVector =>
    object.getVertexPosition(index, new Vector3()).applyMatrix4(transform).toArray();
  return [vertex(face.a), vertex(face.b), vertex(face.c)];
}

function nearestVertex(corners: Corners, camera: PerspectiveCamera, sample: SurfaceSample): ModelVector | undefined {
  // A screen-space tolerance follows display zoom and does not invent a file
  // unit. Restrict the candidates to the actual first surface under the ray.
  let distance = 10;
  let closest: ModelVector | undefined;
  for (const vertex of corners) {
    const pixel = projectPoint(vertex, camera, sample);
    if (!pixel || pixel.x < 0 || pixel.y < 0 || pixel.x > sample.width || pixel.y > sample.height) continue;
    const d = Math.hypot(pixel.x - sample.x, pixel.y - sample.y);
    if (d <= distance) {
      distance = d;
      closest = vertex;
    }
  }
  return closest;
}

/** Raycast the loaded geometry in the same world coordinates as the scene
 * summary. Wireframe changes only the drawing style, never the measured mesh. */
export function pickSurface(
  root: Object3D, camera: PerspectiveCamera, sample: SurfaceSample, snap: boolean,
): SurfacePoint | undefined {
  const { x, y, width, height } = sample;
  if (!(width > 0 && height > 0 && x >= 0 && x <= width && y >= 0 && y <= height)) return;
  const meshes: Mesh[] = [];
  root.traverseVisible(child => { if (child instanceof Mesh) meshes.push(child); });
  const ray = new Raycaster();
  ray.layers.mask = camera.layers.mask;
  const firstVisible = (pixel: Pixel): Intersection<Mesh> | undefined => {
    ray.setFromCamera(new Vector2(2 * pixel.x / width - 1, 1 - 2 * pixel.y / height), camera);
    return ray.intersectObjects<Mesh>(meshes, false).find(hit => {
      const material = hit.object.material;
      const face = Array.isArray(material) ? material[hit.face?.materialIndex ?? 0] : material;
      return face?.visible && !(face.transparent && face.opacity === 0)
        && !!projectPoint(hit.point.toArray(), camera, sample);
    });
  };

  const hit = firstVisible(sample);
  if (!hit) return;
  const corners = worldCorners(hit);
  if (!corners) return;
  const vertex = snap ? nearestVertex(corners, camera, sample) : undefined;
  if (vertex) {
    // Only a nearby vertex incurs a second ray. The pointer can see a face
    // while an overlapping part hides its corner.
    const pixel = projectPoint(vertex, camera, sample);
    const surface = pixel && firstVisible(pixel);
    const distance = new Vector3(...vertex).distanceTo(ray.ray.origin);
    if (!surface || surface.distance >= distance * (1 - 32 * Number.EPSILON)) {
      return { point: vertex, source: 'vertex' };
    }
  }

  const point = hit.point.toArray();
  // Preserve the exact coordinate of an axis-aligned plane. A tolerance
  // here would also flatten real steps between closely spaced surfaces.
  const [a, b, c] = corners;
  for (const axis of [0, 1, 2] as const) {
    if (a[axis] === b[axis] && b[axis] === c[axis]) point[axis] = a[axis];
  }
  return { point, source: 'surface' };
}
