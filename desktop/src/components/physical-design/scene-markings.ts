import { CanvasTexture, Mesh, MeshBasicMaterial, PlaneGeometry, RepeatWrapping } from 'three'
import type { Part } from './scene-geometry'

// Texture the reference surfaces in local millimetres. A repeated decal keeps
// the hole pattern and the rule cheap even as the bridge span changes.
function decal(pitch: number, paint: (ctx: CanvasRenderingContext2D) => void) {
  const tile = document.createElement('canvas')
  tile.width = tile.height = 128
  const ctx = tile.getContext('2d')!
  ctx.scale(128 / pitch, 128 / pitch)
  paint(ctx)
  const map = new CanvasTexture(tile)
  map.wrapS = map.wrapT = RepeatWrapping
  const surface = new Mesh(
    new PlaneGeometry(),
    new MeshBasicMaterial({ map, transparent: true, depthWrite: false, toneMapped: false }),
  )
  return {
    surface,
    place(x: number, y: number, z: number, width: number, height: number) {
      surface.position.set(x, y, z)
      surface.scale.set(width, height, 1)
      map.repeat.set(width / pitch, height / pitch)
      map.offset.set((1 - width / pitch) / 2, (1 - height / pitch) / 2)
    },
    dispose() {
      map.dispose()
      surface.geometry.dispose()
      surface.material.dispose()
    },
  }
}

export function createMarkings() {
  const plate = decal(40, (ctx) => {
    ctx.translate(20, 20)
    const rim = ctx.createLinearGradient(0, -3, 0, 3)
    rim.addColorStop(0, 'rgba(35, 49, 61, .5)')
    rim.addColorStop(1, 'rgba(245, 249, 253, .85)')
    ctx.fillStyle = rim
    ctx.beginPath()
    ctx.arc(0, 0, 2.65, 0, Math.PI * 2)
    ctx.fill()
    ctx.fillStyle = 'rgba(43, 56, 69, .7)'
    ctx.beginPath()
    ctx.arc(0, 0, 1.75, 0, Math.PI * 2)
    ctx.fill()
  })
  const rule = decal(50, (ctx) => {
    ctx.fillStyle = 'rgba(42, 57, 70, .85)'
    for (let x = 5; x < 50; x += 10) {
      ctx.fillRect(x - 0.5, 20, 1, x === 25 ? 8 : 4)
    }
  })
  rule.surface.rotation.x = Math.PI / 2
  return {
    objects: [plate.surface, rule.surface],
    update(parts: Part[]) {
      const bed = parts.find((part) => part.id === 'bed')
      const rail = parts.find((part) => part.id === 'bridge')
      plate.surface.visible = !!bed
      rule.surface.visible = !!rail
      if (bed) plate.place(bed.center[0], bed.center[1], 0.03, bed.size[0] - 4, bed.size[1] - 4)
      if (rail) rule.place(0, rail.center[1] - 17.02, 429.5, rail.size[0] - 64, 10)
    },
    dispose() {
      plate.dispose()
      rule.dispose()
    },
  }
}
