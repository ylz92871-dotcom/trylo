/**
 * Reader for `replay.v1.json` + little-endian Float32 `replay.v1.bin`.
 *
 * The frame layout is declared by the meta header, never assumed: the reader
 * computes the stride from the block counts, so an extra channel or a body
 * count change stays valid while a truncated file, a lying header or an
 * out-of-range frame index fails closed. `readFrame` is O(1); series and time
 * lookups are the only loops.
 */
import type {
  ReplayChannelV1,
  ReplayContactFrameV1,
  ReplayContactV1,
  ReplayEventV1,
  ReplayFrameBlockV1,
  ReplayFrameField,
  ReplayMetaV1,
} from './types'

type ChannelField = Exclude<ReplayFrameField, 'time'>

export type ReplayErrorCode =
  | 'invalid_json'
  | 'missing_field'
  | 'invalid_type'
  | 'invalid_value'
  | 'invalid_number'
  | 'duplicate_block'
  | 'invalid_layout'
  | 'length_mismatch'
  | 'unknown_channel'
  | 'frame_out_of_range'
  | 'disposed'

export class ReplayValidationError extends Error {
  readonly code: ReplayErrorCode
  readonly path: string

  constructor(code: ReplayErrorCode, path: string, detail?: string) {
    super(detail ? `${code} at ${path}: ${detail}` : `${code} at ${path}`)
    this.name = 'ReplayValidationError'
    this.code = code
    this.path = path
  }
}

const REPLAY_SCHEMA = 'trylo-embodiment-replay/1'
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const SHA256 = /^[0-9a-f]{64}$/
const FRAME_FIELDS: readonly ReplayFrameField[] = [
  'time',
  'dynamicBodyPos',
  'dynamicBodyQuatWxyz',
  'qpos',
  'qvel',
  'ctrl',
  'actuatorForce',
  'sensorData',
]
const SEVERITIES = ['info', 'warn', 'fail', 'pass'] as const
const BODY_BLOCKS: Partial<Record<ReplayFrameField, number>> = {
  dynamicBodyPos: 3,
  dynamicBodyQuatWxyz: 4,
}

function fail(code: ReplayErrorCode, path: string, detail?: string): never {
  throw new ReplayValidationError(code, path, detail)
}

function record(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail('invalid_type', path, 'expected an object')
  }
  return value as Record<string, unknown>
}

function list(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) fail('invalid_type', path, 'expected an array')
  return value
}

function hasControl(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0
    if (code < 32 || code === 127) return true
  }
  return false
}

function text(value: unknown, path: string): string {
  if (typeof value !== 'string') fail('invalid_type', path, 'expected a string')
  if (value.length === 0 || hasControl(value)) fail('invalid_value', path)
  return value
}

function finiteNumber(value: unknown, path: string, minimum?: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) fail('invalid_number', path)
  if (minimum !== undefined && value < minimum) fail('invalid_number', path)
  return value
}

function integer(value: unknown, path: string, minimum = 0): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum) {
    fail('invalid_number', path)
  }
  return value
}

function triple(value: unknown, path: string): [number, number, number] {
  const items = list(value, path)
  if (items.length !== 3) fail('invalid_value', path, 'expected three numbers')
  return [
    finiteNumber(items[0], `${path}[0]`),
    finiteNumber(items[1], `${path}[1]`),
    finiteNumber(items[2], `${path}[2]`),
  ]
}

function parseBlock(value: unknown, path: string): ReplayFrameBlockV1 {
  const block = record(value, path)
  const field = block.field
  if (typeof field !== 'string' || !(FRAME_FIELDS as readonly string[]).includes(field)) {
    fail('invalid_value', `${path}.field`)
  }
  return { field: field as ReplayFrameField, count: integer(block.count, `${path}.count`) }
}

function parseLayout(value: unknown, bodies: number): ReplayFrameBlockV1[] {
  const blocks = list(value, 'frameLayout').map((entry, index) =>
    parseBlock(entry, `frameLayout[${index}]`),
  )
  if (blocks.length === 0) fail('invalid_layout', 'frameLayout', 'no blocks')
  const first = blocks[0]
  if (!first || first.field !== 'time' || first.count !== 1) {
    fail('invalid_layout', 'frameLayout[0]', 'the first block must be time with one float')
  }
  const seen = new Set<ReplayFrameField>()
  for (const [index, block] of blocks.entries()) {
    if (seen.has(block.field)) fail('duplicate_block', `frameLayout[${index}]`)
    seen.add(block.field)
    const factor = BODY_BLOCKS[block.field]
    if (factor !== undefined && block.count !== factor * bodies) {
      fail('invalid_layout', `frameLayout[${index}].count`, 'must match the dynamic body count')
    }
  }

  if (bodies > 0) {
    for (const field of ['dynamicBodyPos', 'dynamicBodyQuatWxyz'] as const) {
      if (!seen.has(field)) {
        fail('invalid_layout', 'frameLayout', `missing ${field} for ${bodies} dynamic bodies`)
      }
    }
  }
  if (seen.has('qpos') !== seen.has('qvel')) {
    fail('invalid_layout', 'frameLayout', 'qpos and qvel must be declared together')
  }
  return blocks
}

function frameStrideBytes(layout: readonly ReplayFrameBlockV1[]): number {
  const floats = layout.reduce((total, block) => total + block.count, 0)
  const bytes = floats * 4
  if (!Number.isSafeInteger(bytes)) {
    fail('invalid_layout', 'frameLayout', 'stride arithmetic overflows')
  }
  return bytes
}

function parseChannels(value: unknown, blocks: readonly ReplayFrameBlockV1[]): ReplayChannelV1[] {
  const counts = new Map<ReplayFrameField, number>(
    blocks.map((block) => [block.field, block.count]),
  )
  const names = new Set<string>()
  return list(value, 'channelLayout').map((entry, index) => {
    const path = `channelLayout[${index}]`
    const channel = record(entry, path)
    const name = text(channel.channel, `${path}.channel`)
    if (names.has(name)) fail('invalid_value', `${path}.channel`, 'duplicate channel')
    names.add(name)
    if (
      typeof channel.field !== 'string' ||
      channel.field === 'time' ||
      !counts.has(channel.field as ReplayFrameField)
    ) {
      fail('invalid_value', `${path}.field`, 'channel field is not a declared block')
    }
    const field = channel.field as ChannelField
    const offset = integer(channel.offset, `${path}.offset`)
    const dim = integer(channel.dim, `${path}.dim`, 1)
    const count = counts.get(field) ?? 0
    if (offset + dim > count) fail('invalid_value', `${path}.offset`, 'channel exceeds its block')
    const unit = channel.unit
    if (typeof unit !== 'string' || hasControl(unit)) fail('invalid_type', `${path}.unit`)
    return { channel: name, field, offset, dim, unit }
  })
}

function parseEvents(value: unknown, frameCount: number): ReplayEventV1[] {
  return list(value, 'sparseEvents').map((entry, index) => {
    const path = `sparseEvents[${index}]`
    const event = record(entry, path)
    const frame = integer(event.frame, `${path}.frame`)
    if (frame >= frameCount) fail('frame_out_of_range', `${path}.frame`)
    const kind = text(event.kind, `${path}.kind`)
    const label = text(event.label, `${path}.label`)
    const severity = event.severity
    if (typeof severity !== 'string' || !(SEVERITIES as readonly string[]).includes(severity)) {
      fail('invalid_value', `${path}.severity`)
    }
    let data: Record<string, number | string | boolean> | undefined
    if (event.data !== undefined) {
      const source = record(event.data, `${path}.data`)
      data = {}
      for (const [key, value] of Object.entries(source)) {
        if (typeof value === 'number') data[key] = finiteNumber(value, `${path}.data.${key}`)
        else if (typeof value === 'string') data[key] = text(value, `${path}.data.${key}`)
        else if (typeof value === 'boolean') data[key] = value
        else fail('invalid_type', `${path}.data.${key}`)
      }
    }
    return {
      frame,
      tS: finiteNumber(event.tS, `${path}.tS`, 0),
      kind,
      label,
      severity: severity as ReplayEventV1['severity'],
      ...(data === undefined ? {} : { data }),
    }
  })
}

function parseContact(value: unknown, path: string): ReplayContactV1 {
  const contact = record(value, path)
  return {
    pos: triple(contact.pos, `${path}.pos`),
    normal: triple(contact.normal, `${path}.normal`),
    forceNormalN: finiteNumber(contact.forceNormalN, `${path}.forceNormalN`),
    forceTangentN: finiteNumber(contact.forceTangentN, `${path}.forceTangentN`),
    geomA: integer(contact.geomA, `${path}.geomA`),
    geomB: integer(contact.geomB, `${path}.geomB`),
  }
}

function parseContactFrames(value: unknown, frameCount: number): ReplayContactFrameV1[] {
  const seen = new Set<number>()
  return list(value, 'contactFrames').map((entry, index) => {
    const path = `contactFrames[${index}]`
    const frame = integer(record(entry, path).frame, `${path}.frame`)
    if (frame >= frameCount) fail('frame_out_of_range', `${path}.frame`)
    if (seen.has(frame)) fail('invalid_value', `${path}.frame`, 'duplicate contact frame')
    seen.add(frame)
    const contactList = list((entry as Record<string, unknown>).contacts, `${path}.contacts`)
    return {
      frame,
      contacts: contactList.map((item, at) => parseContact(item, `${path}.contacts[${at}]`)),
    }
  })
}

/** Validate an untrusted replay header and freeze the canonical copy. */
export function parseReplayMeta(value: unknown): ReplayMetaV1 {
  const root = record(value, 'meta')
  const schema = text(root.schema, 'schema')
  if (schema !== REPLAY_SCHEMA) fail('invalid_value', 'schema')

  const runId = text(root.runId, 'runId')
  if (!SAFE_ID.test(runId)) fail('invalid_value', 'runId')
  const sceneSha256 = text(root.sceneSha256, 'sceneSha256')
  if (!SHA256.test(sceneSha256)) fail('invalid_value', 'sceneSha256')

  const frameCount = integer(root.frameCount, 'frameCount')
  const sampleHz = finiteNumber(root.sampleHz, 'sampleHz')
  if (sampleHz <= 0) fail('invalid_number', 'sampleHz')

  const bodyIds = list(root.dynamicBodyIds, 'dynamicBodyIds').map((entry, index) =>
    integer(entry, `dynamicBodyIds[${index}]`),
  )
  if (new Set(bodyIds).size !== bodyIds.length)
    fail('invalid_value', 'dynamicBodyIds', 'duplicate body')

  const frameLayout = parseLayout(root.frameLayout, bodyIds.length)
  const strideBytes = frameStrideBytes(frameLayout)
  if (root.frameStrideBytes !== undefined) {
    const declared = integer(root.frameStrideBytes, 'frameStrideBytes', 4)
    if (declared !== strideBytes) {
      fail('invalid_layout', 'frameStrideBytes', `${declared} declared, ${strideBytes} computed`)
    }
  }
  const channelLayout = parseChannels(root.channelLayout, frameLayout)
  const sparseEvents = parseEvents(root.sparseEvents, frameCount)
  const contactFrames = parseContactFrames(root.contactFrames, frameCount)

  return deepFreeze({
    schema: REPLAY_SCHEMA,
    runId,
    sceneSha256,
    frameCount,
    sampleHz,
    dynamicBodyIds: bodyIds,
    frameLayout,
    frameStrideBytes: strideBytes,
    channelLayout,
    sparseEvents,
    contactFrames,
  })
}

export interface ReplayFrame {
  readonly index: number
  readonly timeS: number
  readonly dynamicBodyPos: Float32Array
  readonly dynamicBodyQuatWxyz: Float32Array
  readonly qpos: Float32Array
  readonly qvel: Float32Array
  readonly ctrl: Float32Array
  readonly actuatorForce: Float32Array
  readonly sensorData: Float32Array
}

export interface ReplayReader {
  readonly meta: ReplayMetaV1
  readonly frameCount: number
  readonly sampleHz: number
  readonly strideBytes: number
  readonly byteLength: number
  readonly events: readonly ReplayEventV1[]
  timeAt(index: number): number
  readFrame(index: number): ReplayFrame
  readSeries(channel: string, component?: number): Float32Array
  contactsAt(index: number): readonly ReplayContactV1[]
  indexAtTime(tS: number): number
  dispose(): void
}

const EMPTY = (): Float32Array => new Float32Array(0)

function blockOffsets(
  layout: readonly ReplayFrameBlockV1[],
): Map<ReplayFrameField, { offset: number; count: number }> {
  const offsets = new Map<ReplayFrameField, { offset: number; count: number }>()
  let cursor = 0
  for (const block of layout) {
    offsets.set(block.field, { offset: cursor, count: block.count })
    cursor += block.count
  }
  return offsets
}

/**
 * Bind a replay header to its binary frames. The header is re-validated here so
 * every entry point fails closed; `buffer` must be exactly
 * `frameCount * strideBytes`.
 */
export function openReplay(meta: unknown, buffer: ArrayBuffer): ReplayReader {
  const header = parseReplayMeta(meta)
  const layout = blockOffsets(header.frameLayout)
  const strideFloats = header.frameLayout.reduce((total, block) => total + block.count, 0)
  const strideBytes = header.frameStrideBytes
  if (strideBytes !== strideFloats * 4) {
    fail('invalid_layout', 'frameStrideBytes', 'does not match the declared blocks')
  }
  const expected = header.frameCount * strideBytes
  if (!Number.isSafeInteger(expected))
    fail('invalid_value', 'frameCount', 'frame arithmetic overflows')
  if (buffer.byteLength !== expected) {
    fail(
      'length_mismatch',
      'replay.v1.bin',
      `${buffer.byteLength} bytes for ${header.frameCount} frames`,
    )
  }

  const littleEndian = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1
  let floats: Float32Array | null = littleEndian ? new Float32Array(buffer) : null
  let view: DataView | null = littleEndian ? null : new DataView(buffer)
  const contacts = new Map<number, readonly ReplayContactV1[]>(
    header.contactFrames.map((entry) => [entry.frame, entry.contacts]),
  )
  let ordered: boolean | null = null
  let disposed = false

  const active = (): void => {
    if (disposed) fail('disposed', 'reader')
  }

  const checkFrame = (index: number, path = 'frame'): number => {
    active()
    if (!Number.isSafeInteger(index) || index < 0 || index >= header.frameCount) {
      fail('frame_out_of_range', path, `${index} of ${header.frameCount}`)
    }
    return index
  }

  const floatAt = (frame: number, offset: number): number => {
    const at = frame * strideFloats + offset
    if (floats) return floats[at] as number
    return (view as DataView).getFloat32(at * 4, true)
  }

  const slice = (frame: number, field: ReplayFrameField): Float32Array => {
    const block = layout.get(field)
    if (block === undefined || block.count === 0) return EMPTY()
    const start = frame * strideFloats + block.offset
    if (floats) return floats.subarray(start, start + block.count)
    const copy = new Float32Array(block.count)
    for (let index = 0; index < block.count; index += 1)
      copy[index] = floatAt(frame, block.offset + index)
    return copy
  }

  const ensureOrdered = (): void => {
    if (ordered !== null) return
    for (let index = 1; index < header.frameCount; index += 1) {
      if (floatAt(index, 0) < floatAt(index - 1, 0))
        fail('invalid_value', 'replay.v1.bin', 'time is not monotonic')
    }
    ordered = true
  }

  return {
    meta: header,
    frameCount: header.frameCount,
    sampleHz: header.sampleHz,
    strideBytes,
    byteLength: buffer.byteLength,
    events: header.sparseEvents,
    timeAt(index) {
      checkFrame(index)
      return floatAt(index, 0)
    },
    readFrame(index) {
      const frame = checkFrame(index)
      return {
        index: frame,
        timeS: floatAt(frame, 0),
        dynamicBodyPos: slice(frame, 'dynamicBodyPos'),
        dynamicBodyQuatWxyz: slice(frame, 'dynamicBodyQuatWxyz'),
        qpos: slice(frame, 'qpos'),
        qvel: slice(frame, 'qvel'),
        ctrl: slice(frame, 'ctrl'),
        actuatorForce: slice(frame, 'actuatorForce'),
        sensorData: slice(frame, 'sensorData'),
      }
    },
    readSeries(channel, component = 0) {
      active()
      const found = header.channelLayout.find((entry) => entry.channel === channel)
      if (found === undefined) fail('unknown_channel', 'channel', channel)
      if (!Number.isSafeInteger(component) || component < 0 || component >= found.dim) {
        fail('invalid_value', 'component', `${component} of ${found.dim}`)
      }
      const block = layout.get(found.field)
      if (block === undefined) fail('invalid_layout', 'channel', channel)
      const series = new Float32Array(header.frameCount)
      const offset = block.offset + found.offset + component
      for (let frame = 0; frame < header.frameCount; frame += 1)
        series[frame] = floatAt(frame, offset)
      return series
    },
    contactsAt(index) {
      checkFrame(index)
      return contacts.get(index) ?? []
    },
    indexAtTime(tS) {
      active()
      finiteNumber(tS, 'tS')
      if (header.frameCount === 0) fail('frame_out_of_range', 'indexAtTime', 'empty replay')
      ensureOrdered()
      let low = 0
      let high = header.frameCount - 1
      while (low < high) {
        const middle = Math.ceil((low + high) / 2)
        if (floatAt(middle, 0) <= tS) low = middle
        else high = middle - 1
      }
      return low
    },
    dispose() {
      disposed = true
      floats = null
      view = null
    },
  }
}

/** Parse the header JSON text and open its frames in one step. */
export function createReplayReader(metaJson: string, buffer: ArrayBuffer): ReplayReader {
  let payload: unknown
  try {
    payload = JSON.parse(metaJson)
  } catch (error) {
    if (error instanceof SyntaxError) fail('invalid_json', 'meta', error.message)
    throw error
  }
  return openReplay(payload, buffer)
}

const frozen = new WeakSet<object>()

function deepFreeze<T>(value: T): T {
  if (typeof value !== 'object' || value === null || frozen.has(value)) return value
  frozen.add(value)
  Object.freeze(value)
  for (const entry of Object.values(value as Record<string, unknown>)) deepFreeze(entry)
  return value
}
