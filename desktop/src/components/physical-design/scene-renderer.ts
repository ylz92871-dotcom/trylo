import {
  CylinderGeometry,
  DataTexture,
  DirectionalLight,
  EquirectangularReflectionMapping,
  HemisphereLight,
  Mesh,
  MeshStandardMaterial,
  OrthographicCamera,
  PCFShadowMap,
  PlaneGeometry,
  Scene,
  ShadowMaterial,
  Vector3,
  WebGLRenderer,
} from 'three'
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js'
import type { Finish, Part } from './scene-geometry'
import type { Projection } from './scene-projection'
import { createMarkings } from './scene-markings'

export interface SceneRenderer {
  draw: (parts: Part[], projection: Projection) => void
  dispose: () => void
}

// A tiny local studio map gives brushed parts broad reflections at any orbit,
// without downloading an HDR image or building an extra room scene.
function studioMap() {
  const width = 128,
    height = 64
  const pixels = new Uint8Array(width * height * 4)
  for (let row = 0; row < height; row++) {
    const v = row / height
    for (let col = 0; col < width; col++) {
      const u = col / width
      const panel = Math.exp(-((u - 0.17) ** 2) / 0.004) + Math.exp(-((u - 0.77) ** 2) / 0.009)
      const light = Math.min(246, 22 + 95 * v + 145 * panel * Math.sin(v * Math.PI))
      pixels.set([light * 0.96, light * 0.99, light, 255], (row * width + col) * 4)
    }
  }
  const map = new DataTexture(pixels, width, height)
  map.mapping = EquirectangularReflectionMapping
  map.needsUpdate = true
  return map
}

// The caller owns the animation clock. This renderer only updates on new data,
// viewport changes or an explicit camera gesture.
export function createRenderer(
  canvas: HTMLCanvasElement,
  context: WebGL2RenderingContext,
): SceneRenderer {
  const renderer = new WebGLRenderer({ canvas, context, antialias: true, alpha: true })
  renderer.shadowMap.enabled = true
  renderer.shadowMap.type = PCFShadowMap
  const scene = new Scene()
  const markings = createMarkings()
  scene.add(...markings.objects)
  const studio = studioMap()
  scene.environment = studio
  scene.environmentIntensity = 0.74
  const camera = new OrthographicCamera(-1, 1, 1, -1, 1, 10000)
  const sky = new HemisphereLight(0xffffff, 0xb9c0c9, 0.78)
  sky.position.set(0, 0, 1)
  const sun = new DirectionalLight(0xfff9ef, 1.42)
  sun.castShadow = true
  sun.shadow.mapSize.set(1024, 1024)
  sun.shadow.bias = -0.00025
  sun.shadow.normalBias = 0.18
  sun.shadow.radius = 6
  const edge = new DirectionalLight(0xe3efff, 0.95)
  edge.position.set(1, 2, 1)
  const ground = new Mesh(new PlaneGeometry(5000, 5000), new ShadowMaterial({ opacity: 0.14 }))
  ground.receiveShadow = true
  scene.add(ground, sky, sun, sun.target, edge)

  const colors = getComputedStyle(canvas)
  const materials = new Map<Finish, MeshStandardMaterial>()
  const objects = new Map<string, { signature: string; mesh: Mesh }>()
  function material(finish: Finish) {
    const cached = materials.get(finish)
    if (cached) return cached
    const metal = finish === 'steel' || finish === 'alloy' || finish === 'slate'
    const surface = new MeshStandardMaterial({
      color: colors.getPropertyValue('--scene-' + finish).trim(),
      roughness: metal ? 0.34 : 0.72,
      metalness: metal ? 0.46 : 0,
    })
    materials.set(finish, surface)
    return surface
  }

  function sync(parts: Part[]) {
    ground.position.z = parts.some((part) => part.id === 'bed') ? -28.1 : -0.1
    const removed = new Set(objects.keys())
    for (const part of parts) {
      removed.delete(part.id)
      const signature = part.size.join() + part.finish + (part.round ? ':round' : '')
      let record = objects.get(part.id)
      if (!record || record.signature !== signature) {
        if (record) {
          scene.remove(record.mesh)
          record.mesh.geometry.dispose()
        }
        const radius = part.id === 'block' ? 0.65 : Math.min(2.4, Math.min(...part.size) * 0.13)
        const geometry = part.round
          ? new CylinderGeometry(part.size[0] / 2, part.size[0] / 2, part.size[1], 20)
          : new RoundedBoxGeometry(...part.size, 2, radius)
        const mesh = new Mesh(geometry, material(part.finish))
        // Keep contact shadows near the bench. A sharp projection of the
        // overhead axis can otherwise be mistaken for a second workpiece.
        mesh.castShadow = part.reference
          ? /^(bed|plinth|cap-base|foot|arm|slide)/.test(part.id)
          : !part.id.endsWith('_slide')
        mesh.receiveShadow = true
        scene.add(mesh)
        record = { signature, mesh }
        objects.set(part.id, record)
      }
      record.mesh.position.set(...part.center)
      if (part.rotation) record.mesh.quaternion.set(...part.rotation)
      else record.mesh.quaternion.identity()
    }
    for (const id of removed) {
      const { mesh } = objects.get(id)!
      mesh.geometry.dispose()
      scene.remove(mesh)
      objects.delete(id)
    }
  }

  function draw(parts: Part[], p: Projection) {
    const { width, height, scale } = p
    const ratio = Math.min(Math.max(window.devicePixelRatio, 1.5), 2)
    if (
      canvas.width !== Math.floor(width * ratio) ||
      canvas.height !== Math.floor(height * ratio)
    ) {
      renderer.setDrawingBufferSize(width, height, ratio)
    }
    const target = new Vector3(...p.right)
      .multiplyScalar(p.centerX)
      .addScaledVector(new Vector3(...p.up), p.centerY)
    camera.position.copy(target).addScaledVector(new Vector3(...p.eye), 5000)
    camera.up.set(...p.up)
    camera.lookAt(target)
    camera.right = width / (2 * scale)
    camera.left = -camera.right
    camera.top = height / (2 * scale)
    camera.bottom = -camera.top
    camera.updateProjectionMatrix()

    // Bound the shadow map to the actual layout, including off-origin tasks.
    const xs = parts.map((part) => part.center[0])
    const ys = parts.map((part) => part.center[1])
    const rx = Math.max(...xs) - Math.min(...xs)
    const ry = Math.max(...ys) - Math.min(...ys)
    const extent = Math.hypot(rx, ry) / 2 + 180
    sun.target.position.set(Math.min(...xs) + rx / 2, Math.min(...ys) + ry / 2, 0)
    sun.position.set(260, -310, 1130).add(sun.target.position)
    Object.assign(sun.shadow.camera, {
      left: -extent,
      right: extent,
      top: extent,
      bottom: -extent,
      far: 4000,
    })
    sun.shadow.camera.updateProjectionMatrix()
    sync(parts)
    markings.update(parts)
    renderer.render(scene, camera)
  }

  return {
    draw,
    dispose() {
      for (const { mesh } of objects.values()) mesh.geometry.dispose()
      for (const surface of materials.values()) surface.dispose()
      ground.geometry.dispose()
      ground.material.dispose()
      sun.shadow.dispose()
      studio.dispose()
      markings.dispose()
      renderer.dispose()
      if (!context.isContextLost()) renderer.forceContextLoss()
    },
  }
}
