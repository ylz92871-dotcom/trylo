// Matches the mechanical worker's +X zero, rotation about -Y, relative elbow.
export type Pair = readonly [number, number]
export type Links = { upperMm: number; forearmMm: number; payloadG: number }
export type ArmFrame = { target: Pair; pose: Pair | null; issue?: string }
export const jointRanges: readonly [Pair, Pair] = [[-100, 100], [0, 150]]
const deg = Math.PI / 180

export function withinRange([q1, q2]: Pair): boolean {
  return q1 >= jointRanges[0][0] && q1 <= jointRanges[0][1] &&
    q2 >= jointRanges[1][0] && q2 <= jointRanges[1][1]
}

export function forward({ upperMm: a, forearmMm: b }: Links, [q1, q2]: Pair) {
  const elbow: Pair = [a * Math.cos(q1 * deg), a * Math.sin(q1 * deg)]
  const angle = (q1 + q2) * deg
  const tip: Pair = [elbow[0] + b * Math.cos(angle), elbow[1] + b * Math.sin(angle)]
  return { elbow, tip }
}

// A single rejected target suppresses the worker's entire pose list. Recover
// only the positive-elbow branch for the other points, and label it locally.
export function solveTarget({ upperMm: a, forearmMm: b }: Links, [x, z]: Pair): Pair | null {
  const r = Math.hypot(x, z)
  if (r > a + b || r < Math.abs(a - b)) return null
  const cosine = (r * r - a * a - b * b) / (2 * a * b)
  const q2 = Math.acos(Math.max(-1, Math.min(1, cosine)))
  const q1 = Math.atan2(z, x) - Math.atan2(b * Math.sin(q2), a + b * Math.cos(q2))
  const angle = q1 / deg
  return [angle - 360 * Math.round(angle / 360), q2 / deg]
}

export function interpolatedPose(frames: readonly ArmFrame[], position: number): Pair | null {
  const index = Math.floor(position)
  const first = frames[index]?.pose
  if (!first || index === position) return first ?? null
  const next = frames[index + 1]?.pose
  if (!next) return null
  const u = position - index
  const f = u ** 3 * (10 + u * (-15 + 6 * u))
  return [first[0] + f * (next[0] - first[0]), first[1] + f * (next[1] - first[1])]
}

export function formatMeasure(value: number, digits = 1) {
  if (value !== 0 && (Math.abs(value) < 10 ** (-digits) || Math.abs(value) >= 1e6)) {
    return value.toExponential(2)
  }
  return String(Number(value.toFixed(digits)))
}
