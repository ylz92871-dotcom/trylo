import { describe, expect, it } from 'vitest'
import {
  createReplayReader,
  openReplay,
  parseReplayMeta,
  ReplayValidationError,
} from './replay-loader'

const FRAME_COUNT = 5
const STRIDE_FLOATS = 24
const STRIDE_BYTES = STRIDE_FLOATS * 4

function baseMeta(): Record<string, unknown> {
  return {
    schema: 'trylo-embodiment-replay/1',
    runId: 'run-0002',
    sceneSha256: 'a'.repeat(64),
    frameCount: FRAME_COUNT,
    sampleHz: 100,
    dynamicBodyIds: [1, 2],
    frameLayout: [
      { field: 'time', count: 1 },
      { field: 'dynamicBodyPos', count: 6 },
      { field: 'dynamicBodyQuatWxyz', count: 8 },
      { field: 'qpos', count: 2 },
      { field: 'qvel', count: 2 },
      { field: 'ctrl', count: 1 },
      { field: 'actuatorForce', count: 1 },
      { field: 'sensorData', count: 3 },
    ],
    frameStrideBytes: STRIDE_BYTES,
    channelLayout: [
      { channel: 'qpos.hip', field: 'qpos', offset: 0, dim: 1, unit: 'rad' },
      { channel: 'qpos.knee', field: 'qpos', offset: 1, dim: 1, unit: 'rad' },
      { channel: 'ctrl.hip', field: 'ctrl', offset: 0, dim: 1, unit: 'Nm' },
      { channel: 'sensor.pad', field: 'sensorData', offset: 0, dim: 2, unit: 'N' },
      { channel: 'body.torso.pos', field: 'dynamicBodyPos', offset: 0, dim: 3, unit: 'm' },
    ],
    sparseEvents: [{ frame: 2, tS: 0.2, kind: 'contact_begin', label: '触地', severity: 'info' }],
    contactFrames: [
      {
        frame: 2,
        contacts: [
          {
            pos: [0, 0, 0],
            normal: [0, 0, 1],
            forceNormalN: 12.5,
            forceTangentN: 1.5,
            geomA: 3,
            geomB: 7,
          },
        ],
      },
    ],
  }
}

function buildBuffer(times?: readonly number[]): ArrayBuffer {
  const buffer = new ArrayBuffer(FRAME_COUNT * STRIDE_BYTES)
  const view = new DataView(buffer)
  let cursor = 0
  const push = (value: number): void => {
    view.setFloat32(cursor * 4, value, true)
    cursor += 1
  }
  for (let frame = 0; frame < FRAME_COUNT; frame += 1) {
    push(times?.[frame] ?? frame * 0.01)
    for (const value of [frame, frame + 1, frame + 2, frame + 10, frame + 11, frame + 12])
      push(value)
    for (let index = 0; index < 8; index += 1) push(frame + index)
    push(frame * 0.1)
    push(frame * 0.2)
    push(frame * 0.5)
    push(frame * 0.6)
    push(frame)
    push(frame * 2)
    push(frame * 3)
    push(frame * 3 + 1)
    push(100 + frame)
  }
  return buffer
}

function rejectionCode(run: () => unknown): string {
  try {
    run()
  } catch (error) {
    if (error instanceof ReplayValidationError) return error.code
    throw error
  }
  throw new Error('expected a ReplayValidationError')
}

function readerFor(
  meta: Record<string, unknown> = baseMeta(),
): ReturnType<typeof createReplayReader> {
  return createReplayReader(JSON.stringify(meta), buildBuffer())
}

describe('replay.v1 binary frames', () => {
  it('decodes an arbitrary frame by stride without scanning', () => {
    const reader = readerFor()
    expect(reader.frameCount).toBe(FRAME_COUNT)
    expect(reader.strideBytes).toBe(STRIDE_BYTES)
    expect(reader.byteLength).toBe(FRAME_COUNT * STRIDE_BYTES)

    const frame = reader.readFrame(3)
    expect(frame.index).toBe(3)
    expect(frame.timeS).toBeCloseTo(0.03, 6)
    expect(Array.from(frame.dynamicBodyPos)).toEqual([3, 4, 5, 13, 14, 15])
    expect(Array.from(frame.dynamicBodyQuatWxyz)).toEqual([3, 4, 5, 6, 7, 8, 9, 10])
    expect(frame.qpos[0]).toBeCloseTo(0.3, 5)
    expect(frame.qpos[1]).toBeCloseTo(0.6, 5)
    expect(frame.qvel[0]).toBeCloseTo(1.5, 5)
    expect(frame.ctrl[0]).toBe(3)
    expect(frame.actuatorForce[0]).toBe(6)
    expect(Array.from(frame.sensorData)).toEqual([9, 10, 103])

    // Jumping backwards and forwards proves the read has no hidden cursor.
    expect(reader.readFrame(0).ctrl[0]).toBe(0)
    expect(reader.readFrame(4).timeS).toBeCloseTo(0.04, 6)
    expect(reader.readFrame(1).ctrl[0]).toBe(1)
  })

  it('reads a named channel and one of its components', () => {
    const reader = readerFor()
    const knee = reader.readSeries('qpos.knee')
    expect(knee).toHaveLength(FRAME_COUNT)
    ;[0, 0.2, 0.4, 0.6, 0.8].forEach((value, index) => expect(knee[index]).toBeCloseTo(value, 5))

    const secondPad = reader.readSeries('sensor.pad', 1)
    expect(Array.from(secondPad)).toEqual([1, 4, 7, 10, 13])
    const torsoZ = reader.readSeries('body.torso.pos', 2)
    expect(Array.from(torsoZ)).toEqual([2, 3, 4, 5, 6])
  })

  it('finds frames and contacts by time and index', () => {
    const reader = readerFor()
    expect(reader.indexAtTime(0)).toBe(0)
    expect(reader.indexAtTime(0.021)).toBe(2)
    expect(reader.indexAtTime(0.03)).toBe(3)
    expect(reader.indexAtTime(-1)).toBe(0)
    expect(reader.indexAtTime(99)).toBe(FRAME_COUNT - 1)

    expect(reader.contactsAt(2)).toHaveLength(1)
    expect(reader.contactsAt(2)[0]?.forceNormalN).toBe(12.5)
    expect(reader.contactsAt(0)).toEqual([])
    expect(reader.events).toHaveLength(1)
    expect(reader.events[0]?.kind).toBe('contact_begin')
  })

  it('refuses out-of-range and non-integer frame indexes', () => {
    const reader = readerFor()
    for (const index of [-1, FRAME_COUNT, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(rejectionCode(() => reader.readFrame(index))).toBe('frame_out_of_range')
    }
    expect(rejectionCode(() => reader.contactsAt(FRAME_COUNT))).toBe('frame_out_of_range')
    expect(rejectionCode(() => reader.readSeries('qpos.hidden'))).toBe('unknown_channel')
    expect(rejectionCode(() => reader.readSeries('sensor.pad', 2))).toBe('invalid_value')
  })

  it('rejects truncated and oversized binaries', () => {
    const meta = parseReplayMeta(baseMeta())
    expect(
      rejectionCode(() => openReplay(meta, buildBuffer().slice(0, STRIDE_BYTES * FRAME_COUNT - 4))),
    ).toBe('length_mismatch')
    const oversized = new ArrayBuffer(STRIDE_BYTES * FRAME_COUNT + 4)
    expect(rejectionCode(() => openReplay(meta, oversized))).toBe('length_mismatch')
  })

  it('fails closed on a header that lies about its layout', () => {
    const unknown = baseMeta()
    ;(unknown.frameLayout as Array<{ field: string }>)[1]!.field = 'mystery'
    expect(rejectionCode(() => parseReplayMeta(unknown))).toBe('invalid_value')

    const duplicate = baseMeta()
    ;(duplicate.frameLayout as Array<{ field: string }>)[2]!.field = 'time'
    expect(rejectionCode(() => parseReplayMeta(duplicate))).toBe('duplicate_block')

    const lateClock = baseMeta()
    lateClock.frameLayout = [
      { field: 'qpos', count: 2 },
      { field: 'time', count: 1 },
    ]
    expect(rejectionCode(() => parseReplayMeta(lateClock))).toBe('invalid_layout')

    const wrongBodies = baseMeta()
    ;(wrongBodies.frameLayout as Array<{ count: number }>)[1]!.count = 9
    expect(rejectionCode(() => parseReplayMeta(wrongBodies))).toBe('invalid_layout')

    const beyond = baseMeta()
    ;(beyond.channelLayout as Array<{ offset: number }>)[3]!.offset = 2
    expect(rejectionCode(() => parseReplayMeta(beyond))).toBe('invalid_value')

    const undeclared = baseMeta()
    undeclared.dynamicBodyIds = []
    undeclared.frameLayout = [{ field: 'time', count: 1 }]
    undeclared.frameStrideBytes = 4
    undeclared.channelLayout = [
      { channel: 'ctrl.ghost', field: 'sensorData', offset: 0, dim: 1, unit: 'N' },
    ]
    expect(rejectionCode(() => parseReplayMeta(undeclared))).toBe('invalid_value')

    const missingBodies = baseMeta()
    missingBodies.frameLayout = [{ field: 'time', count: 1 }]
    expect(rejectionCode(() => parseReplayMeta(missingBodies))).toBe('invalid_layout')

    const wrongStride = baseMeta()
    wrongStride.frameStrideBytes = STRIDE_BYTES + 4
    expect(rejectionCode(() => parseReplayMeta(wrongStride))).toBe('invalid_layout')

    const duplicateChannel = baseMeta()
    ;(duplicateChannel.channelLayout as Array<{ channel: string }>)[1]!.channel = 'qpos.hip'
    expect(rejectionCode(() => parseReplayMeta(duplicateChannel))).toBe('invalid_value')

    const wrongSchema = baseMeta()
    wrongSchema.schema = 'trylo-embodiment-replay/2'
    expect(rejectionCode(() => parseReplayMeta(wrongSchema))).toBe('invalid_value')

    const badEvent = baseMeta()
    badEvent.sparseEvents = [{ frame: 99, tS: 9, kind: 'x', label: 'x', severity: 'info' }]
    expect(rejectionCode(() => parseReplayMeta(badEvent))).toBe('frame_out_of_range')

    const badContact = baseMeta()
    badContact.contactFrames = [
      {
        frame: 0,
        contacts: [
          { pos: [0, 0], normal: [0, 0, 1], forceNormalN: 1, forceTangentN: 0, geomA: 1, geomB: 2 },
        ],
      },
    ]
    expect(rejectionCode(() => parseReplayMeta(badContact))).toBe('invalid_value')
  })

  it('supports a declared zero-frame replay without inventing frames', () => {
    const meta = { ...baseMeta(), frameCount: 0, contactFrames: [], sparseEvents: [] }
    const reader = createReplayReader(JSON.stringify(meta), new ArrayBuffer(0))
    expect(reader.frameCount).toBe(0)
    expect(rejectionCode(() => reader.readFrame(0))).toBe('frame_out_of_range')
    expect(rejectionCode(() => reader.indexAtTime(0))).toBe('frame_out_of_range')
  })

  it('refuses to seek across a non-monotonic clock', () => {
    const reader = createReplayReader(
      JSON.stringify(baseMeta()),
      buildBuffer([0, 0.01, 0.5, 0.2, 0.4]),
    )
    expect(rejectionCode(() => reader.indexAtTime(0.3))).toBe('invalid_value')
    expect(reader.timeAt(3)).toBeCloseTo(0.2, 6)
  })

  it('releases the buffer on dispose and rejects later reads', () => {
    const reader = readerFor()
    expect(reader.timeAt(1)).toBeCloseTo(0.01, 6)
    reader.dispose()
    expect(rejectionCode(() => reader.readFrame(1))).toBe('disposed')
    expect(rejectionCode(() => reader.readSeries('qpos.hip'))).toBe('disposed')
  })

  it('reports bad JSON and freezes the canonical header', () => {
    expect(rejectionCode(() => createReplayReader('{', new ArrayBuffer(0)))).toBe('invalid_json')
    const meta = parseReplayMeta(baseMeta())
    expect(Object.isFrozen(meta)).toBe(true)
    expect(Object.isFrozen(meta.frameLayout)).toBe(true)
    expect(meta.frameStrideBytes).toBe(STRIDE_BYTES)
    expect(meta.channelLayout[0]?.channel).toBe('qpos.hip')
  })
})
