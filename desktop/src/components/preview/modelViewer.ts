// One WebGL/OrbitControls lifetime; model replacements do not own the camera.
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { fitModelCamera } from './modelCamera';
import { pickSurface, type SurfaceSample } from './modelMeasurement';
import type { ProjectGuides } from './ModelGuides';
import { disposeModelObject } from './modelScene';
import { summarizeModelScene } from './modelSceneSummary';
import { paintModelViewportBackground } from './modelViewportBackground';
import type { ModelCameraPose, ModelCameraPreset, ModelCaptureOptions } from './modelPreviewController';

function vector(value: readonly number[]): THREE.Vector3 {
  if (value.length !== 3 || !value.every(Number.isFinite)) throw new Error('模型视角坐标必须是三个有限数值');
  return new THREE.Vector3(value[0], value[1], value[2]);
}

export function createModelViewer(mount: HTMLDivElement, project?: ProjectGuides) {
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(45, 1, .01, 100000);
  const controls = new OrbitControls(camera, renderer.domElement);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  mount.appendChild(renderer.domElement);
  scene.add(new THREE.HemisphereLight(0xffffff, 0x334455, 1.1));
  const sun = new THREE.DirectionalLight(0xffffff, 2.2);
  sun.position.set(1, 2, 3);
  scene.add(sun);

  let model: THREE.Object3D | undefined;
  let wireframe = false;
  let disposed = false;
  let box: THREE.Box3 | undefined;
  let autoFit = false;
  let hasPose = false;
  let viewport = { width: 1, height: 1 };

  // OrbitControls updates synchronously on input. A hidden conversation can
  // still request a fresh capture without running a permanent animation loop.
  const render = (): void => {
    if (disposed) return;
    renderer.render(scene, camera);
    if (box) project?.(camera, box, viewport);
  };
  const preserveView = (): void => { autoFit = false; };
  const fit = (): void => {
    if (!box) return;
    const direction = camera.position.clone().sub(controls.target);
    controls.target.copy(box.getCenter(new THREE.Vector3()));
    camera.position.copy(controls.target).add(direction);
    fitModelCamera(camera, box);
    autoFit = true;
    render();
  };
  const resize = (): void => {
    // CSS layout may be fractional. Only the drawing buffer has integer
    // dimensions. Picking, projection and the camera share the CSS rectangle.
    const rect = mount.getBoundingClientRect();
    const width = rect.width || mount.clientWidth || 1;
    const height = rect.height || mount.clientHeight || 1;
    viewport = { width, height };
    renderer.setSize(Math.max(1, Math.round(width)), Math.max(1, Math.round(height)), false);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    if (autoFit) fit();
    else render();
  };
  const setWireframe = (enabled: boolean): void => {
    wireframe = enabled;
    model?.traverse((object) => {
      const mesh = object as THREE.Mesh;
      if (!mesh.isMesh) return;
      for (const material of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
        if ('wireframe' in material) { material.wireframe = enabled; material.needsUpdate = true; }
      }
    });
    render();
  };
  const prepareReload = (): void => {
    // Retain the inspection pose, never a stale mesh while loading or in error.
    if (model) { scene.remove(model); disposeModelObject(model); model = undefined; }
    box = undefined;
    autoFit = false;
    render();
  };
  const clear = (): void => {
    prepareReload();
    hasPose = false;
    wireframe = false;
    camera.up.set(0, 1, 0);
    controls.target.set(0, 0, 0);
  };
  const setCamera = (view: ModelCameraPreset | ModelCameraPose): void => {
    if (!model) throw new Error('模型尚未就绪');
    if (typeof view === 'string') {
      if (view !== 'fit') {
        const directions = {
          front: [0, 0, 1], top: [0, 1, .0001], right: [1, 0, 0],
          isometric: [1, 1, 1], reset: [1.1, .7, 1.4],
        };
        camera.up.set(0, 1, 0);
        camera.position.copy(controls.target).add(vector(directions[view]));
      }
      fit();
      return;
    }
    const position = vector(view.position);
    const target = vector(view.target);
    const up = view.up ? vector(view.up) : camera.up.clone();
    if (position.distanceToSquared(target) === 0 || up.lengthSq() === 0) throw new Error('模型相机位置、目标与上方向无效');
    preserveView();
    camera.position.copy(position);
    camera.up.copy(up).normalize();
    controls.target.copy(target);
    camera.lookAt(target);
    camera.updateMatrixWorld();
    render();
  };
  const pose = (): ModelCameraPose => ({
    position: camera.position.toArray(), target: controls.target.toArray(), up: camera.up.toArray(),
  });

  resize();
  renderer.domElement.addEventListener('webglcontextrestored', render);
  controls.addEventListener('start', preserveView);
  controls.addEventListener('change', render);
  const observer = new ResizeObserver(resize);
  observer.observe(mount);

  return {
    setModel(object: THREE.Object3D) {
      const nextBox = new THREE.Box3().setFromObject(object);
      if (nextBox.isEmpty() || [...nextBox.min.toArray(), ...nextBox.max.toArray()].some((value) => !Number.isFinite(value))) {
        disposeModelObject(object);
        throw new Error('模型没有可显示的有效几何体');
      }
      const previous = model;
      model = object;
      box = nextBox;
      scene.add(object);
      if (previous) {
        autoFit = false;
        scene.remove(previous);
        disposeModelObject(previous);
      }
      if (!hasPose) {
        const center = box.getCenter(new THREE.Vector3());
        controls.target.copy(center);
        const size = box.getSize(new THREE.Vector3());
        const span = Math.max(size.x, size.y, size.z, .001);
        camera.position.copy(center).addScaledVector(new THREE.Vector3(1.1, .7, 1.4), span);
        fit();
        hasPose = true;
      }
      // Replacement may change bounds, but retaining the inspection pose takes priority over automatic framing.
      const radius = Math.max(box.getBoundingSphere(new THREE.Sphere()).radius, .001);
      camera.near = radius / 1000;
      camera.far = Math.max(camera.position.distanceTo(box.getCenter(new THREE.Vector3())) + radius * 100, camera.near * 2);
      camera.updateProjectionMatrix();
      setWireframe(wireframe);
      return summarizeModelScene(object);
    },
    clear, prepareReload, setCamera, setWireframe,
    pick(sample: SurfaceSample, snap: boolean) {
      return model && !disposed ? pickSurface(model, camera, sample, snap) : undefined;
    },
    capture(options: ModelCaptureOptions = {}) {
      if (disposed || !model) throw new Error('模型尚未就绪');
      for (const value of [options.width, options.height]) {
        if (value !== undefined && (!Number.isInteger(value) || value <= 0)) throw new Error('截图尺寸必须是正整数');
      }
      const source = renderer.domElement;
      const widthLimit = options.width ?? (options.height === undefined ? 1024 : source.width);
      const heightLimit = options.height ?? (options.width === undefined ? 1024 : source.height);
      const scale = Math.min(1, widthLimit / source.width, heightLimit / source.height);
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.floor(source.width * scale));
      canvas.height = Math.max(1, Math.floor(source.height * scale));
      try {
        const context = canvas.getContext('2d');
        if (!context) throw new Error('无法创建模型截图画布');
        // The default WebGL drawing buffer may be cleared after presentation. Copy the explicit frame synchronously.
        render();
        paintModelViewportBackground(context, mount, canvas.width, canvas.height);
        context.drawImage(source, 0, 0, canvas.width, canvas.height);
        const dataUrl = canvas.toDataURL('image/jpeg', .85);
        if (!dataUrl.startsWith('data:image/jpeg;')) throw new Error('模型截图编码失败');
        return { mimeType: 'image/jpeg' as const, dataUrl, width: canvas.width, height: canvas.height, camera: pose(), wireframe };
      } finally {
        canvas.width = 0;
        canvas.height = 0;
      }
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      renderer.domElement.removeEventListener('webglcontextrestored', render);
      controls.removeEventListener('start', preserveView);
      controls.removeEventListener('change', render);
      observer.disconnect();
      controls.dispose();
      clear();
      renderer.dispose();
      renderer.domElement.remove();
    },
  };
}

export type ModelViewer = ReturnType<typeof createModelViewer>;
