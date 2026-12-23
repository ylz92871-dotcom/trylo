/**
 * Universal Three.js renderer for any compiled MuJoCo world.
 *
 * Nothing in this module names a task, a body part or an object: geometry,
 * colours, contact forces, tendon paths and camera framing all come from the
 * frozen `scene.v1.json` / `replay.v1.json` contract. The renderer is a
 * projection device — the caller owns the frame index, the overlay set and the
 * orbit state, so the same view can be drawn on the GPU or reprojected to 2D
 * when WebGL is unavailable.
 *
 * Camera conventions follow MuJoCo: the world is Z-up and lengths are metres.
 * Every size is derived from the scene bounds and the replay's motion, so a
 * millimetre-scale gripper and a ten-metre robot share one code path.
 */
import {
  AmbientLight,
  AxesHelper,
  BufferGeometry,
  CapsuleGeometry,
  Color,
  ConeGeometry,
  CylinderGeometry,
  DirectionalLight,
  DynamicDrawUsage,
  Float32BufferAttribute,
  GridHelper,
  Group,
  HemisphereLight,
  InstancedMesh,
  Line,
  LineBasicMaterial,
  LineSegments,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  PCFSoftShadowMap,
  PerspectiveCamera,
  PlaneGeometry,
  Quaternion,
  Scene,
  ShadowMaterial,
  SphereGeometry,
  Uint32BufferAttribute,
  Vector3,
  WebGLRenderer,
} from 'three'
import type { OverlayKind, UniversalSceneV1 } from './types'
import type { ReplayReader } from './replay-loader'
import type { ReplayContactV1 } from './types'

export type Vec3 = [number, number, number]
export type QuatWxyz = [number, number, number, number]
export type Rgba = [number, number, number, number]

export interface BodyPose {
  pos: Vec3
  quat: QuatWxyz
}

/** World frame of a welded body; the scene v1 graph carries geoms body-local. */
export type StaticBodyFrames = Record<number, BodyPose>

export interface TendonAnchor {
  body: string
  localPos: Vec3
}

/**
 * Tendon wrap points resolved from the compiled model. `scene.v1.json` records
 * only tendon style, so a host that wants a visible tendon supplies the anchors
 * (sites or joint anchors) it read from the same MjModel.
 */
export interface TendonPath {
  name: string
  rgba?: Rgba
  widthM?: number
  anchors: TendonAnchor[]
}

export interface HfieldGrid {
  /** Elevation samples, row-major, `nrow * ncol` floats. */
  nrow: number
  ncol: number
  data: Float32Array
}

export interface SceneExtras {
  staticBodyFrames?: StaticBodyFrames
  tendonPaths?: readonly TendonPath[]
  heightfields?: Record<string, HfieldGrid>
}

export type CameraMode = 'auto' | 'named' | 'follow'

export interface ViewerCamera {
  mode: CameraMode
  name?: string
  followBody?: string
}

export interface OrbitView {
  target: Vec3
  distance: number
  /** Radians, measured from +X towards +Y. */
  azimuth: number
  /** Radians above the XY plane. */
  elevation: number
  fovDeg: number
}

export interface Viewport {
  width: number
  height: number
}

export interface SceneDiagnostic {
  code: string
  detail: string
}

export interface SceneStats {
  bodies: number
  geoms: number
  ghosts: number
  geometries: number
  textures: number
  drawCalls: number
  triangles: number
}

export interface RenderFrameInput {
  frameIndex: number
  overlays: ReadonlySet<OverlayKind>
  view: OrbitView
  /** Progress used to align the ghost replay; defaults to the frame index. */
  compareIndex?: number
  /** Bodies whose trails may be drawn; empty hides the trail overlay. */
  trailTargets?: readonly string[]
}

export interface UniversalRenderer {
  update(input: RenderFrameInput): void
  resize(viewport: Viewport, pixelRatio: number): void
  stats(): SceneStats
  diagnostics(): readonly SceneDiagnostic[]
  dispose(): void
}

export interface RendererInput {
  scene: UniversalSceneV1
  replay: ReplayReader | null
  compareReplay?: ReplayReader | null
  meshBuffer?: ArrayBuffer | null
  extras?: SceneExtras
}

const DEG = Math.PI / 180
const MAX_TENDON_SIDES = 6
const MAX_TENDON_POINTS = 96
const DEFAULT_FOV = 46
const MAX_ELEVATION = 1.45

/** A scene-level contract breach that hides one element, never the whole view. */
export class SceneBuildError extends Error {
  readonly code: string
  readonly detail: string

  constructor(code: string, detail: string) {
    super(`${code}: ${detail}`)
    this.name = 'SceneBuildError'
    this.code = code
    this.detail = detail
  }
}

/* ------------------------------------------------------------------ *
 * Frame poses
 * ------------------------------------------------------------------ */

export function quatFromWxyz(value: QuatWxyz): Quaternion {
  return new Quaternion(value[1], value[2], value[3], value[0])
}

export function vec3(value: readonly number[]): Vec3 {
  return [value[0] ?? 0, value[1] ?? 0, value[2] ?? 0]
}

export function clampFrame(replay: ReplayReader, frameIndex: number): number {
  if (!Number.isFinite(frameIndex)) return 0
  return Math.min(Math.max(Math.trunc(frameIndex), 0), Math.max(replay.frameCount - 1, 0))
}

/**
 * Align a ghost replay to the main run by simulation time, not by frame index:
 * two revisions may be sampled differently but still share one time cursor.
 */
export function alignCompareFrame(
  main: ReplayReader | null,
  compare: ReplayReader | null,
  frameIndex: number,
): number {
  if (!main || !compare || compare.frameCount === 0) return 0
  return compare.indexAtTime(main.timeAt(clampFrame(main, frameIndex)))
}

/**
 * Resolve every body's world frame for one replay frame.
 * Dynamic bodies come from the measured binary stream; welded bodies fall back
 * to a supplied frame and then to identity, which the caller can surface.
 */
export function resolvePoses(
  scene: UniversalSceneV1,
  replay: ReplayReader | null,
  frameIndex: number,
  extras: SceneExtras = {},
): { poses: Map<number, BodyPose>; diagnostics: SceneDiagnostic[] } {
  const diagnostics: SceneDiagnostic[] = []
  const poses = new Map<number, BodyPose>()

  for (const body of scene.bodies) {
    if (body.parentId < 0) poses.set(body.id, { pos: [0, 0, 0], quat: [1, 0, 0, 0] })
  }

  if (replay) {
    const frame = replay.readFrame(clampFrame(replay, frameIndex))
    const positionCount = Math.floor(frame.dynamicBodyPos.length / 3)
    for (const [slot, bodyId] of replay.meta.dynamicBodyIds.entries()) {
      if (slot >= positionCount) break
      poses.set(bodyId, {
        pos: [
          frame.dynamicBodyPos[slot * 3] ?? 0,
          frame.dynamicBodyPos[slot * 3 + 1] ?? 0,
          frame.dynamicBodyPos[slot * 3 + 2] ?? 0,
        ],
        quat: [
          frame.dynamicBodyQuatWxyz[slot * 4] ?? 1,
          frame.dynamicBodyQuatWxyz[slot * 4 + 1] ?? 0,
          frame.dynamicBodyQuatWxyz[slot * 4 + 2] ?? 0,
          frame.dynamicBodyQuatWxyz[slot * 4 + 3] ?? 0,
        ],
      })
    }
  }

  const hints = extras.staticBodyFrames ?? {}
  const missing: string[] = []
  for (const body of scene.bodies) {
    if (poses.has(body.id)) continue
    const hint = hints[body.id]
    poses.set(body.id, hint ?? { pos: [0, 0, 0], quat: [1, 0, 0, 0] })
    if (!hint && !body.isStatic) missing.push(body.name || `#${body.id}`)
  }
  if (missing.length > 0) {
    diagnostics.push({
      code: 'welded_body_frame_missing',
      detail: `${missing.join(', ')} have no sampled pose and no static frame hint`,
    })
  }
  return { poses, diagnostics }
}

/** World position of one named body at the given frame, or null when unknown. */
export function bodyPosition(
  scene: UniversalSceneV1,
  replay: ReplayReader | null,
  frameIndex: number,
  name: string,
  extras: SceneExtras = {},
): Vec3 | null {
  const body = scene.bodies.find((entry) => entry.name === name)
  if (!body) return null
  return resolvePoses(scene, replay, frameIndex, extras).poses.get(body.id)?.pos ?? null
}

export function bodyPose(
  scene: UniversalSceneV1,
  replay: ReplayReader | null,
  frameIndex: number,
  name: string,
  extras: SceneExtras = {},
): BodyPose | null {
  const body = scene.bodies.find((entry) => entry.name === name)
  if (!body) return null
  return resolvePoses(scene, replay, frameIndex, extras).poses.get(body.id) ?? null
}

/* ------------------------------------------------------------------ *
 * Measurement and camera
 * ------------------------------------------------------------------ */

function geomHalfExtents(geom: UniversalSceneV1['geoms'][number]): Vec3 {
  const size = geom.size
  switch (geom.type) {
    case 'sphere':
      return [size[0], size[0], size[0]]
    case 'capsule':
      return [size[0], size[0], size[1] + size[0]]
    case 'cylinder':
      return [size[0], size[0], size[1]]
    case 'ellipsoid':
      return [size[0], size[1], size[2]]
    case 'plane':
      return [0, 0, 0]
    default:
      return [size[0], size[1], size[2]]
  }
}

export function sceneCenter(scene: UniversalSceneV1): Vec3 {
  const min = scene.world.boundsMeters.min
  const max = scene.world.boundsMeters.max
  return [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2]
}

export function sceneRadius(scene: UniversalSceneV1, extraPoints: readonly Vec3[] = []): number {
  const min = scene.world.boundsMeters.min
  const max = scene.world.boundsMeters.max
  const centre = new Vector3(...sceneCenter(scene))
  let radius = 0
  for (const x of [min[0], max[0]]) {
    for (const y of [min[1], max[1]]) {
      for (const z of [min[2], max[2]]) {
        radius = Math.max(radius, centre.distanceTo(new Vector3(x, y, z)))
      }
    }
  }
  for (const point of extraPoints) {
    radius = Math.max(radius, centre.distanceTo(new Vector3(...point)))
  }
  return Number.isFinite(radius) && radius > 0 ? radius : 0.5
}

/**
 * Union the static bounds with the real body positions of sampled frames.
 * A dropped, leaping or toppling mechanism otherwise escapes initial framing.
 */
export function motionPoints(
  scene: UniversalSceneV1,
  replay: ReplayReader | null,
  samples = 24,
  extras: SceneExtras = {},
): Vec3[] {
  if (!replay || replay.frameCount === 0) return []
  const stride = Math.max(1, Math.floor(replay.frameCount / samples))
  const points: Vec3[] = []
  for (let frame = 0; frame < replay.frameCount; frame += stride) {
    for (const [, pose] of resolvePoses(scene, replay, frame, extras).poses) points.push(pose.pos)
  }
  for (const [, pose] of resolvePoses(scene, replay, replay.frameCount - 1, extras).poses) points.push(pose.pos)
  return points
}

export function fitDistance(radius: number, fovDeg: number, aspect: number): number {
  const vertical = fovDeg * DEG
  const horizontal = 2 * Math.atan(Math.tan(vertical / 2) * Math.max(aspect, 1e-3))
  const half = Math.min(vertical, horizontal) / 2
  return (Math.max(radius, 1e-4) / Math.max(Math.sin(half), 1e-4)) * 1.04
}

/** The default three-quarter engineering view, scaled from the real bounds. */
export function autoView(
  scene: UniversalSceneV1,
  viewport: Viewport,
  points: readonly Vec3[] = [],
): OrbitView {
  const aspect = viewport.width / Math.max(viewport.height, 1)
  return {
    target: sceneCenter(scene),
    distance: fitDistance(sceneRadius(scene, points), DEFAULT_FOV, aspect),
    azimuth: -Math.PI / 3,
    elevation: 0.5,
    fovDeg: DEFAULT_FOV,
  }
}

export interface CameraBasis {
  eye: Vec3
  target: Vec3
  forward: Vec3
  right: Vec3
  up: Vec3
  tanHalf: number
  fovDeg: number
}

export function cameraBasis(view: OrbitView): CameraBasis {
  const cosEl = Math.cos(view.elevation)
  const dir: Vec3 = [cosEl * Math.cos(view.azimuth), cosEl * Math.sin(view.azimuth), Math.sin(view.elevation)]
  const distance = Math.max(view.distance, 1e-5)
  return {
    eye: [
      view.target[0] + dir[0] * distance,
      view.target[1] + dir[1] * distance,
      view.target[2] + dir[2] * distance,
    ],
    target: view.target,
    forward: [-dir[0], -dir[1], -dir[2]],
    right: [-Math.sin(view.azimuth), Math.cos(view.azimuth), 0],
    up: [
      -Math.sin(view.elevation) * Math.cos(view.azimuth),
      -Math.sin(view.elevation) * Math.sin(view.azimuth),
      Math.cos(view.elevation),
    ],
    tanHalf: Math.tan((view.fovDeg * DEG) / 2),
    fovDeg: view.fovDeg,
  }
}

export interface ScreenPoint {
  x: number
  y: number
  depth: number
  /** Screen-space length of one metre at that depth. */
  scale: number
  visible: boolean
}

export function projectPoint(
  point: Vec3,
  basis: CameraBasis,
  viewport: Viewport,
  aspect = viewport.width / Math.max(viewport.height, 1),
): ScreenPoint {
  const relative: Vec3 = [
    point[0] - basis.eye[0],
    point[1] - basis.eye[1],
    point[2] - basis.eye[2],
  ]
  const depth =
    relative[0] * basis.forward[0] + relative[1] * basis.forward[1] + relative[2] * basis.forward[2]
  const safeDepth = Math.max(depth, 1e-6)
  const nx =
    (relative[0] * basis.right[0] + relative[1] * basis.right[1] + relative[2] * basis.right[2]) /
    (safeDepth * basis.tanHalf * Math.max(aspect, 1e-3))
  const ny =
    (relative[0] * basis.up[0] + relative[1] * basis.up[1] + relative[2] * basis.up[2]) /
    (safeDepth * basis.tanHalf)
  return {
    x: ((nx + 1) * 0.5) * viewport.width,
    y: ((1 - ny) * 0.5) * viewport.height,
    depth,
    scale: viewport.height / (2 * safeDepth * basis.tanHalf),
    visible: depth > 0,
  }
}

export function orbitBy(view: OrbitView, azimuthDelta: number, elevationDelta: number): OrbitView {
  return {
    ...view,
    azimuth: view.azimuth + azimuthDelta,
    elevation: Math.min(MAX_ELEVATION, Math.max(-MAX_ELEVATION, view.elevation + elevationDelta)),
  }
}

/** Screen-space pan: one pixel maps to `2*distance*tanHalf/height` metres. */
export function panBy(view: OrbitView, dxPixels: number, dyPixels: number, viewport: Viewport): OrbitView {
  const basis = cameraBasis(view)
  const metresPerPixel = (2 * view.distance * basis.tanHalf) / Math.max(viewport.height, 1)
  return {
    ...view,
    target: [
      view.target[0] - (basis.right[0] * dxPixels + basis.up[0] * dyPixels) * metresPerPixel,
      view.target[1] - (basis.right[1] * dxPixels + basis.up[1] * dyPixels) * metresPerPixel,
      view.target[2] - (basis.right[2] * dxPixels + basis.up[2] * dyPixels) * metresPerPixel,
    ],
  }
}

/**
 * Zoom towards the pointer: the world point under the cursor on the target
 * plane keeps its screen position while the view dollies.
 */
export function zoomAtPointer(
  view: OrbitView,
  factor: number,
  ndc: readonly [number, number],
  viewport: Viewport,
): OrbitView {
  const safeFactor = Math.min(Math.max(factor, 0.02), 50)
  const basis = cameraBasis(view)
  const aspect = viewport.width / Math.max(viewport.height, 1)
  const halfHeight = view.distance * basis.tanHalf
  const offsetX = ndc[0] * halfHeight * aspect
  const offsetY = ndc[1] * halfHeight
  // Moving the eye along the cursor ray keeps that world point on the same
  // screen pixel. With `depth' = f · depth` this forces the lateral target shift
  // to be `1 - f`; `1 - 1/f` would land the cursor off by w · (1 - 1/f²).
  const shift = 1 - safeFactor
  return {
    ...view,
    target: [
      view.target[0] + basis.right[0] * offsetX * shift + basis.up[0] * offsetY * shift,
      view.target[1] + basis.right[1] * offsetX * shift + basis.up[1] * offsetY * shift,
      view.target[2] + basis.right[2] * offsetX * shift + basis.up[2] * offsetY * shift,
    ],
    distance: view.distance * safeFactor,
  }
}

/** Reproject an MJCF camera pose into the orbit parameterisation. */
export function viewFromCameraPose(
  scene: UniversalSceneV1,
  pose: BodyPose,
  fovDeg: number,
  viewport: Viewport,
  points: readonly Vec3[] = [],
): OrbitView {
  const quaternion = quatFromWxyz(pose.quat)
  // MuJoCo cameras look down their local +Z axis, matching the OpenGL convention.
  const forward = new Vector3(0, 0, 1).applyQuaternion(quaternion)
  return {
    target: pose.pos,
    distance: fitDistance(
      sceneRadius(scene, points),
      fovDeg,
      viewport.width / Math.max(viewport.height, 1),
    ),
    azimuth: Math.atan2(-forward.y, -forward.x),
    elevation: Math.min(MAX_ELEVATION, Math.max(-MAX_ELEVATION, Math.asin(Math.min(1, Math.max(-1, -forward.z)))),
    ),
    fovDeg,
  }
}

export function namedCameraView(
  scene: UniversalSceneV1,
  poses: Map<number, BodyPose>,
  name: string,
  viewport: Viewport,
  points: readonly Vec3[] = [],
): OrbitView | null {
  const camera = scene.cameras.find((entry) => entry.name === name)
  if (!camera) return null
  const parent = poses.get(camera.bodyId) ?? { pos: [0, 0, 0], quat: [1, 0, 0, 0] as QuatWxyz }
  const matrix = new Matrix4().compose(
    new Vector3(...parent.pos),
    quatFromWxyz(parent.quat),
    new Vector3(1, 1, 1),
  ).multiply(
    new Matrix4().compose(
      new Vector3(...camera.localPos),
      quatFromWxyz(camera.localQuatWxyz),
      new Vector3(1, 1, 1),
    ),
  )
  const position = new Vector3().setFromMatrixPosition(matrix)
  const quaternion = new Quaternion().setFromRotationMatrix(matrix)
  return viewFromCameraPose(
    scene,
    {
      pos: [position.x, position.y, position.z],
      quat: [quaternion.w, quaternion.x, quaternion.y, quaternion.z],
    },
    camera.fovyDeg,
    viewport,
    points,
  )
}

/* ------------------------------------------------------------------ *
 * Geometry builders
 * ------------------------------------------------------------------ */

function geomColour(rgba: Rgba): Color {
  return new Color(rgba[0], rgba[1], rgba[2])
}

function meshSlices(
  geom: UniversalSceneV1['geoms'][number],
  meshes: UniversalSceneV1['meshes'],
  buffer: ArrayBuffer | null,
): { positions: Float32Array; normals: Float32Array | null; indices: Uint32Array } {
  const key = geom.meshRef
  if (key === undefined) throw new SceneBuildError('mesh_reference_missing', `geom ${geom.name}`)
  const record = meshes[key]
  if (!record) throw new SceneBuildError('mesh_reference_unknown', `geom ${geom.name} -> ${key}`)
  const vertexBytes = record.vertexCount * 3 * 4
  const required = vertexBytes * 2 + record.triangleCount * 3 * 4
  const available = buffer?.byteLength ?? 0
  if (!buffer || record.byteOffset < 0 || record.byteOffset + required > available) {
    throw new SceneBuildError(
      'mesh_buffer_out_of_range',
      `${key} needs ${record.byteOffset}+${required} bytes of ${available}`,
    )
  }
  const base = record.byteOffset
  return {
    positions: new Float32Array(buffer, base, record.vertexCount * 3),
    normals: new Float32Array(buffer, base + vertexBytes, record.vertexCount * 3),
    indices: new Uint32Array(buffer, base + vertexBytes * 2, record.triangleCount * 3),
  }
}

export interface BuiltGeometry {
  geometry: BufferGeometry
  /** Radius of the local bounding sphere before the geom scale. */
  radius: number
}

export interface MeshExtent {
  center: Vec3
  half: Vec3
}

/**
 * Axis-aligned extent of one STL/OBJ mesh in its own frame, for the 2D
 * silhouette where the real triangles are not uploaded.
 */
export function meshExtent(
  geom: UniversalSceneV1['geoms'][number],
  meshes: UniversalSceneV1['meshes'],
  buffer: ArrayBuffer | null,
): MeshExtent | null {
  try {
    const { positions } = meshSlices(geom, meshes, buffer)
    if (positions.length < 3) return null
    const min: Vec3 = [Infinity, Infinity, Infinity]
    const max: Vec3 = [-Infinity, -Infinity, -Infinity]
    for (let at = 0; at < positions.length; at += 3) {
      for (let axis = 0; axis < 3; axis += 1) {
        const value = positions[at + axis] ?? 0
        min[axis] = Math.min(min[axis]!, value)
        max[axis] = Math.max(max[axis]!, value)
      }
    }
    return {
      center: [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2],
      half: [(max[0] - min[0]) / 2, (max[1] - min[1]) / 2, (max[2] - min[2]) / 2],
    }
  } catch (error) {
    if (error instanceof SceneBuildError) return null
    throw error
  }
}

/**
 * Build one MuJoCo primitive. Sizes keep MuJoCo's semantics: capsule and
 * cylinder `size[1]` is the half-height of the cylindrical section, mesh
 * `size` is a per-axis scale.
 */
export function buildGeomGeometry(
  geom: UniversalSceneV1['geoms'][number],
  meshes: UniversalSceneV1['meshes'],
  meshBuffer: ArrayBuffer | null,
  heightfields: Record<string, HfieldGrid> = {},
  planeExtent = 1,
): BuiltGeometry {
  const size = geom.size
  switch (geom.type) {
    case 'plane': {
      const halfX = size[0] > 0 ? size[0] : planeExtent
      const halfY = size[1] > 0 ? size[1] : planeExtent
      return { geometry: new PlaneGeometry(halfX * 2, halfY * 2), radius: Math.hypot(halfX, halfY) }
    }
    case 'box':
      return { geometry: boxGeometry(size), radius: Math.hypot(size[0], size[1], size[2]) }
    case 'sphere':
      return { geometry: new SphereGeometry(size[0], 24, 16), radius: size[0] }
    case 'ellipsoid': {
      const geometry = new SphereGeometry(1, 24, 16)
      geometry.scale(size[0], size[1], size[2])
      return { geometry, radius: Math.max(size[0], size[1], size[2]) }
    }
    case 'capsule': {
      // MuJoCo capsules run along +Z; three's run along +Y.
      const geometry = new CapsuleGeometry(size[0], Math.max(size[1] * 2, 1e-6), 8, 16)
      geometry.rotateX(-Math.PI / 2)
      return { geometry, radius: size[1] + size[0] }
    }
    case 'cylinder': {
      const geometry = new CylinderGeometry(size[0], size[0], Math.max(size[1] * 2, 1e-6), 24)
      geometry.rotateX(Math.PI / 2)
      return { geometry, radius: Math.hypot(size[0], size[1]) }
    }
    case 'mesh': {
      const { positions, normals, indices } = meshSlices(geom, meshes, meshBuffer)
      const geometry = new BufferGeometry()
      geometry.setAttribute('position', new Float32BufferAttribute(positions, 3))
      if (normals) geometry.setAttribute('normal', new Float32BufferAttribute(normals, 3))
      geometry.setIndex(new Uint32BufferAttribute(indices, 1))
      if (!normals) geometry.computeVertexNormals()
      geometry.computeBoundingSphere()
      return { geometry, radius: geometry.boundingSphere?.radius ?? 1 }
    }
    case 'hfield': {
      const grid = heightfields[geom.name]
      const geometry = grid ? hfieldGeometry(size, grid) : new PlaneGeometry(size[0] * 2, size[1] * 2)
      return { geometry, radius: Math.hypot(size[0], size[1], Math.max(size[2], 0)) }
    }
    default:
      throw new SceneBuildError('geom_type_unknown', String(geom.type))
  }
}

function boxGeometry(size: Vec3): BufferGeometry {
  const geometry = new BufferGeometry()
  const [hx, hy, hz] = size
  geometry.setAttribute(
    'position',
    new Float32BufferAttribute(
      new Float32Array([
        -hx, -hy, -hz, hx, -hy, -hz, hx, hy, -hz, -hx, hy, -hz,
        -hx, -hy, hz, hx, -hy, hz, hx, hy, hz, -hx, hy, hz,
      ]),
      3,
    ),
  )
  geometry.setIndex([
    0, 2, 1, 0, 3, 2,
    4, 5, 6, 4, 6, 7,
    0, 1, 5, 0, 5, 4,
    1, 2, 6, 1, 6, 5,
    2, 3, 7, 2, 7, 6,
    3, 0, 4, 3, 4, 7,
  ])
  geometry.computeVertexNormals()
  return geometry
}

function hfieldGeometry(size: Vec3, grid: HfieldGrid): BufferGeometry {
  const { nrow, ncol } = grid
  if (nrow < 2 || ncol < 2 || grid.data.length < nrow * ncol) {
    throw new SceneBuildError('hfield_data_invalid', `${nrow}x${ncol} samples`)
  }
  const [radiusX, radiusY, elevation] = size
  const positions = new Float32Array(nrow * ncol * 3)
  for (let row = 0; row < nrow; row += 1) {
    for (let column = 0; column < ncol; column += 1) {
      const at = (row * ncol + column) * 3
      positions[at] = -radiusX + (2 * radiusX * column) / (ncol - 1)
      positions[at + 1] = radiusY - (2 * radiusY * row) / (nrow - 1)
      positions[at + 2] = (grid.data[row * ncol + column] ?? 0) * elevation
    }
  }
  const indices = new Uint32Array((nrow - 1) * (ncol - 1) * 6)
  let cursor = 0
  for (let row = 0; row < nrow - 1; row += 1) {
    for (let column = 0; column < ncol - 1; column += 1) {
      const a = row * ncol + column
      const c = a + ncol
      indices.set([a, c, a + 1, a + 1, c, c + 1], cursor)
      cursor += 6
    }
  }
  const geometry = new BufferGeometry()
  geometry.setAttribute('position', new Float32BufferAttribute(positions, 3))
  geometry.setIndex(new Float32BufferAttribute(indices, 1))
  geometry.computeVertexNormals()
  return geometry
}

/** Force direction, length and slip colour for one recorded contact. */
export function contactArrow(
  contact: ReplayContactV1,
  extent: number,
  maxNormal: number,
): { base: Vec3; direction: Vec3; length: number; colour: Color } {
  const normal = Math.hypot(contact.normal[0], contact.normal[1], contact.normal[2]) || 1
  const direction: Vec3 = [
    contact.normal[0] / normal,
    contact.normal[1] / normal,
    contact.normal[2] / normal,
  ]
  const ratio = maxNormal > 0 ? Math.min(Math.abs(contact.forceNormalN) / maxNormal, 1) : 0
  const length = extent * (0.04 + 0.22 * ratio)
  const slip = Math.abs(contact.forceNormalN) > 1e-9
    ? Math.min(Math.abs(contact.forceTangentN) / Math.abs(contact.forceNormalN), 1)
    : 0
  // Hue 0.45 = holding (low friction ratio), 0 = sliding. Same encoding everywhere.
  return { base: vec3(contact.pos), direction, length, colour: new Color().setHSL(0.45 * (1 - slip), 0.86, 0.52) }
}

export function maxNormalForce(replay: ReplayReader | null): number {
  if (!replay) return 0
  let peak = 0
  for (const entry of replay.meta.contactFrames) {
    for (const contact of entry.contacts) peak = Math.max(peak, Math.abs(contact.forceNormalN))
  }
  return peak
}

export function peakContactCount(replay: ReplayReader | null): number {
  if (!replay) return 0
  let peak = 0
  for (const entry of replay.meta.contactFrames) peak = Math.max(peak, entry.contacts.length)
  return peak
}

function hueForName(name: string): number {
  let hash = 0
  for (let index = 0; index < name.length; index += 1) hash = (hash * 31 + name.charCodeAt(index)) % 360
  return hash / 360
}

export function trailColour(name: string): string {
  return new Color().setHSL(hueForName(name), 0.72, 0.55).getStyle()
}

/** Full trajectory of one dynamic body, ready for a single draw-range scrub. */
export function buildTrail(scene: UniversalSceneV1, replay: ReplayReader, target: string): Float32Array | null {
  const body = scene.bodies.find((entry) => entry.name === target)
  if (!body) return null
  const slot = replay.meta.dynamicBodyIds.indexOf(body.id)
  if (slot < 0) return null
  const points = new Float32Array(replay.frameCount * 3)
  for (let frame = 0; frame < replay.frameCount; frame += 1) {
    const position = replay.readFrame(frame).dynamicBodyPos
    points[frame * 3] = position[slot * 3] ?? 0
    points[frame * 3 + 1] = position[slot * 3 + 1] ?? 0
    points[frame * 3 + 2] = position[slot * 3 + 2] ?? 0
  }
  return points
}

/* ------------------------------------------------------------------ *
 * 2D fallback projection
 * ------------------------------------------------------------------ */

export type SvgShape =
  | {
      type: 'polygon'
      key: string
      points: Array<[number, number]>
      fill: string
      stroke: string
      opacity: number
      depth: number
    }
  | {
      type: 'circle'
      key: string
      cx: number
      cy: number
      radius: number
      fill: string
      stroke: string
      opacity: number
      depth: number
    }
  | {
      type: 'line'
      key: string
      x1: number
      y1: number
      x2: number
      y2: number
      stroke: string
      width: number
      opacity: number
      depth: number
    }

export interface FallbackInput {
  scene: UniversalSceneV1
  poses: Map<number, BodyPose>
  view: OrbitView
  viewport: Viewport
  overlays: ReadonlySet<OverlayKind>
  contacts?: readonly ReplayContactV1[]
  trails?: ReadonlyArray<{ label: string; points: Float32Array; visibleFrames: number }>
  tendons?: ReadonlyArray<{ rgba: Rgba; points: Vec3[] }>
  /** Real mesh extents so a mesh silhouette matches its triangles. */
  meshExtents?: Record<string, MeshExtent>
  extent: number
  maxNormal?: number
}

function rgbaCss(rgba: Rgba, alpha = rgba[3]): string {
  const channel = (value: number): number => Math.round(Math.min(Math.max(value, 0), 1) * 255)
  return `rgba(${channel(rgba[0])},${channel(rgba[1])},${channel(rgba[2])},${Number(alpha.toFixed(3))})`
}

function worldPoint(pose: BodyPose, local: Vec3, scale: Vec3 = [1, 1, 1]): Vector3 {
  return new Vector3(local[0] * scale[0], local[1] * scale[1], local[2] * scale[2])
    .applyQuaternion(quatFromWxyz(pose.quat))
    .add(new Vector3(...pose.pos))
}

/** World position of a body-local anchor, shared by the GPU and SVG paths. */
export function worldAnchorPoint(pose: BodyPose, localPos: Vec3): Vec3 {
  const point = worldPoint(pose, localPos)
  return [point.x, point.y, point.z]
}

/** Eight corners of a box-shaped local extent, placed in the geom's own frame. */
function bodyFrameCorners(
  geom: UniversalSceneV1['geoms'][number],
  half: Vec3,
  centre: Vec3 = [0, 0, 0],
): Vec3[] {
  const quaternion = quatFromWxyz(geom.localQuatWxyz)
  const corners: Vec3[] = []
  for (const x of [-half[0], half[0]]) {
    for (const y of [-half[1], half[1]]) {
      for (const z of [-half[2], half[2]]) {
        const point = new Vector3(centre[0] + x, centre[1] + y, centre[2] + z)
          .applyQuaternion(quaternion)
          .add(new Vector3(...geom.localPos))
        corners.push([point.x, point.y, point.z])
      }
    }
  }
  return corners
}

/** Monotone chain hull; the fallback only needs a faithful silhouette. */
export function convexHull(points: Array<[number, number]>): Array<[number, number]> {
  if (points.length < 3) return points
  const sorted = [...points].sort((a, b) => (a[0] === b[0] ? a[1] - b[1] : a[0] - b[0]))
  const cross = (o: [number, number], a: [number, number], b: [number, number]): number =>
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])
  const lower: Array<[number, number]> = []
  for (const point of sorted) {
    while (lower.length >= 2 && cross(lower[lower.length - 2]!, lower[lower.length - 1]!, point) <= 0) lower.pop()
    lower.push(point)
  }
  const upper: Array<[number, number]> = []
  for (const point of [...sorted].reverse()) {
    while (upper.length >= 2 && cross(upper[upper.length - 2]!, upper[upper.length - 1]!, point) <= 0) upper.pop()
    upper.push(point)
  }
  return lower.slice(0, -1).concat(upper.slice(0, -1))
}

function projectedHull(points: Vector3[], basis: CameraBasis, viewport: Viewport): Array<[number, number]> {
  const screen: Array<[number, number]> = []
  for (const point of points) {
    const projection = projectPoint([point.x, point.y, point.z], basis, viewport)
    if (projection.visible) screen.push([projection.x, projection.y])
  }
  return convexHull(screen)
}

/**
 * Draw the scene as an orthographic silhouette. Used when WebGL2 is missing or
 * the context was lost and no engine-rendered fallback media exists.
 */
export function buildFallbackShapes(input: FallbackInput): SvgShape[] {
  const { scene, poses, view, viewport, overlays } = input
  const shapes: SvgShape[] = []
  const basis = cameraBasis(view)
  const collisionView = overlays.has('collision-geoms')

  if (overlays.has('axes')) {
    const origin = projectPoint([0, 0, 0], basis, viewport)
    const reach = Math.max(input.extent * 0.4, 1e-6)
    for (const axis of [[reach, 0, 0], [0, reach, 0], [0, 0, reach]] as Vec3[]) {
      const tip = projectPoint(axis, basis, viewport)
      if (!origin.visible || !tip.visible) continue
      shapes.push({
        type: 'line',
        key: `axis-${axis[0] ? 'x' : axis[1] ? 'y' : 'z'}`,
        x1: origin.x,
        y1: origin.y,
        x2: tip.x,
        y2: tip.y,
        stroke: axis[0] ? '#c2554f' : axis[1] ? '#4f8f5a' : '#4f6fa8',
        width: 1.2,
        opacity: 0.8,
        depth: origin.depth,
      })
    }
  }

  for (const geom of scene.geoms) {
    const pose = poses.get(geom.bodyId)
    if (!pose) continue
    const collision = geom.role === 'collision'
    // The ground plane is context, not a surface: at full weight it buries the robot.
    const ground = geom.type === 'plane' || geom.type === 'hfield'
    const opacity = collisionView
      ? collision ? 0.8 : 0.3
      : ground
        ? Math.min(0.34, Math.max(0.2, geom.rgba[3] || 0.3))
        : Math.min(1, Math.max(0.55, geom.rgba[3] === 0 ? 0.7 : geom.rgba[3]))
    const fill = rgbaCss(geom.rgba, 1)
    const stroke = collision ? 'rgba(214,120,90,0.85)' : 'rgba(255,255,255,0.28)'

    if (geom.type === 'sphere' || geom.type === 'ellipsoid') {
      const centre = worldPoint(pose, vec3(geom.localPos))
      const projection = projectPoint([centre.x, centre.y, centre.z], basis, viewport)
      if (!projection.visible) continue
      const radius = geom.type === 'sphere'
        ? geom.size[0]
        : Math.max(geom.size[0], geom.size[1], geom.size[2])
      shapes.push({
        type: 'circle',
        key: `geom-${geom.id}`,
        cx: projection.x,
        cy: projection.y,
        radius: Math.max(projection.scale * radius, 1),
        fill,
        stroke,
        opacity,
        depth: projection.depth,
      })
      continue
    }

    let corners: Vector3[]
    if (geom.type === 'plane' || geom.type === 'hfield') {
      const half = geomHalfExtents(geom)
      const span: Vec3 = half[0] > 0 ? half : [input.extent, input.extent, 0]
      corners = [
        [-span[0], -span[1], 0],
        [span[0], -span[1], 0],
        [span[0], span[1], 0],
        [-span[0], span[1], 0],
      ].map((corner) => worldPoint(pose, corner as Vec3))
    } else if (geom.type === 'mesh') {
      const extent = geom.meshRef ? input.meshExtents?.[geom.meshRef] : undefined
      const scale = geom.size
      corners = extent
        ? bodyFrameCorners(
            geom,
            [extent.half[0] * scale[0], extent.half[1] * scale[1], extent.half[2] * scale[2]],
            [extent.center[0] * scale[0], extent.center[1] * scale[1], extent.center[2] * scale[2]],
          ).map((corner) => worldPoint(pose, corner))
        : bodyFrameCorners(geom, [scale[0], scale[1], scale[2]]).map((corner) => worldPoint(pose, corner))
    } else {
      // Capsules and cylinders share the box envelope of their Z-aligned extent.
      corners = bodyFrameCorners(geom, geomHalfExtents(geom)).map((corner) => worldPoint(pose, corner))
    }

    const hull = projectedHull(corners, basis, viewport)
    if (hull.length < 3) continue
    const centre = worldPoint(pose, vec3(geom.localPos))
    shapes.push({
      type: 'polygon',
      key: `geom-${geom.id}`,
      points: hull,
      fill,
      stroke,
      opacity,
      depth: projectPoint([centre.x, centre.y, centre.z], basis, viewport).depth,
    })
  }

  for (const [tendonIndex, tendon] of (input.tendons ?? []).entries()) {
    const screen: Array<[number, number, number]> = []
    for (const point of tendon.points) {
      const projection = projectPoint(point, basis, viewport)
      if (projection.visible) screen.push([projection.x, projection.y, projection.depth])
    }
    for (let index = 1; index < screen.length; index += 1) {
      shapes.push({
        type: 'line',
        key: `tendon-${tendonIndex}-${index}`,
        x1: screen[index - 1]![0],
        y1: screen[index - 1]![1],
        x2: screen[index]![0],
        y2: screen[index]![1],
        stroke: rgbaCss(tendon.rgba, 0.9),
        width: 2,
        opacity: 0.9,
        depth: screen[index]![2],
      })
    }
  }

  for (const trail of input.trails ?? []) {
    const limit = Math.min(trail.visibleFrames, Math.floor(trail.points.length / 3))
    const screen: Array<[number, number, number]> = []
    for (let frame = 0; frame < limit; frame += 1) {
      const projection = projectPoint(
        [trail.points[frame * 3] ?? 0, trail.points[frame * 3 + 1] ?? 0, trail.points[frame * 3 + 2] ?? 0],
        basis,
        viewport,
      )
      if (projection.visible) screen.push([projection.x, projection.y, projection.depth])
    }
    for (let index = 1; index < screen.length; index += 1) {
      shapes.push({
        type: 'line',
        key: `trail-${trail.label}-${index}`,
        x1: screen[index - 1]![0],
        y1: screen[index - 1]![1],
        x2: screen[index]![0],
        y2: screen[index]![1],
        stroke: trailColour(trail.label),
        width: 1.4,
        opacity: 0.85,
        // Trails sit on top of the mechanism, like the GPU overlay.
        depth: index === screen.length - 1 ? 1e-3 : 1e6,
      })
    }
  }

  if (overlays.has('contacts')) {
    for (const [index, contact] of (input.contacts ?? []).entries()) {
      const arrow = contactArrow(contact, input.extent, input.maxNormal ?? 0)
      const base = projectPoint(arrow.base, basis, viewport)
      const tip = projectPoint(
        [
          arrow.base[0] + arrow.direction[0] * arrow.length,
          arrow.base[1] + arrow.direction[1] * arrow.length,
          arrow.base[2] + arrow.direction[2] * arrow.length,
        ],
        basis,
        viewport,
      )
      if (!base.visible || !tip.visible) continue
      shapes.push({
        type: 'line',
        key: `contact-${index}`,
        x1: base.x,
        y1: base.y,
        x2: tip.x,
        y2: tip.y,
        stroke: arrow.colour.getStyle(),
        width: 2,
        opacity: 0.95,
        depth: Math.min(base.depth, tip.depth),
      })
    }
  }

  return shapes.sort((a, b) => b.depth - a.depth)
}

/* ------------------------------------------------------------------ *
 * GPU renderer
 * ------------------------------------------------------------------ */

interface GeomRecord {
  mesh: Mesh
  local: Matrix4
  bodyId: number
  rgba: Rgba
  role: 'visual' | 'collision' | 'reference'
  ghost: Mesh | null
}

interface TrailRecord {
  line: Line
  target: string
}

interface TendonRecord {
  mesh: Mesh
  geometry: BufferGeometry
  path: TendonPath
  radius: number
}

/**
 * Geom frame inside its body. MuJoCo primitive sizes are already baked into the
 * geometry, so only mesh geoms — whose `size` is a scale factor over the raw
 * STL vertices — carry a non-unit scale here.
 */
export function geomLocalMatrix(geom: UniversalSceneV1['geoms'][number]): Matrix4 {
  const scale = geom.type === 'mesh' ? new Vector3(...geom.size) : new Vector3(1, 1, 1)
  return new Matrix4().compose(new Vector3(...geom.localPos), quatFromWxyz(geom.localQuatWxyz), scale)
}

/**
 * Build the GPU scene once, then only rewrite matrices and overlays. The caller
 * owns the clock; `update` never schedules its own frames.
 */
export function createUniversalRenderer(
  canvas: HTMLCanvasElement,
  context: WebGL2RenderingContext,
  input: RendererInput,
): UniversalRenderer {
  const { scene, extras = {} } = input
  const renderer = new WebGLRenderer({
    canvas,
    context,
    antialias: true,
    alpha: true,
    powerPreference: 'high-performance',
  })
  renderer.setClearAlpha(0)
  renderer.shadowMap.enabled = true
  renderer.shadowMap.type = PCFSoftShadowMap

  const root = new Scene()
  const diagnostics: SceneDiagnostic[] = resolvePoses(scene, input.replay, 0, extras).diagnostics
  if (input.compareReplay && input.compareReplay.meta.dynamicBodyIds.length === 0) {
    diagnostics.push({ code: 'ghost_unaligned', detail: 'compare replay has no dynamic bodies' })
  }
  const geometries = new Set<BufferGeometry>()
  const materials = new Set<MeshStandardMaterial | MeshBasicMaterial | LineBasicMaterial | ShadowMaterial>()
  const dynamicIds = input.replay?.meta.dynamicBodyIds ?? []
  const extent = sceneRadius(scene, motionPoints(scene, input.replay, 20, extras))
  const centre = sceneCenter(scene)

  const ambient = new AmbientLight(0xffffff, 0.5)
  const sky = new HemisphereLight(0xffffff, 0x8d929a, 0.8)
  const sun = new DirectionalLight(0xfff6ea, 1.45)
  const rim = new DirectionalLight(0xd8e6ff, 0.65)
  sun.castShadow = true
  sun.shadow.mapSize.set(1024, 1024)
  sun.shadow.bias = -0.0004
  sun.shadow.normalBias = Math.max(extent * 0.002, 1e-5)
  root.add(ambient, sky, sun, sun.target, rim)

  sun.position.set(centre[0] + extent * 1.2, centre[1] - extent * 1.5, centre[2] + extent * 2.2)
  sun.target.position.set(centre[0], centre[1], centre[2])
  rim.position.set(centre[0] - extent * 1.4, centre[1] + extent * 1.6, centre[2] + extent * 0.9)
  const shadowSpan = Math.max(extent * 1.7, 1e-3)
  Object.assign(sun.shadow.camera, {
    left: -shadowSpan,
    right: shadowSpan,
    top: shadowSpan,
    bottom: -shadowSpan,
    near: Math.max(extent * 0.01, 1e-5),
    far: extent * 9,
  })
  sun.shadow.camera.updateProjectionMatrix()

  const camera = new PerspectiveCamera(DEFAULT_FOV, 1, 0.01, 1000)
  camera.up.set(0, 0, 1)

  // A plane geom is drawn as an engineering grid plus a shadow catcher so the
  // infinite MuJoCo plane never becomes a lit slab that hides the mechanism.
  const planeGeoms = scene.geoms.filter((geom) => geom.type === 'plane')
  const planePose = planeGeoms.length > 0 ? resolvePoses(scene, input.replay, 0, extras).poses.get(planeGeoms[0]!.bodyId) : undefined
  const shadowMaterial = new ShadowMaterial({ opacity: 0.2 })
  const grid = new GridHelper(Math.max(Math.ceil(extent * 2.4), 1e-3), 24, 0xa9b0b7, 0x767d85)
  grid.material.transparent = true
  grid.material.opacity = 0.35
  grid.visible = planeGeoms.length > 0
  const groundGeometry = new PlaneGeometry(Math.max(extent * 2.4, 1e-3) * 2, Math.max(extent * 2.4, 1e-3) * 2)
  const ground = new Mesh(groundGeometry, shadowMaterial)
  ground.receiveShadow = true
  ground.visible = planeGeoms.length > 0
  if (planePose) {
    grid.position.set(...planePose.pos)
    grid.quaternion.copy(quatFromWxyz(planePose.quat))
    ground.position.set(...planePose.pos)
    ground.quaternion.copy(quatFromWxyz(planePose.quat))
  }
  root.add(grid, ground)

  const records: GeomRecord[] = []
  const ghostMaterial = new MeshBasicMaterial({
    color: 0x6fa8ff,
    transparent: true,
    opacity: 0.28,
    depthWrite: false,
  })
  const ghostGroup = new Group()
  root.add(ghostGroup)
  const compareIds = input.compareReplay?.meta.dynamicBodyIds ?? []

  for (const geom of scene.geoms) {
    if (geom.type === 'plane') continue
    let built: BuiltGeometry
    try {
      built = buildGeomGeometry(geom, scene.meshes, input.meshBuffer ?? null, extras.heightfields, extent)
    } catch (error) {
      if (error instanceof SceneBuildError) {
        diagnostics.push({ code: error.code, detail: error.detail })
        continue
      }
      throw error
    }
    geometries.add(built.geometry)
    const material = new MeshStandardMaterial({
      color: geomColour(geom.rgba),
      roughness: geom.role === 'collision' ? 0.5 : 0.7,
      metalness: 0.14,
      transparent: geom.rgba[3] < 1,
      opacity: Math.min(1, Math.max(0.25, geom.rgba[3] || 0.7)),
    })
    materials.add(material)
    const mesh = new Mesh(built.geometry, material)
    mesh.castShadow = geom.role !== 'reference'
    mesh.receiveShadow = true
    mesh.matrixAutoUpdate = false
    root.add(mesh)
    const local = geomLocalMatrix(geom)
    const ghost = compareIds.includes(geom.bodyId) && dynamicIds.includes(geom.bodyId)
      ? new Mesh(built.geometry, ghostMaterial)
      : null
    if (ghost) {
      ghost.matrixAutoUpdate = false
      ghost.renderOrder = 2
      ghostGroup.add(ghost)
    }
    records.push({ mesh, local, bodyId: geom.bodyId, rgba: geom.rgba, role: geom.role, ghost })
  }

  const axes = new AxesHelper(Math.max(extent * 0.4, 1e-4))
  root.add(axes)

  // Trails: one polyline per dynamic body, precomputed once, scrubbed by drawRange.
  const trails: TrailRecord[] = []
  for (const body of scene.bodies) {
    if (!input.replay) break
    const points = buildTrail(scene, input.replay, body.name)
    if (!points) continue
    const geometry = new BufferGeometry()
    geometry.setAttribute('position', new Float32BufferAttribute(points, 3))
    geometries.add(geometry)
    const material = new LineBasicMaterial({ color: trailColour(body.name), transparent: true, opacity: 0.8 })
    materials.add(material)
    const line = new Line(geometry, material)
    line.frustumCulled = false
    line.visible = false
    root.add(line)
    trails.push({ line, target: body.name })
  }

  // Tendons: a swept ribbon whose control points follow their bodies.
  const tendons: TendonRecord[] = []
  for (const path of extras.tendonPaths ?? []) {
    const anchors = path.anchors.filter((anchor) => scene.bodies.some((body) => body.name === anchor.body))
    if (anchors.length < 2) {
      diagnostics.push({ code: 'tendon_degenerate', detail: path.name })
      continue
    }
    const geometry = new BufferGeometry()
    const vertexCount = MAX_TENDON_POINTS * MAX_TENDON_SIDES
    geometry.setAttribute('position', new Float32BufferAttribute(new Float32Array(vertexCount * 3), 3))
    geometry.setAttribute('normal', new Float32BufferAttribute(new Float32Array(vertexCount * 3), 3))
    const indices: number[] = []
    for (let segment = 0; segment < MAX_TENDON_POINTS - 1; segment += 1) {
      for (let side = 0; side < MAX_TENDON_SIDES; side += 1) {
        const a = segment * MAX_TENDON_SIDES + side
        const b = segment * MAX_TENDON_SIDES + ((side + 1) % MAX_TENDON_SIDES)
        const c = (segment + 1) * MAX_TENDON_SIDES + side
        const d = (segment + 1) * MAX_TENDON_SIDES + ((side + 1) % MAX_TENDON_SIDES)
        indices.push(a, c, b, b, c, d)
      }
    }
    geometry.setIndex(indices)
    geometry.setDrawRange(0, (anchors.length - 1) * MAX_TENDON_SIDES * 6)
    geometries.add(geometry)
    const rgba: Rgba = path.rgba ?? [0.62, 0.63, 0.66, 1]
    const material = new MeshStandardMaterial({
      color: geomColour(rgba),
      roughness: 0.4,
      metalness: 0.3,
      transparent: rgba[3] < 1,
      opacity: Math.min(1, Math.max(0.4, rgba[3])),
    })
    materials.add(material)
    const mesh = new Mesh(geometry, material)
    mesh.frustumCulled = false
    mesh.castShadow = true
    root.add(mesh)
    tendons.push({
      mesh,
      geometry,
      path: { ...path, anchors },
      radius: Math.max((path.widthM ?? extent * 0.008) / 2, extent * 0.0025),
    })
  }

  // Contacts: instanced arrow heads plus coloured shafts.
  const capacity = Math.max(peakContactCount(input.replay), 8)
  const headGeometry = new ConeGeometry(0.5, 1, 6)
  headGeometry.translate(0, 0.5, 0)
  geometries.add(headGeometry)
  const headMaterial = new MeshBasicMaterial({ transparent: true, opacity: 0.95 })
  materials.add(headMaterial)
  const headMesh = new InstancedMesh(headGeometry, headMaterial, capacity)
  headMesh.instanceMatrix.setUsage(DynamicDrawUsage)
  headMesh.count = 0
  headMesh.frustumCulled = false
  headMesh.visible = false
  root.add(headMesh)
  const shaftGeometry = new BufferGeometry()
  shaftGeometry.setAttribute('position', new Float32BufferAttribute(new Float32Array(capacity * 6), 3))
  shaftGeometry.setAttribute('color', new Float32BufferAttribute(new Float32Array(capacity * 6), 3))
  geometries.add(shaftGeometry)
  const shaftMaterial = new LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.95 })
  materials.add(shaftMaterial)
  const shaft = new LineSegments(shaftGeometry, shaftMaterial)
  shaft.frustumCulled = false
  shaft.visible = false
  root.add(shaft)
  const peakForce = maxNormalForce(input.replay)

  let viewport: Viewport = { width: Math.max(canvas.clientWidth, 1), height: Math.max(canvas.clientHeight, 1) }
  let pixelRatio = 1
  let disposed = false
  let released: SceneStats | null = null

  function applyPoses(poses: Map<number, BodyPose>, ghostIndex: number): void {
    for (const record of records) {
      const pose = poses.get(record.bodyId)
      if (pose) {
        const body = new Matrix4().compose(
          new Vector3(...pose.pos),
          quatFromWxyz(pose.quat),
          new Vector3(1, 1, 1),
        )
        record.mesh.matrix.copy(body).multiply(record.local)
      }
      if (!record.ghost || !input.compareReplay) continue
      const slot = input.compareReplay.meta.dynamicBodyIds.indexOf(record.bodyId)
      if (slot < 0) continue
      const source = input.compareReplay.readFrame(clampFrame(input.compareReplay, ghostIndex))
      const body = new Matrix4().compose(
        new Vector3(
          source.dynamicBodyPos[slot * 3] ?? 0,
          source.dynamicBodyPos[slot * 3 + 1] ?? 0,
          source.dynamicBodyPos[slot * 3 + 2] ?? 0,
        ),
        new Quaternion(
          source.dynamicBodyQuatWxyz[slot * 4 + 1] ?? 0,
          source.dynamicBodyQuatWxyz[slot * 4 + 2] ?? 0,
          source.dynamicBodyQuatWxyz[slot * 4 + 3] ?? 0,
          source.dynamicBodyQuatWxyz[slot * 4] ?? 1,
        ),
        new Vector3(1, 1, 1),
      )
      record.ghost.matrix.copy(body).multiply(record.local)
    }
    ghostGroup.visible = !!input.compareReplay && ghostGroup.children.length > 0
  }

  function updateTendons(poses: Map<number, BodyPose>, overlays: ReadonlySet<OverlayKind>): void {
    for (const tendon of tendons) {
      tendon.mesh.visible = overlays.has('tendons')
      if (!tendon.mesh.visible) continue
      const points: Vector3[] = []
      for (const anchor of tendon.path.anchors) {
        const body = scene.bodies.find((entry) => entry.name === anchor.body)
        const pose = body ? poses.get(body.id) : undefined
        if (pose) points.push(worldPoint(pose, anchor.localPos))
      }
      if (points.length < 2) {
        tendon.mesh.visible = false
        continue
      }
      const positions = tendon.geometry.getAttribute('position') as Float32BufferAttribute
      const count = Math.min(points.length, MAX_TENDON_POINTS)
      for (let index = 0; index < count; index += 1) {
        const previous = points[Math.max(index - 1, 0)]!
        const next = points[Math.min(index + 1, points.length - 1)]!
        const tangent = next.clone().sub(previous)
        if (tangent.lengthSq() < 1e-12) tangent.set(0, 0, 1)
        tangent.normalize()
        const reference = Math.abs(tangent.z) < 0.9 ? new Vector3(0, 0, 1) : new Vector3(1, 0, 0)
        const side = new Vector3().crossVectors(tangent, reference).normalize()
        const up = new Vector3().crossVectors(side, tangent).normalize()
        for (let spoke = 0; spoke < MAX_TENDON_SIDES; spoke += 1) {
          const angle = (spoke / MAX_TENDON_SIDES) * Math.PI * 2
          const offset = side
            .clone()
            .multiplyScalar(Math.cos(angle) * tendon.radius)
            .add(up.clone().multiplyScalar(Math.sin(angle) * tendon.radius))
          const point = points[index]!.clone().add(offset)
          positions.setXYZ(index * MAX_TENDON_SIDES + spoke, point.x, point.y, point.z)
        }
      }
      positions.needsUpdate = true
      tendon.geometry.setDrawRange(0, (count - 1) * MAX_TENDON_SIDES * 6)
      tendon.geometry.computeVertexNormals()
    }
  }

  function updateContacts(frameIndex: number, overlays: ReadonlySet<OverlayKind>): void {
    const contacts =
      input.replay && overlays.has('contacts') ? input.replay.contactsAt(clampFrame(input.replay, frameIndex)) : []
    const count = Math.min(contacts.length, capacity)
    headMesh.count = count
    headMesh.visible = count > 0
    shaft.visible = count > 0
    if (count === 0) return
    const positions = shaftGeometry.getAttribute('position') as Float32BufferAttribute
    const colours = shaftGeometry.getAttribute('color') as Float32BufferAttribute
    for (let index = 0; index < count; index += 1) {
      const contact = contacts[index]!
      const arrow = contactArrow(contact, extent, peakForce)
      const base = new Vector3(...arrow.base)
      const direction = new Vector3(...arrow.direction)
      const headLength = arrow.length * 0.45
      const headRadius = arrow.length * 0.16
      const quaternion = new Quaternion().setFromUnitVectors(new Vector3(0, 1, 0), direction)
      headMesh.setMatrixAt(
        index,
        new Matrix4().compose(
          base.clone().addScaledVector(direction, Math.max(arrow.length - headLength, 0)),
          quaternion,
          new Vector3(headRadius, headLength, headRadius),
        ),
      )
      headMesh.setColorAt(index, arrow.colour)
      const tip = base.clone().addScaledVector(direction, Math.max(arrow.length - headLength, 0))
      positions.setXYZ(index * 2, base.x, base.y, base.z)
      positions.setXYZ(index * 2 + 1, tip.x, tip.y, tip.z)
      colours.setXYZ(index * 2, arrow.colour.r, arrow.colour.g, arrow.colour.b)
      colours.setXYZ(index * 2 + 1, arrow.colour.r, arrow.colour.g, arrow.colour.b)
    }
    positions.needsUpdate = true
    colours.needsUpdate = true
    headMesh.instanceMatrix.needsUpdate = true
    if (headMesh.instanceColor) headMesh.instanceColor.needsUpdate = true
  }

  function updateTrails(frameIndex: number, overlays: ReadonlySet<OverlayKind>, targets: readonly string[]): void {
    for (const record of trails) {
      const active = overlays.has('trails') && targets.includes(record.target)
      record.line.visible = active
      if (!active) continue
      record.line.geometry.setDrawRange(0, frameIndex + 1)
    }
  }

  function applyView(view: OrbitView): void {
    const basis = cameraBasis(view)
    const distance = Math.max(view.distance, 1e-5)
    camera.fov = view.fovDeg
    camera.aspect = viewport.width / Math.max(viewport.height, 1)
    // Near/far follow the scene scale instead of a fixed millimetre constant.
    camera.near = Math.max(distance * 0.01, extent * 0.0005, 1e-7)
    camera.far = Math.max(distance + extent * 6, camera.near * 10)
    camera.position.set(...basis.eye)
    camera.up.set(0, 0, 1)
    camera.lookAt(new Vector3(...view.target))
    camera.updateProjectionMatrix()
  }

  function update({ frameIndex, overlays, view, compareIndex, trailTargets = [] }: RenderFrameInput): void {
    const frame = input.replay ? clampFrame(input.replay, frameIndex) : 0
    const { poses } = resolvePoses(scene, input.replay, frame, extras)
    applyPoses(
      poses,
      compareIndex ?? alignCompareFrame(input.replay, input.compareReplay ?? null, frame),
    )
    updateTendons(poses, overlays)
    updateContacts(frame, overlays)
    updateTrails(frame, overlays, trailTargets)
    const collisionView = overlays.has('collision-geoms')
    for (const record of records) {
      const material = record.mesh.material as MeshStandardMaterial
      if (collisionView) {
        material.wireframe = record.role === 'collision'
        material.transparent = true
        // Visuals stay readable as a silhouette; only colliders turn into wire.
        material.opacity = record.role === 'collision' ? 0.95 : 0.32
        material.depthWrite = record.role === 'collision'
        if (record.role === 'collision') material.color.setRGB(0.82, 0.5, 0.38)
        else material.color.setRGB(record.rgba[0], record.rgba[1], record.rgba[2])
      } else {
        material.wireframe = false
        material.transparent = record.rgba[3] < 1
        material.depthWrite = true
        material.opacity = Math.min(1, Math.max(0.25, record.rgba[3] || 0.7))
        material.color.setRGB(record.rgba[0], record.rgba[1], record.rgba[2])
      }
    }
    axes.visible = overlays.has('axes')
    renderer.setPixelRatio(pixelRatio)
    renderer.setSize(viewport.width, viewport.height, false)
    applyView(view)
    renderer.render(root, camera)
  }

  function stats(): SceneStats {
    if (released) return released
    return {
      bodies: scene.bodies.length,
      geoms: records.length,
      ghosts: records.filter((record) => record.ghost !== null).length,
      geometries: renderer.info.memory.geometries,
      textures: renderer.info.memory.textures,
      drawCalls: renderer.info.render.calls,
      triangles: renderer.info.render.triangles,
    }
  }

  function dispose(): void {
    if (disposed) return
    disposed = true
    for (const geometry of geometries) geometry.dispose()
    for (const material of materials) material.dispose()
    grid.geometry.dispose()
    grid.material.dispose()
    groundGeometry.dispose()
    shadowMaterial.dispose()
    headMesh.dispose()
    headGeometry.dispose()
    shaftGeometry.dispose()
    axes.dispose()
    ghostGroup.clear()
    root.clear()
    renderer.dispose()
    if (!context.isContextLost()) renderer.forceContextLoss()
    released = { bodies: scene.bodies.length, geoms: 0, ghosts: 0, geometries: 0, textures: 0, drawCalls: 0, triangles: 0 }
  }

  return {
    update,
    resize(next, ratio) {
      viewport = { width: Math.max(next.width, 1), height: Math.max(next.height, 1) }
      pixelRatio = Math.min(Math.max(ratio, 1), 3)
    },
    stats,
    diagnostics: () => diagnostics,
    dispose,
  }
}
