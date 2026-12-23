import { Box3, MathUtils, PerspectiveCamera, Vector3 } from 'three';

/** The bit pattern of each corner is also the edge index used by the viewport guides. */
export function boxCorners({ min, max }: Box3): Vector3[] {
  return Array.from({ length: 8 }, (_, i) =>
    new Vector3(i & 1 ? max.x : min.x, i & 2 ? max.y : min.y, i & 4 ? max.z : min.z));
}

/** Solve the perspective frustum inequalities at every box corner. A sphere
 * fit wastes most of a narrow side rail when the part stands upright. */
export function fitModelCamera(camera: PerspectiveCamera, bounds: Box3): void {
  if (bounds.isEmpty()) return;
  const center = bounds.getCenter(new Vector3());
  const radius = Math.max(bounds.getSize(new Vector3()).length() / 2, .001);
  const direction = camera.position.clone().sub(center);
  if (!direction.lengthSq()) direction.set(1.1, .7, 1.4);
  direction.normalize();
  camera.position.copy(center).addScaledVector(direction, radius);
  camera.lookAt(center);

  const inverse = camera.quaternion.clone().invert();
  const vertical = Math.tan(MathUtils.degToRad(camera.getEffectiveFOV()) / 2);
  const horizontal = vertical * camera.aspect;
  let distance = radius * .02;
  for (const corner of boxCorners(bounds)) {
    const { x, y, z } = corner.sub(center).applyQuaternion(inverse);
    const depth = Math.max(Math.abs(x) / horizontal, Math.abs(y) / vertical);
    distance = Math.max(distance, z + Math.max(1.12 * depth, radius * .02));
  }
  camera.position.copy(center).addScaledVector(direction, distance);
  camera.near = radius / 1000;
  camera.far = distance + radius * 100;
  camera.updateProjectionMatrix();
  camera.updateMatrixWorld();
}
