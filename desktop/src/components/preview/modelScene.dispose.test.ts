import { afterEach, expect, it, vi } from 'vitest';
import { BoxGeometry, Group, Line, LineBasicMaterial, Mesh, MeshBasicMaterial, Texture } from 'three';
import { disposeModelObject } from './modelScene';

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it('releases shared model geometry, texture sources and line resources once', () => {
  class Bitmap { close = vi.fn(); }
  vi.stubGlobal('ImageBitmap', Bitmap);
  const source = new Bitmap();
  const texture = new Texture(source as unknown as ImageBitmap);
  const material = new MeshBasicMaterial({ map: texture, alphaMap: texture.clone() });
  const geometry = new BoxGeometry();
  const lines = new Line(new BoxGeometry(), new LineBasicMaterial());
  const root = new Group();
  root.add(new Mesh(geometry, material), new Mesh(geometry, material), lines);
  const dispose = [geometry, material, texture, material.alphaMap!, lines.geometry, lines.material]
    .map(value => vi.spyOn(value, 'dispose'));
  disposeModelObject(root);
  for (const release of dispose) expect(release).toHaveBeenCalledOnce();
  expect(source.close).toHaveBeenCalledOnce();
});
