/**
 * NWP-09 acceptance: the universal viewer must reconstruct any compiled MuJoCo
 * topology from scene/replay data alone. The fixtures below are three unrelated
 * mechanisms — a cart-pole, a four-legged capsule robot with recorded contacts,
 * and an STL arm with a tendon and a compare revision — so a task-specific
 * shortcut in the renderer would fail at least one of them.
 *
 * GPU assertions are limited to the boundary (create/update/dispose wiring);
 * real pixels are checked by the Chromium harness, never faked here.
 */
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest'
import { UniversalSceneViewer, type ViewerStatus } from './UniversalSceneViewer'
import type { OverlayKind, ReplayContactV1, ReplayMetaV1, UniversalSceneV1 } from './types'
import { createReplayReader, type ReplayReader } from './replay-loader'
import {
  SceneBuildError,
  alignCompareFrame,
  autoView,
  bodyPose,
  buildFallbackShapes,
  buildGeomGeometry,
  buildTrail,
  cameraBasis,
  clampFrame,
  contactArrow,
  geomLocalMatrix,
  meshExtent,
  motionPoints,
  namedCameraView,
  orbitBy,
  panBy,
  peakContactCount,
  projectPoint,
  resolvePoses,
  sceneRadius,
  viewFromCameraPose,
  worldAnchorPoint,
  zoomAtPointer,
  type BodyPose,
  type HfieldGrid,
  type MeshExtent,
  type OrbitView,
  type QuatWxyz,
  type RenderFrameInput,
  type SceneStats,
  type SvgShape,
  type Vec3,
  type Viewport,
} from './universal-scene-renderer'

/* ------------------------------------------------------------------ *
 * Fixtures: scene graph
 * ------------------------------------------------------------------ */

const VIEWPORT: Viewport = { width: 880, height: 520 }

type Geom = UniversalSceneV1['geoms'][number]

function geom(partial: Partial<Geom> & Pick<Geom, 'id' | 'name' | 'bodyId' | 'type' | 'size'>): Geom {
  return {
    localPos: [0, 0, 0],
    localQuatWxyz: [1, 0, 0, 0],
    rgba: [0.72, 0.74, 0.78, 1],
    role: 'visual',
    group: 0,
    ...partial,
  }
}

function sceneOf(options: {
  worldId: string
  min: Vec3
  max: Vec3
  bodies: UniversalSceneV1['bodies']
  geoms: UniversalSceneV1['geoms']
  meshes?: UniversalSceneV1['meshes']
  cameras?: UniversalSceneV1['cameras']
  tendons?: UniversalSceneV1['tendons']
  joints?: UniversalSceneV1['joints']
}): UniversalSceneV1 {
  return {
    schema: 'trylo-embodiment-scene/1',
    worldId: options.worldId,
    mjcfSha256: 'b'.repeat(64),
    units: { length: 'm', angle: 'rad', force: 'N', torque: 'Nm', time: 's' },
    world: { gravity: [0, 0, -9.81], timestepS: 0.002, boundsMeters: { min: options.min, max: options.max } },
    bodies: options.bodies,
    geoms: options.geoms,
    meshes: options.meshes ?? {},
    joints: options.joints ?? [],
    actuators: [],
    sensors: [],
    tendons: options.tendons ?? [],
    cameras: options.cameras ?? [],
  }
}

/** Topology A: slide cart with a hinged pole and a tip mass. */
function cartPoleScene(): UniversalSceneV1 {
  return sceneOf({
    worldId: 'cart-pole',
    min: [-0.9, -0.8, -0.02],
    max: [0.9, 0.8, 0.7],
    bodies: [
      { id: 0, name: 'world', parentId: -1, massKg: 0, isStatic: true },
      { id: 1, name: 'cart', parentId: 0, massKg: 1.2, isStatic: false },
      { id: 2, name: 'pole', parentId: 1, massKg: 0.3, isStatic: false },
      { id: 3, name: 'tip', parentId: 2, massKg: 0.2, isStatic: false },
    ],
    geoms: [
      geom({ id: 0, name: 'floor', bodyId: 0, type: 'plane', size: [1.4, 1.1, 0.05], rgba: [0.5, 0.52, 0.56, 1] }),
      geom({ id: 1, name: 'cart_box', bodyId: 1, type: 'box', size: [0.16, 0.1, 0.05], rgba: [0.2, 0.38, 0.62, 1] }),
      geom({ id: 2, name: 'pole_box', bodyId: 2, type: 'box', size: [0.025, 0.025, 0.2], localPos: [0, 0, 0.2] }),
      geom({ id: 3, name: 'tip_ball', bodyId: 3, type: 'sphere', size: [0.045, 0, 0], rgba: [0.85, 0.55, 0.2, 1] }),
    ],
    joints: [
      { id: 0, name: 'slide', bodyId: 1, type: 'slide', axis: [1, 0, 0], qposAdr: 0, qposDim: 1 },
      { id: 1, name: 'hinge', bodyId: 2, type: 'hinge', axis: [0, 1, 0], qposAdr: 1, qposDim: 1 },
    ],
    cameras: [
      {
        id: 0,
        name: 'overview',
        bodyId: 1,
        mode: 'fixed',
        fovyDeg: 45,
        localPos: [0, -1.2, 0.55],
        // -90° about X, so the camera's +Z (its view axis) points at +Y.
        localQuatWxyz: [0.70710678, -0.70710678, 0, 0],
      },
    ],
  })
}

function cartPolePose(frame: number, slot: number): BodyPose {
  const progress = frame / 39
  const x = -0.35 + 0.7 * progress
  const theta = 0.22 * Math.sin(progress * Math.PI * 2)
  const swing: QuatWxyz = [Math.cos(theta / 2), 0, Math.sin(theta / 2), 0]
  if (slot === 0) return { pos: [x, 0, 0.05], quat: [1, 0, 0, 0] }
  if (slot === 1) return { pos: [x, 0, 0.12], quat: swing }
  return { pos: [x + 0.44 * Math.sin(theta), 0, 0.12 + 0.44 * Math.cos(theta)], quat: swing }
}

/** Topology B: free torso with four hinged capsule legs and four feet. */
function quadrupedScene(): UniversalSceneV1 {
  const legs: Array<[Vec3, string]> = [
    [[0.16, 0.1, 0], 'leg_front_left'],
    [[0.16, -0.1, 0], 'leg_front_right'],
    [[-0.16, 0.1, 0], 'leg_rear_left'],
    [[-0.16, -0.1, 0], 'leg_rear_right'],
  ]
  return sceneOf({
    worldId: 'quadruped',
    min: [-0.4, -0.35, -0.01],
    max: [0.4, 0.35, 0.55],
    bodies: [
      { id: 0, name: 'world', parentId: -1, massKg: 0, isStatic: true },
      { id: 1, name: 'torso', parentId: 0, massKg: 2.4, isStatic: false },
      ...legs.map(([, name], index) => ({ id: index + 2, name, parentId: 1, massKg: 0.18, isStatic: false })),
    ],
    geoms: [
      geom({ id: 0, name: 'floor', bodyId: 0, type: 'plane', size: [0.9, 0.8, 0.05], rgba: [0.48, 0.5, 0.53, 1] }),
      geom({ id: 1, name: 'torso_body', bodyId: 1, type: 'box', size: [0.2, 0.12, 0.05], rgba: [0.24, 0.42, 0.34, 1] }),
      ...legs.flatMap((_leg, index) => [
        geom({
          id: 2 + index,
          name: `leg_geom_${index}`,
          bodyId: index + 2,
          type: 'capsule',
          size: [0.018, 0.085, 0],
          localPos: [0, 0, -0.1],
          rgba: [0.7, 0.72, 0.76, 1],
        }),
        geom({
          id: 6 + index,
          name: `foot_${index}`,
          bodyId: index + 2,
          type: 'sphere',
          size: [0.024, 0, 0],
          localPos: [0, 0, -0.185],
          rgba: [0.9, 0.72, 0.3, 1],
          role: 'collision',
        }),
      ]),
    ],
    joints: legs.map((_, index) => ({
      id: index,
      name: `hip_${index}`,
      bodyId: index + 2,
      type: 'hinge' as const,
      axis: [1, 0, 0] as Vec3,
      qposAdr: index + 1,
      qposDim: 1,
    })),
  })
}

function quadrupedPose(frame: number, slot: number): BodyPose {
  const progress = frame / 39
  const bob = 0.006 * Math.sin(progress * Math.PI * 4)
  if (slot === 0) return { pos: [0, 0, 0.34 + bob], quat: [1, 0, 0, 0] }
  const phase = ((slot - 1) * Math.PI) / 2
  const swing = 0.35 * Math.sin(progress * Math.PI * 2 + phase)
  const offsets: Vec3[] = [
    [0.16, 0.1, 0],
    [0.16, -0.1, 0],
    [-0.16, 0.1, 0],
    [-0.16, -0.1, 0],
  ]
  const offset = offsets[slot - 1] ?? [0, 0, 0]
  return { pos: [offset[0], offset[1], 0.3 + bob], quat: [Math.cos(swing / 2), Math.sin(swing / 2), 0, 0] }
}

/* ------------------------------------------------------------------ *
 * Fixtures: binary replay
 * ------------------------------------------------------------------ */

interface ReplaySpec {
  bodyIds: number[]
  frameCount: number
  sampleHz?: number
  pose: (frame: number, slot: number) => BodyPose
  contacts?: Record<number, ReplayContactV1[]>
  ctrlCount?: number
}

function replayOf(spec: ReplaySpec): ReplayReader {
  const sampleHz = spec.sampleHz ?? 50
  const ctrlCount = spec.ctrlCount ?? 0
  const layout: ReplayMetaV1['frameLayout'] = [
    { field: 'time', count: 1 },
    { field: 'dynamicBodyPos', count: spec.bodyIds.length * 3 },
    { field: 'dynamicBodyQuatWxyz', count: spec.bodyIds.length * 4 },
    ...(ctrlCount > 0 ? [{ field: 'ctrl' as const, count: ctrlCount }] : []),
  ]
  const floats = layout.reduce((sum, block) => sum + block.count, 0)
  const frameStrideBytes = floats * 4
  const buffer = new ArrayBuffer(frameStrideBytes * spec.frameCount)
  const view = new DataView(buffer)
  for (let frame = 0; frame < spec.frameCount; frame += 1) {
    let at = frame * frameStrideBytes
    const put = (value: number): void => {
      view.setFloat32(at, value, true)
      at += 4
    }
    put(frame / sampleHz)
    for (const [slot] of spec.bodyIds.entries()) {
      for (const value of spec.pose(frame, slot).pos) put(value)
    }
    for (const [slot] of spec.bodyIds.entries()) {
      for (const value of spec.pose(frame, slot).quat) put(value)
    }
    for (let index = 0; index < ctrlCount; index += 1) put(0)
  }
  const contactFrames = Object.entries(spec.contacts ?? {})
    .map(([frame, contacts]) => ({ frame: Number(frame), contacts }))
    .sort((a, b) => a.frame - b.frame)
  const meta: ReplayMetaV1 = {
    schema: 'trylo-embodiment-replay/1',
    runId: `${spec.bodyIds.join('-')}-${spec.frameCount}`,
    sceneSha256: 'c'.repeat(64),
    frameCount: spec.frameCount,
    sampleHz,
    dynamicBodyIds: spec.bodyIds,
    frameLayout: layout,
    frameStrideBytes,
    channelLayout: [],
    sparseEvents: [],
    contactFrames,
  }
  return createReplayReader(JSON.stringify(meta), buffer)
}

const CONTACT = (at: Vec3, normal: Vec3, forceNormalN: number, forceTangentN: number): ReplayContactV1 => ({
  pos: at,
  normal,
  forceNormalN,
  forceTangentN,
  geomA: 1,
  geomB: 0,
})

/* ------------------------------------------------------------------ *
 * Fixtures: STL mesh
 * ------------------------------------------------------------------ */

interface MeshFixture {
  buffer: ArrayBuffer
  record: UniversalSceneV1['meshes'][string]
}

/** A closed box mesh: 24 split vertices, 12 triangles, real outward normals. */
function boxMesh(half: Vec3): MeshFixture {
  const faces: Array<{ n: Vec3; u: Vec3; v: Vec3 }> = [
    { n: [1, 0, 0], u: [0, 1, 0], v: [0, 0, 1] },
    { n: [-1, 0, 0], u: [0, 0, 1], v: [0, 1, 0] },
    { n: [0, 1, 0], u: [0, 0, 1], v: [1, 0, 0] },
    { n: [0, -1, 0], u: [1, 0, 0], v: [0, 0, 1] },
    { n: [0, 0, 1], u: [1, 0, 0], v: [0, 1, 0] },
    { n: [0, 0, -1], u: [0, 1, 0], v: [1, 0, 0] },
  ]
  const positions: number[] = []
  const normals: number[] = []
  const indices: number[] = []
  faces.forEach((face, faceIndex) => {
    const scale = (axis: Vec3): Vec3 => [axis[0] * half[0], axis[1] * half[1], axis[2] * half[2]]
    const centre = scale(face.n)
    const du = scale(face.u)
    const dv = scale(face.v)
    const base = faceIndex * 4
    for (const [su, sv] of [[-1, -1], [1, -1], [1, 1], [-1, 1]] as Array<[number, number]>) {
      positions.push(centre[0] + du[0] * su + dv[0] * sv, centre[1] + du[1] * su + dv[1] * sv, centre[2] + du[2] * su + dv[2] * sv)
      normals.push(face.n[0], face.n[1], face.n[2])
    }
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3)
  })
  const vertexCount = faces.length * 4
  const triangleCount = faces.length * 2
  const vertexBytes = vertexCount * 3 * 4
  const buffer = new ArrayBuffer(vertexBytes * 2 + triangleCount * 3 * 4)
  const floats = new Float32Array(buffer)
  floats.set(positions, 0)
  floats.set(normals, vertexCount * 3)
  new Uint32Array(buffer).set(indices, vertexCount * 6)
  return {
    buffer,
    record: {
      vertexCount,
      triangleCount,
      binaryBuffer: 'meshes.v1.bin',
      byteOffset: 0,
      byteLength: buffer.byteLength,
    },
  }
}

/** Topology C: welded pedestal, hinged arm driven from an STL bracket, tendon. */
function stlArmScene(mesh: MeshFixture): UniversalSceneV1 {
  return sceneOf({
    worldId: 'stl-arm',
    min: [-0.2, -0.25, -0.01],
    max: [0.65, 0.25, 0.6],
    bodies: [
      { id: 0, name: 'world', parentId: -1, massKg: 0, isStatic: true },
      { id: 1, name: 'pedestal', parentId: 0, massKg: 0, isStatic: true },
      { id: 2, name: 'arm', parentId: 1, massKg: 0.4, isStatic: false },
      { id: 3, name: 'tip', parentId: 2, massKg: 0.05, isStatic: false },
    ],
    geoms: [
      geom({ id: 0, name: 'floor', bodyId: 0, type: 'plane', size: [0.8, 0.7, 0.02], rgba: [0.48, 0.5, 0.53, 1] }),
      geom({ id: 1, name: 'pedestal_box', bodyId: 1, type: 'box', size: [0.06, 0.05, 0.1], localPos: [0, 0, 0.1] }),
      geom({
        id: 2,
        name: 'bracket',
        bodyId: 2,
        type: 'mesh',
        size: [1, 1, 1],
        meshRef: 'bracket',
        rgba: [0.78, 0.62, 0.32, 1],
      }),
      geom({ id: 3, name: 'tip_ball', bodyId: 3, type: 'sphere', size: [0.02, 0, 0] }),
    ],
    meshes: { bracket: mesh.record },
    joints: [{ id: 0, name: 'shoulder', bodyId: 2, type: 'hinge', axis: [0, 1, 0], qposAdr: 0, qposDim: 1 }],
    tendons: [{ id: 0, name: 'cable', rgba: [0.85, 0.2, 0.2, 1], widthM: 0.004 }],
  })
}

function stlArmPose(frame: number, slot: number): BodyPose {
  const progress = frame / 39
  const angle = -0.45 + 1.1 * progress
  const swing: QuatWxyz = [Math.cos(angle / 2), 0, Math.sin(angle / 2), 0]
  if (slot === 0) return { pos: [0.16, 0, 0.3], quat: swing }
  return {
    pos: [0.16 + 0.26 * Math.cos(angle), 0, 0.3 - 0.26 * Math.sin(angle)],
    quat: swing,
  }
}

const STL_EXTRAS = {
  staticBodyFrames: { 1: { pos: [0, 0, 0.05] as Vec3, quat: [1, 0, 0, 0] as QuatWxyz } },
  tendonPaths: [
    {
      name: 'cable',
      rgba: [0.85, 0.2, 0.2, 1] as [number, number, number, number],
      anchors: [
        { body: 'pedestal', localPos: [0.02, 0, 0.18] as Vec3 },
        { body: 'arm', localPos: [0.12, 0, 0] as Vec3 },
        { body: 'tip', localPos: [0, 0, 0] as Vec3 },
      ],
    },
  ],
}

function topologies(): Array<{
  name: string
  scene: UniversalSceneV1
  replay: ReplayReader
  extras?: typeof STL_EXTRAS
  mesh?: MeshFixture
}> {
  const mesh = boxMesh([0.13, 0.05, 0.04])
  return [
    {
      name: 'cart-pole',
      scene: cartPoleScene(),
      replay: replayOf({
        bodyIds: [1, 2, 3],
        frameCount: 40,
        pose: cartPolePose,
        contacts: {
          20: [CONTACT([0.05, 0, 0.005], [0, 0, 1], 186, 9)],
          39: [CONTACT([0.35, 0.03, 0.005], [0, 0, 1], 92, 40), CONTACT([0.35, -0.03, 0.005], [0, 0, 1], 90, 38)],
        },
      }),
    },
    {
      name: 'quadruped',
      scene: quadrupedScene(),
      replay: replayOf({
        bodyIds: [1, 2, 3, 4, 5],
        frameCount: 40,
        pose: quadrupedPose,
        contacts: {
          0: [CONTACT([0.16, 0.1, 0.0], [0, 0, 1], 121, 18)],
          20: [
            CONTACT([0.16, 0.1, 0.0], [0, 0, 1], 168, 6),
            CONTACT([0.16, -0.1, 0.0], [0, 0, 1], 164, 8),
            CONTACT([-0.16, 0.1, 0.0], [0, 0, 1], 150, 22),
            CONTACT([-0.16, -0.1, 0.0], [0, 0, 1], 147, 24),
          ],
        },
      }),
    },
    {
      name: 'stl-arm',
      scene: stlArmScene(mesh),
      replay: replayOf({ bodyIds: [2, 3], frameCount: 40, pose: stlArmPose }),
      extras: STL_EXTRAS,
      mesh,
    },
  ]
}

/* ------------------------------------------------------------------ *
 * Scene build: every MuJoCo primitive, plus mesh and hfield
 * ------------------------------------------------------------------ */

describe('geometry builders', () => {
  const scene = cartPoleScene()

  function bounds(geometry: ReturnType<typeof buildGeomGeometry>['geometry']): { min: Vec3; max: Vec3 } {
    geometry.computeBoundingBox()
    const box = geometry.boundingBox
    if (!box) throw new Error('geometry has no bounding box')
    return { min: [box.min.x, box.min.y, box.min.z], max: [box.max.x, box.max.y, box.max.z] }
  }

  it('covers plane, box, sphere, capsule, cylinder and ellipsoid without task constants', () => {
    const close = (actual: Vec3, expected: Vec3): void => {
      for (let axis = 0; axis < 3; axis += 1) expect(actual[axis]).toBeCloseTo(expected[axis]!, 5)
    }
    const plane = bounds(buildGeomGeometry(scene.geoms[0]!, scene.meshes, null).geometry)
    close(plane.min, [-1.4, -1.1, 0])
    close(plane.max, [1.4, 1.1, 0])

    const box = bounds(buildGeomGeometry(scene.geoms[1]!, scene.meshes, null).geometry)
    close(box.min, [-0.16, -0.1, -0.05])

    const sphere = bounds(buildGeomGeometry(scene.geoms[3]!, scene.meshes, null).geometry)
    expect(sphere.max[0]).toBeCloseTo(0.045, 6)

    const capsule = bounds(
      buildGeomGeometry(geom({ id: 9, name: 'cap', bodyId: 1, type: 'capsule', size: [0.02, 0.1, 0] }), {}, null)
        .geometry,
    )
    // MuJoCo capsules run along Z; three's default runs along Y and is rotated.
    expect(capsule.max[2]).toBeCloseTo(0.12, 6)
    expect(capsule.max[1]).toBeCloseTo(0.02, 6)

    const cylinder = bounds(
      buildGeomGeometry(geom({ id: 10, name: 'cyl', bodyId: 1, type: 'cylinder', size: [0.05, 0.09, 0] }), {}, null)
        .geometry,
    )
    expect(cylinder.max[2]).toBeCloseTo(0.09, 6)
    expect(cylinder.max[0]).toBeCloseTo(0.05, 6)

    const ellipsoid = bounds(
      buildGeomGeometry(geom({ id: 11, name: 'ell', bodyId: 1, type: 'ellipsoid', size: [0.2, 0.1, 0.05] }), {}, null)
        .geometry,
    )
    close(ellipsoid.max, [0.2, 0.1, 0.05])
  })

  it('composes the geom frame without scaling a baked primitive twice', () => {
    // MuJoCo primitive sizes are baked into the geometry; the geom frame may only
    // rotate/translate it. A second scale shrinks a real robot into a speck.
    const box = scene.geoms[1]!
    const built = buildGeomGeometry(box, scene.meshes, null).geometry
    built.applyMatrix4(geomLocalMatrix(box))
    const placed = bounds(built)
    expect(placed.min[0]).toBeCloseTo(-0.16, 5)
    expect(placed.max[2]).toBeCloseTo(0.05, 5)

    // A mesh keeps raw STL coordinates, so there its `size` really is a scale.
    const mesh = boxMesh([0.1, 0.05, 0.03])
    const bracket = geom({ id: 2, name: 'b', bodyId: 1, type: 'mesh', size: [2, 1, 1], meshRef: 'bracket' })
    const raw = buildGeomGeometry(bracket, { bracket: mesh.record }, mesh.buffer).geometry
    raw.applyMatrix4(geomLocalMatrix(bracket))
    expect(bounds(raw).max[0]).toBeCloseTo(0.2, 5)
  })

  it('decodes an STL/OBJ mesh from meshes.v1.bin with in-range indices', () => {
    const mesh = boxMesh([0.1, 0.05, 0.03])
    const bracket = geom({
      id: 1,
      name: 'bracket',
      bodyId: 1,
      type: 'mesh',
      size: [1, 1, 1],
      meshRef: 'bracket',
    })
    const { geometry, radius } = buildGeomGeometry(bracket, { bracket: mesh.record }, mesh.buffer)
    const position = geometry.getAttribute('position')
    const index = geometry.getIndex()
    expect(position.count).toBe(24)
    expect(index?.count).toBe(36)
    expect(radius).toBeCloseTo(Math.hypot(0.1, 0.05, 0.03), 5)

    // Float32 indices silently truncate past 2^24 vertices; the contract is uint32.
    expect(index?.array).toBeInstanceOf(Uint32Array)
    for (let at = 0; at < (index?.count ?? 0); at += 1) {
      expect(index!.getX(at)).toBeLessThan(position.count)
    }

    const extent = meshExtent(bracket, { bracket: mesh.record }, mesh.buffer)
    expect(extent).not.toBeNull()
    for (let axis = 0; axis < 3; axis += 1) expect(extent!.half[axis]).toBeCloseTo([0.1, 0.05, 0.03][axis]!, 5)
  })

  it('fails closed on a mesh whose byte range escapes the buffer', () => {
    const mesh = boxMesh([0.1, 0.05, 0.03])
    const bracket = geom({
      id: 1,
      name: 'bracket',
      bodyId: 1,
      type: 'mesh',
      size: [1, 1, 1],
      meshRef: 'bracket',
    })
    const short = mesh.buffer.slice(0, 120)
    let caught: unknown = null
    try {
      buildGeomGeometry(bracket, { bracket: mesh.record }, short)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(SceneBuildError)
    expect((caught as SceneBuildError).code).toBe('mesh_buffer_out_of_range')
    expect(meshExtent(bracket, { bracket: mesh.record }, short)).toBeNull()
  })

  it('builds a real heightfield from samples and a flat patch when samples are absent', () => {
    const field = geom({ id: 4, name: 'terrain', bodyId: 0, type: 'hfield', size: [0.5, 0.5, 0.12] })
    const nrow = 4
    const ncol = 5
    const data = new Float32Array(nrow * ncol)
    for (let row = 0; row < nrow; row += 1) {
      for (let column = 0; column < ncol; column += 1) data[row * ncol + column] = 0.03 * Math.sin(row * 0.7 + column * 0.4)
    }
    const grid: HfieldGrid = { nrow, ncol, data }
    const sampled = buildGeomGeometry(field, {}, null, { terrain: grid })
    expect(sampled.geometry.getAttribute('position').count).toBe(nrow * ncol)
    expect(sampled.geometry.getIndex()?.count).toBe((nrow - 1) * (ncol - 1) * 6)

    const flat = buildGeomGeometry(field, {}, null)
    expect(flat.geometry.getAttribute('position').count).toBe(4)
  })
})

/* ------------------------------------------------------------------ *
 * Camera: bound-driven framing, orbit, pan, zoom, MJCF cameras
 * ------------------------------------------------------------------ */

describe('camera', () => {
  function boundsView(scene: UniversalSceneV1, viewport: Viewport): OrbitView {
    return autoView(scene, viewport)
  }

  it('frames a millimetre gripper and a ten-metre machine at the same relative distance', () => {
    const small = sceneOf({
      worldId: 'small',
      min: [-0.05, -0.05, -0.05],
      max: [0.05, 0.05, 0.05],
      bodies: [{ id: 0, name: 'world', parentId: -1, massKg: 0, isStatic: true }],
      geoms: [],
    })
    const large = sceneOf({
      worldId: 'large',
      min: [-5, -5, -1],
      max: [5, 5, 9],
      bodies: [{ id: 0, name: 'world', parentId: -1, massKg: 0, isStatic: true }],
      geoms: [],
    })
    const smallView = boundsView(small, VIEWPORT)
    const largeView = boundsView(large, VIEWPORT)
    const ratio = largeView.distance / smallView.distance
    const radiiRatio = sceneRadius(large) / sceneRadius(small)
    expect(ratio).toBeCloseTo(radiiRatio, 2)
    expect(smallView.target).toEqual([0, 0, 0])
    expect(largeView.target[2]).toBeCloseTo(4, 6)
    // No hardcoded 5000 mm: the distance tracks the radius, never a constant.
    expect(smallView.distance).toBeLessThan(1)
    expect(largeView.distance).toBeGreaterThan(10)
  })

  it('keeps every corner of the bounds inside the viewport with a 4% margin', () => {
    const scene = cartPoleScene()
    const view = autoView(scene, VIEWPORT, motionPoints(scene, replayOf({ bodyIds: [1], frameCount: 4, pose: cartPolePose })))
    const basis = cameraBasis(view)
    const { min, max } = scene.world.boundsMeters
    for (const x of [min[0], max[0]]) {
      for (const y of [min[1], max[1]]) {
        for (const z of [min[2], max[2]]) {
          const point = projectPoint([x, y, z], basis, VIEWPORT)
          expect(point.visible).toBe(true)
          expect(point.x).toBeGreaterThan(-VIEWPORT.width * 0.04)
          expect(point.x).toBeLessThan(VIEWPORT.width * 1.04)
          expect(point.y).toBeGreaterThan(-VIEWPORT.height * 0.04)
          expect(point.y).toBeLessThan(VIEWPORT.height * 1.04)
        }
      }
    }
    expect(projectPoint(view.target, basis, VIEWPORT).x).toBeCloseTo(VIEWPORT.width / 2, 6)
  })

  it('zooms towards the pointer without sliding the world point under the cursor', () => {
    const view = autoView(cartPoleScene(), VIEWPORT)
    const ndc: [number, number] = [0.42, -0.28]
    const basis = cameraBasis(view)
    const aspect = VIEWPORT.width / VIEWPORT.height
    const halfHeight = view.distance * basis.tanHalf
    const focus: Vec3 = [
      view.target[0] + basis.right[0] * ndc[0] * halfHeight * aspect + basis.up[0] * ndc[1] * halfHeight,
      view.target[1] + basis.right[1] * ndc[0] * halfHeight * aspect + basis.up[1] * ndc[1] * halfHeight,
      view.target[2] + basis.right[2] * ndc[0] * halfHeight * aspect + basis.up[2] * ndc[1] * halfHeight,
    ]
    const before = projectPoint(focus, basis, VIEWPORT)
    const zoomed = zoomAtPointer(view, 1.6, ndc, VIEWPORT)
    const after = projectPoint(focus, cameraBasis(zoomed), VIEWPORT)
    expect(after.x).toBeCloseTo(before.x, 6)
    expect(after.y).toBeCloseTo(before.y, 6)
    expect(zoomed.distance).toBeCloseTo(view.distance * 1.6, 6)
  })

  it('pans by exactly one pixel per pixel dragged, and stops tilting at the pole', () => {
    const view = autoView(cartPoleScene(), VIEWPORT)
    const panned = panBy(view, 120, -40, VIEWPORT)
    const before = projectPoint(view.target, cameraBasis(view), VIEWPORT)
    const after = projectPoint(view.target, cameraBasis(panned), VIEWPORT)
    // Dragging right pushes the scene right: the old target moves +120 px.
    expect(after.x - before.x).toBeCloseTo(120, 4)
    expect(after.y - before.y).toBeCloseTo(40, 4)
    expect(projectPoint(panned.target, cameraBasis(panned), VIEWPORT).x).toBeCloseTo(VIEWPORT.width / 2, 6)

    // Orbit never flips over the pole, whatever the drag distance.
    expect(orbitBy(view, 0, 5).elevation).toBe(1.45)
    expect(orbitBy(view, 0, -5).elevation).toBe(-1.45)
  })

  it('reprojects an MJCF camera pose: MuJoCo cameras look down their local +Z', () => {
    const scene = cartPoleScene()
    const camera = scene.cameras[0]!
    const pose: BodyPose = { pos: camera.localPos, quat: camera.localQuatWxyz }
    const view = viewFromCameraPose(scene, pose, camera.fovyDeg, VIEWPORT)
    expect(view.azimuth).toBeCloseTo(-Math.PI / 2, 6)
    expect(view.elevation).toBeCloseTo(0, 6)
    expect(view.target).toEqual(camera.localPos)
    expect(view.fovDeg).toBe(45)

    const poses = resolvePoses(scene, null, 0).poses
    poses.set(1, { pos: [0.4, 0, 0.05], quat: [1, 0, 0, 0] })
    const named = namedCameraView(scene, poses, 'overview', VIEWPORT)
    expect(named).not.toBeNull()
    expect(named!.target[0]).toBeCloseTo(0.4, 6)
    expect(namedCameraView(scene, poses, 'missing', VIEWPORT)).toBeNull()
  })

  it('clamps frames and ignores non-finite indices', () => {
    const replay = replayOf({ bodyIds: [1], frameCount: 40, pose: cartPolePose })
    expect(clampFrame(replay, -5)).toBe(0)
    expect(clampFrame(replay, 999)).toBe(39)
    expect(clampFrame(replay, Number.NaN)).toBe(0)
  })
})

/* ------------------------------------------------------------------ *
 * Poses, overlays and trails
 * ------------------------------------------------------------------ */

describe('pose and overlay data', () => {
  it('reads measured body poses from the binary stream, never a commanded value', () => {
    const scene = cartPoleScene()
    const replay = replayOf({ bodyIds: [1, 2, 3], frameCount: 40, pose: cartPolePose })
    const pose = bodyPose(scene, replay, 20, 'cart')
    expect(pose).not.toBeNull()
    for (let axis = 0; axis < 3; axis += 1) expect(pose!.pos[axis]).toBeCloseTo(cartPolePose(20, 0).pos[axis]!, 4)
    expect(bodyPose(scene, replay, 20, 'missing')).toBeNull()

    // A welded body outside the stream comes from the host hint, and its absence
    // is reported instead of silently drawing at the origin.
    const armScene = stlArmScene(boxMesh([0.1, 0.05, 0.03]))
    const armReplay = replayOf({ bodyIds: [2, 3], frameCount: 40, pose: stlArmPose })
    const partialReplay = replayOf({ bodyIds: [2], frameCount: 40, pose: stlArmPose })
    const missingHint = resolvePoses(armScene, partialReplay, 0, {})
    expect(missingHint.diagnostics.map((entry) => entry.code)).toContain('welded_body_frame_missing')
    const withHint = resolvePoses(armScene, armReplay, 0, STL_EXTRAS)
    expect(withHint.diagnostics).toEqual([])
    expect(withHint.poses.get(1)?.pos).toEqual([0, 0, 0.05])
  })

  it('scales contact arrows by normal force and shifts colour from holding to sliding', () => {
    const holding = contactArrow(CONTACT([0, 0, 0.01], [0, 0, 2], 50, 0), 1, 200)
    const pressing = contactArrow(CONTACT([0, 0, 0.01], [0, 0, 2], 200, 0), 1, 200)
    expect(holding.direction).toEqual([0, 0, 1])
    expect(pressing.length).toBeGreaterThan(holding.length * 2)

    const sliding = contactArrow(CONTACT([0, 0, 0.01], [0, 0, 1], 100, 100), 1, 200)
    expect(holding.colour.getHSL({ h: 0, s: 0, l: 0 }).h).toBeCloseTo(0.45, 2)
    expect(sliding.colour.getHSL({ h: 0, s: 0, l: 0 }).h).toBeCloseTo(0, 2)
  })

  it('precomputes a trail for any named dynamic body and refuses static ones', () => {
    const scene = quadrupedScene()
    const replay = replayOf({ bodyIds: [1, 2, 3, 4, 5], frameCount: 40, pose: quadrupedPose })
    const trail = buildTrail(scene, replay, 'leg_rear_left')
    expect(trail).not.toBeNull()
    expect(trail!.length).toBe(40 * 3)
    expect(trail![0]).toBeCloseTo(quadrupedPose(0, 3).pos[0], 5)
    expect(trail![39 * 3 + 2]).toBeCloseTo(quadrupedPose(39, 3).pos[2], 5)
    expect(buildTrail(scene, replay, 'world')).toBeNull()
    expect(buildTrail(scene, replay, 'torso')).not.toBeNull()
  })

  it('aligns a compare revision by simulation time, not by frame index', () => {
    const main = replayOf({ bodyIds: [2, 3], frameCount: 40, sampleHz: 50, pose: stlArmPose })
    const compare = replayOf({
      bodyIds: [2, 3],
      frameCount: 20,
      sampleHz: 25,
      pose: (frame, slot) => stlArmPose(frame * 2, slot),
    })
    expect(alignCompareFrame(main, compare, 20)).toBe(10)
    expect(alignCompareFrame(main, compare, 39)).toBe(19)
    expect(alignCompareFrame(null, compare, 0)).toBe(0)
  })

  it('resolves the tendon anchors of a welded body from the host path', () => {
    const scene = stlArmScene(boxMesh([0.1, 0.05, 0.03]))
    const replay = replayOf({ bodyIds: [2, 3], frameCount: 40, pose: stlArmPose })
    const poses = resolvePoses(scene, replay, 10, STL_EXTRAS).poses
    const pedestal = poses.get(1)!
    const anchor = worldAnchorPoint(pedestal, [0.02, 0, 0.18])
    for (let axis = 0; axis < 3; axis += 1) expect(anchor[axis]).toBeCloseTo([0.02, 0, 0.23][axis]!, 5)
    const arm = poses.get(2)!
    const armAnchor = worldAnchorPoint(arm, [0.12, 0, 0])
    expect(armAnchor[0]).not.toBeCloseTo(arm.pos[0] + 0.12, 6)
  })
})

/* ------------------------------------------------------------------ *
 * 2D fallback: three topologies, one projection path
 * ------------------------------------------------------------------ */

describe('2D fallback', () => {
  function shapesFor(
    scene: UniversalSceneV1,
    replay: ReplayReader,
    extras: typeof STL_EXTRAS | undefined,
    frame: number,
    overlays: OverlayKind[],
    mesh?: MeshFixture,
    trailTargets: string[] = [],
  ): { shapes: SvgShape[]; view: OrbitView } {
    const view = autoView(scene, VIEWPORT, motionPoints(scene, replay, 12, extras))
    const extents: Record<string, MeshExtent> = {}
    if (mesh) {
      for (const entry of scene.geoms) {
        if (entry.type !== 'mesh' || !entry.meshRef) continue
        const extent = meshExtent(entry, scene.meshes, mesh.buffer)
        if (extent) extents[entry.meshRef] = extent
      }
    }
    const trails = trailTargets.flatMap((target) => {
      const points = buildTrail(scene, replay, target)
      return points ? [{ label: target, points, visibleFrames: frame + 1 }] : []
    })
    const poses = resolvePoses(scene, replay, frame, extras).poses
    const tendons = (extras?.tendonPaths ?? []).map((path) => ({
      rgba: path.rgba ?? ([0.62, 0.63, 0.66, 1] as [number, number, number, number]),
      points: path.anchors.flatMap((entry) => {
        const body = scene.bodies.find((candidate) => candidate.name === entry.body)
        const pose = body ? poses.get(body.id) : undefined
        return pose ? [worldAnchorPoint(pose, entry.localPos)] : []
      }),
    }))
    return {
      view,
      shapes: buildFallbackShapes({
        scene,
        poses,
        view,
        viewport: VIEWPORT,
        overlays: new Set(overlays),
        contacts: replay.contactsAt(frame),
        trails,
        tendons,
        meshExtents: mesh ? extents : undefined,
        extent: sceneRadius(scene, motionPoints(scene, replay, 12, extras)),
        maxNormal: 200,
      }),
    }
  }

  it('draws a cart-pole silhouette with its floor, bodies, trail and contact lines', () => {
    const { scene, replay } = topologies()[0]!
    const { view, shapes } = shapesFor(scene, replay, undefined, 20, ['contacts', 'axes', 'trails'], undefined, ['cart'])
    const polygons = shapes.filter((entry) => entry.type === 'polygon')
    // floor + cart + pole; the tip is a sphere, so it becomes a circle.
    const polygonKeys = polygons.map((entry) => entry.key).sort()
    expect(polygonKeys).toEqual(['geom-0', 'geom-1', 'geom-2'])
    expect(shapes.some((entry) => entry.key === 'geom-3' && entry.type === 'circle')).toBe(true)
    expect(shapes.filter((entry) => entry.key.startsWith('contact-')).length).toBe(1)
    expect(shapes.filter((entry) => entry.key.startsWith('axis-')).length).toBe(3)
    expect(shapes.filter((entry) => entry.key.startsWith('trail-cart-')).length).toBe(20)
    const basis = cameraBasis(view)
    for (const shape of shapes) {
      if (shape.type === 'polygon') {
        expect(shape.points.length).toBeGreaterThanOrEqual(3)
        for (const [x, y] of shape.points) {
          expect(Number.isFinite(x)).toBe(true)
          expect(Number.isFinite(y)).toBe(true)
          expect(x).toBeGreaterThan(-VIEWPORT.width)
          expect(x).toBeLessThan(VIEWPORT.width * 2)
        }
      }
    }
    // The axis triad starts at the world origin, which is not the scene centre.
    expect(projectPoint([0, 0, 0], basis, VIEWPORT).visible).toBe(true)
  })

  it('draws four feet and four contact arrows for the quadruped topology', () => {
    const { scene, replay } = topologies()[1]!
    const { shapes } = shapesFor(scene, replay, undefined, 20, ['contacts'], undefined, ['torso'])
    const circles = shapes.filter((entry) => entry.type === 'circle')
    expect(circles.length).toBe(4)
    // floor, torso and four capsules.
    expect(shapes.filter((entry) => entry.type === 'polygon').length).toBe(6)
    expect(shapes.filter((entry) => entry.key.startsWith('contact-')).length).toBe(4)
    expect(shapes.filter((entry) => entry.key.startsWith('trail-torso-')).length).toBe(20)
    expect(peakContactCount(replay)).toBe(4)
  })

  it('draws the STL arm from its real mesh extent, plus its tendon and trail', () => {
    const fixture = topologies()[2]!
    const { scene, replay, extras, mesh } = fixture
    const { view, shapes } = shapesFor(scene, replay, extras, 20, ['contacts', 'tendons', 'trails'], mesh, ['arm'])
    const bracket = shapes.find((entry) => entry.key === 'geom-2')
    expect(bracket?.type).toBe('polygon')
    if (bracket?.type !== 'polygon') return

    // Independent expectation: project the true 0.26 m bracket extent and the
    // silhouette must match it, not the unit cube a data-blind fallback draws.
    const armPose = stlArmPose(20, 0)
    const corners: Vec3[] = []
    for (const x of [-0.13, 0.13]) {
      for (const y of [-0.05, 0.05]) {
        for (const z of [-0.04, 0.04]) corners.push(worldAnchorPoint(armPose, [x, y, z]))
      }
    }
    const basis = cameraBasis(view)
    const projected = corners.map((corner) => projectPoint(corner, basis, VIEWPORT))
    const trueWidth = Math.max(...projected.map((point) => point.x)) - Math.min(...projected.map((point) => point.x))
    const drawnWidth = Math.max(...bracket.points.map(([x]) => x)) - Math.min(...bracket.points.map(([x]) => x))
    expect(drawnWidth).toBeCloseTo(trueWidth, 0)
    expect(drawnWidth).toBeLessThan(VIEWPORT.width * 0.4)

    expect(shapes.filter((entry) => entry.key.startsWith('tendon-0-')).length).toBeGreaterThan(0)
    expect(shapes.filter((entry) => entry.key.startsWith('trail-arm-')).length).toBe(20)
  })

  it('switches to collision wireframes without dropping the visual silhouette', () => {
    const { scene, replay } = topologies()[1]!
    const plain = shapesFor(scene, replay, undefined, 6, [])
    const collision = shapesFor(scene, replay, undefined, 6, ['collision-geoms'])
    const feet = (shapes: SvgShape[]): SvgShape[] => shapes.filter((entry) => entry.key === 'foot_0' || entry.key.startsWith('geom-6'))
    expect(feet(collision.shapes).length).toBeGreaterThan(0)
    const plainOpacity = plain.shapes.find((entry) => entry.key === 'geom-1')?.opacity ?? 0
    const collisionOpacity = collision.shapes.find((entry) => entry.key === 'geom-1')?.opacity ?? 1
    expect(collisionOpacity).toBeLessThan(plainOpacity)
  })
})

/* ------------------------------------------------------------------ *
 * Component: fallback rendering, keyboard, overlays, GPU wiring
 * ------------------------------------------------------------------ */

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

interface FakeRenderer {
  updates: RenderFrameInput[]
  update: Mock<[RenderFrameInput], void>
  resize: Mock<[Viewport, number], void>
  stats: () => SceneStats
  diagnostics: () => readonly []
  dispose: () => void
  disposed: () => boolean
}

function fakeRenderer(): FakeRenderer {
  let disposed = false
  const updates: RenderFrameInput[] = []
  const zeros: SceneStats = { bodies: 0, geoms: 0, ghosts: 0, geometries: 0, textures: 0, drawCalls: 0, triangles: 0 }
  return {
    updates,
    update: vi.fn((input: RenderFrameInput) => {
      updates.push(input)
    }),
    resize: vi.fn(),
    stats: () => (disposed ? zeros : { bodies: 4, geoms: 8, ghosts: 0, geometries: 9, textures: 0, drawCalls: 7, triangles: 640 }),
    diagnostics: () => [],
    dispose: () => {
      disposed = true
    },
    disposed: () => disposed,
  }
}

describe('viewer without WebGL', () => {
  it('renders the 2D projection instead of a blank stage on every topology', async () => {
    vi.stubGlobal('WebGL2RenderingContext', undefined)
    const trails: Record<string, string[]> = { 'cart-pole': ['cart'], quadruped: ['torso'], 'stl-arm': ['arm'] }
    for (const topology of topologies()) {
      const { container, unmount } = render(
        <UniversalSceneViewer
          scene={topology.scene}
          replay={topology.replay}
          extras={topology.extras}
          meshBuffer={topology.mesh?.buffer ?? null}
          frameIndex={12}
          overlays={['contacts', 'tendons', 'axes']}
          trailTargets={trails[topology.name] ?? []}
        />,
      )
      const svg = await waitFor(() => {
        const found = container.querySelector('[data-role="universal-scene-fallback"]')
        expect(found).not.toBeNull()
        return found as SVGSVGElement
      })
      expect(svg.querySelectorAll('polygon, circle, line').length).toBeGreaterThan(0)
      expect(container.querySelector('[data-role="universal-scene-notice"]')?.textContent).toContain('二维投影回退')
      expect(container.querySelector('[data-role="universal-scene-status"]')?.textContent).toContain('二维投影')
      unmount()
    }
  })

  it('orbits with the arrow keys, zooms with +/-, and restores with Home', async () => {
    vi.stubGlobal('WebGL2RenderingContext', undefined)
    const { scene, replay } = topologies()[0]!
    const { container, getByRole } = render(
      <UniversalSceneViewer scene={scene} replay={replay} frameIndex={0} overlays={['contacts']} />,
    )
    const stage = getByRole('group')
    const firstPoints = (): string =>
      container.querySelector('[data-shape="geom-1"]')?.getAttribute('points') ?? ''
    await waitFor(() => expect(firstPoints()).not.toBe(''))

    const before = firstPoints()
    fireEvent.keyDown(stage, { key: 'ArrowRight' })
    await waitFor(() => expect(firstPoints()).not.toBe(before))
    const orbited = firstPoints()

    fireEvent.keyDown(stage, { key: '+' })
    await waitFor(() => expect(firstPoints()).not.toBe(orbited))

    fireEvent.keyDown(stage, { key: 'Home' })
    await waitFor(() => expect(firstPoints()).toBe(before))

    // Modifier chords belong to the host, not the viewer.
    const guarded = firstPoints()
    fireEvent.keyDown(stage, { key: 'ArrowLeft', ctrlKey: true })
    expect(firstPoints()).toBe(guarded)
  })

  it('drives the projection from the controlled frame index', async () => {
    vi.stubGlobal('WebGL2RenderingContext', undefined)
    const { scene, replay } = topologies()[0]!
    const { container, rerender } = render(<UniversalSceneViewer scene={scene} replay={replay} frameIndex={0} />)
    const cart = (): string => container.querySelector('[data-shape="geom-1"]')?.getAttribute('points') ?? ''
    await waitFor(() => expect(cart()).not.toBe(''))

    const atZero = cart()
    rerender(<UniversalSceneViewer scene={scene} replay={replay} frameIndex={39} />)
    await waitFor(() => expect(cart()).not.toBe(atZero))
    expect(container.querySelector('[data-role="universal-scene-status"]')?.textContent).toContain('第 40 帧')
  })

  it('exposes overlay state through aria-pressed and disables overlays with no data', async () => {
    vi.stubGlobal('WebGL2RenderingContext', undefined)
    const { scene, replay } = topologies()[0]!
    const { getByRole } = render(<UniversalSceneViewer scene={scene} replay={replay} frameIndex={20} overlays={[]} />)
    const contacts = getByRole('button', { name: '接触力箭头' })
    const trails = getByRole('button', { name: '运动轨迹' })
    const tendons = getByRole('button', { name: '肌腱' })
    expect(contacts.getAttribute('aria-pressed')).toBe('false')
    expect(trails).toHaveProperty('disabled', true)
    expect(tendons).toHaveProperty('disabled', true)

    fireEvent.click(contacts)
    expect(contacts.getAttribute('aria-pressed')).toBe('true')
  })

  it('keeps the toolbar wrap-capable so a narrow rail never overflows horizontally', () => {
    vi.stubGlobal('WebGL2RenderingContext', undefined)
    const { scene, replay } = topologies()[1]!
    const { container, getByRole } = render(<UniversalSceneViewer scene={scene} replay={replay} frameIndex={0} />)
    const root = container.firstElementChild as HTMLElement
    expect(root.style.width).toBe('100%')
    expect(root.style.minWidth).toBe('0px')
    expect(root.style.overflow).toBe('hidden')
    const toolbar = getByRole('toolbar')
    expect(toolbar.style.flexWrap).toBe('wrap')
    expect(toolbar.style.minWidth).toBe('0px')
    const select = container.querySelector('select[aria-label="视角"]') as HTMLSelectElement
    expect(select.style.maxWidth).toBe('148px')
  })
})

describe('viewer with a GPU boundary', () => {
  async function gpuHarness(): Promise<{
    container: HTMLElement
    canvas: HTMLCanvasElement
    renderer: FakeRenderer
    statuses: ViewerStatus[]
    createRenderer: Mock<[], FakeRenderer>
  }> {
    const renderer = fakeRenderer()
    const statuses: ViewerStatus[] = []
    const createRenderer = vi.fn(() => renderer)
    const { scene, replay } = topologies()[0]!
    const { container } = render(
      <UniversalSceneViewer
        scene={scene}
        replay={replay}
        frameIndex={7}
        onStatusChange={(status) => {
          statuses.push(status)
        }}
        createRenderer={createRenderer}
      />,
    )
    await waitFor(() => expect(createRenderer).toHaveBeenCalledTimes(1))
    const canvas = container.querySelector('[data-role="universal-scene-canvas"]') as HTMLCanvasElement
    return { container, canvas, renderer, statuses, createRenderer }
  }

  function stubWebgl(): void {
    vi.stubGlobal('WebGL2RenderingContext', class {})
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as never)
  }

  it('creates one renderer, resizes it and forwards the controlled frame', async () => {
    stubWebgl()
    const { container, canvas, renderer } = await gpuHarness()

    await waitFor(() => expect(renderer.updates.length).toBeGreaterThan(0))
    expect(renderer.resize).toHaveBeenCalled()
    // jsdom has no layout, so the stage keeps its 640x360 default until a real
    // ResizeObserver reports; the resize still must happen before the first draw.
    expect(renderer.resize.mock.calls.at(-1)?.[0]).toEqual({ width: 640, height: 360 })
    expect(renderer.updates.at(-1)?.frameIndex).toBe(7)
    expect(container.querySelector('[data-role="universal-scene-status"]')?.textContent).toContain('实时三维')
    expect(canvas.style.display).toBe('block')
  })

  it('falls back to 2D on context loss and rebuilds on restore', async () => {
    stubWebgl()
    const { container, canvas, renderer, statuses, createRenderer } = await gpuHarness()
    await waitFor(() => expect(renderer.updates.length).toBeGreaterThan(0))

    const lost = new Event('webglcontextlost', { cancelable: true })
    canvas.dispatchEvent(lost)
    expect(lost.defaultPrevented).toBe(true)
    await waitFor(() => expect(canvas.style.display).toBe('none'))
    expect(container.querySelector('[data-role="universal-scene-notice"]')?.textContent).toContain('上下文已丢失')
    expect(renderer.disposed()).toBe(true)
    await waitFor(() => expect(statuses.some((status) => status.mode === 'svg')).toBe(true))

    canvas.dispatchEvent(new Event('webglcontextrestored'))
    // A restore bumps the generation, which builds a brand new renderer.
    await waitFor(() => expect(createRenderer).toHaveBeenCalledTimes(2))
    expect(canvas.style.display).toBe('block')
  })

  it('disposes every GPU allocation on unmount and reports a zeroed status', async () => {
    stubWebgl()
    const renderer = fakeRenderer()
    const statuses: ViewerStatus[] = []
    const createRenderer = vi.fn(() => renderer)
    const { scene, replay } = topologies()[2]!
    const mesh = boxMesh([0.13, 0.05, 0.04])
    const { unmount } = render(
      <UniversalSceneViewer
        scene={scene}
        replay={replay}
        extras={STL_EXTRAS}
        meshBuffer={mesh.buffer}
        frameIndex={3}
        createRenderer={createRenderer}
        onStatusChange={(status) => {
          statuses.push(status)
        }}
      />,
    )
    await waitFor(() => expect(renderer.updates.length).toBeGreaterThan(0))
    unmount()
    expect(renderer.disposed()).toBe(true)
    const disposedStatus = statuses.at(-1)
    expect(disposedStatus?.mode).toBe('disposed')
    expect(disposedStatus?.stats).toEqual({
      bodies: 0,
      geoms: 0,
      ghosts: 0,
      geometries: 0,
      textures: 0,
      drawCalls: 0,
      triangles: 0,
    })
  })

  it('builds a fresh renderer per mount so repeated scene switches cannot leak', async () => {
    stubWebgl()
    const created: FakeRenderer[] = []
    const createRenderer = vi.fn(() => {
      const renderer = fakeRenderer()
      created.push(renderer)
      return renderer
    })
    const { scene, replay } = topologies()[0]!
    const first = render(
      <UniversalSceneViewer scene={scene} replay={replay} frameIndex={0} createRenderer={createRenderer} />,
    )
    await waitFor(() => expect(created.length).toBe(1))
    first.unmount()
    expect(created[0]?.disposed()).toBe(true)

    const second = render(
      <UniversalSceneViewer scene={scene} replay={replay} frameIndex={0} createRenderer={createRenderer} />,
    )
    await waitFor(() => expect(created.length).toBe(2))
    expect(created[0]?.disposed()).toBe(true)
    second.unmount()
    expect(created[1]?.disposed()).toBe(true)
  })
})

