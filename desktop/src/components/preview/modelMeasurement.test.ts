import { describe, expect, it } from 'vitest';
import {
  BoxGeometry, DoubleSide, Group, InstancedMesh, Matrix4, Mesh, MeshBasicMaterial,
  PerspectiveCamera, PlaneGeometry, Vector3,
} from 'three';
import { difference, pickSurface, projectPoint } from './modelMeasurement';

const viewport = { width: 500, height: 500 };
const center = { ...viewport, x: 250, y: 250 };

function front() {
  const camera = new PerspectiveCamera(90, 1, .1, 100);
  camera.position.set(0, 0, 10);
  camera.lookAt(0, 0, 0);
  camera.updateMatrixWorld();
  return camera;
}

describe('surface measurements in imported scene coordinates', () => {
  it('measures signed B minus A and straight-line distance without an assumed unit', () => {
    expect(difference([1, 9, -2], [-2, 13, -14])).toEqual({ delta: [-3, 4, -12], length: 13 });
    expect(difference([1, 1, 1], [1, 1, 1])).toEqual({ delta: [0, 0, 0], length: 0 });
    expect(difference([.01, .02, .03], [.014, .017, .03]).length).toBeCloseTo(.005, 12);
  });

  it('hits the nearest rendered surface and respects visibility, clipping, and wireframe', () => {
    const camera = front();
    const scene = new Group();
    const part = new Mesh(new PlaneGeometry(4, 4), new MeshBasicMaterial({ wireframe: true }));
    const hidden = new Group();
    const hiddenMesh = part.clone();
    hidden.position.z = 6;
    hidden.add(hiddenMesh);
    hidden.visible = false;
    const transparent = new Mesh(new PlaneGeometry(4, 4), new MeshBasicMaterial({ transparent: true, opacity: 0 }));
    transparent.position.z = 4;
    const back = new Mesh(new BoxGeometry(5, 5, 2));
    back.position.z = -3;
    scene.add(back, part, hidden, transparent);
    scene.updateMatrixWorld();
    const hit = pickSurface(scene, camera, center, false);
    expect(hit).toEqual({ point: [0, 0, 0], source: 'surface' });
    part.material.visible = false;
    expect(pickSurface(scene, camera, center, false)?.point[2]).toBeCloseTo(-2);
    camera.far = 11;
    camera.updateProjectionMatrix();
    expect(pickSurface(scene, camera, center, false)).toBeUndefined();
    expect(pickSurface(scene, camera, { ...center, x: 0 }, true)).toBeUndefined();
  });

  it('transforms the selected instance and only snaps to nearby vertices on the hit face', () => {
    const camera = front();
    const group = new Group();
    group.position.set(-2, 1, 0);
    const part = new InstancedMesh(new PlaneGeometry(2, 2), new MeshBasicMaterial({ side: DoubleSide }), 2);
    part.setMatrixAt(0, new Matrix4().makeTranslation(25, 0, 0));
    part.setMatrixAt(1, new Matrix4().makeTranslation(2, -1, 0));
    part.scale.set(1, 2, 1);
    group.add(part);
    group.updateMatrixWorld(true);
    const sample = { ...center, x: 229, y: 228 };
    const hit = pickSurface(group, camera, sample, true);
    expect(hit).toEqual({ point: [-1, 1, 0], source: 'vertex' });
    const direct = pickSurface(group, camera, sample, false);
    expect(direct?.source).toBe('surface');
    expect(direct?.point[0]).toBeCloseTo(-.84);
    expect(direct?.point[1]).toBeCloseTo(.88);
    expect(pickSurface(group, camera, center, true)?.source).toBe('surface');
  });

  it('never snaps through a nearer part hiding the selected triangle corner', () => {
    const camera = front();
    const root = new Group();
    const face = new Mesh(new PlaneGeometry(2, 2));
    const cover = new Mesh(new PlaneGeometry(.12, .12));
    cover.position.set(-.5, .5, 5);
    root.add(face, cover);
    root.updateMatrixWorld(true);
    const sample = { ...center, x: 229, y: 229 };
    const hit = pickSurface(root, camera, sample, true);
    expect(hit?.source).toBe('surface');
    expect(hit?.point[0]).toBeCloseTo(-.84);
    cover.visible = false;
    expect(pickSurface(root, camera, sample, true)).toEqual({ point: [-1, 1, 0], source: 'vertex' });
  });

  it('does not report a false depth step on a flat face or erase an actual small step', () => {
    const width = 319;
    const height = 493.5;
    const camera = new PerspectiveCamera(45, width / height, .01, 10000);
    camera.position.set(0, 0, 65 + 1.12 * 60 * height / width / Math.tan(Math.PI / 8));
    camera.lookAt(0, 0, 32.5);
    camera.updateMatrixWorld();
    const plane = new Mesh(new PlaneGeometry(120, 84), new MeshBasicMaterial({ side: DoubleSide }));
    plane.position.z = 65;
    plane.updateMatrixWorld();
    const depths = [145, 178, 120, 87, 154].map(x =>
      pickSurface(plane, camera, { x, y: 254, width, height }, false)?.point[2]);
    expect(depths).toEqual([65, 65, 65, 65, 65]);
    plane.position.z += 1e-12;
    plane.updateMatrixWorld();
    expect(pickSurface(plane, camera, { x: 145, y: 254, width, height }, false)?.point[2]).toBe(65 + 1e-12);
  });

  it('projects in CSS pixels and hides points behind the eye', () => {
    const camera = front();
    const pixel = projectPoint([1, 2, 0], camera, viewport);
    expect(pixel?.x).toBeCloseTo(275);
    expect(pixel?.y).toBeCloseTo(200);
    expect(projectPoint([0, 0, 12], camera, viewport)).toBeUndefined();
    const part = new Mesh(new PlaneGeometry(2, 2));
    part.position.copy(new Vector3(0, 0, 0));
    expect(pickSurface(part, camera, { ...center, width: 0 }, true)).toBeUndefined();
  });
});
