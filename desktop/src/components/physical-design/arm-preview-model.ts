import type { Links } from './arm-preview-geometry'

// A byte-level signature for model_xml.py's passive model. Only lengths and
// masses from the request reach the viewer. Never give result text to an XML
// parser, rendering engine, resource loader or simulation runtime.
export function matchesPassiveModel(xml: unknown, arm: Links): boolean {
  if (typeof xml !== 'string') return false
  const a = arm.upperMm / 1000
  const b = arm.forearmMm / 1000
  if (a <= 0 || b <= 0) return false
  const rows = xml.trim().split(/\r?\n/).map(row => row.trim())
  if (rows.length !== 17 || rows[0] !== '<mujoco model="planar_arm">' ||
    rows[1] !== '<compiler angle="degree" inertiafromgeom="false" />' ||
    rows[2] !== '<option gravity="0 0 -9.81" />' || rows[3] !== '<worldbody>' ||
    rows[4] !== '<body name="upper" pos="0 0 0">' ||
    rows[5] !== '<joint type="hinge" name="shoulder" axis="0 -1 0" limited="true" range="-100 100" />' ||
    rows[9] !== '<joint type="hinge" name="elbow" axis="0 -1 0" limited="true" range="0 150" />' ||
    rows.slice(13).join('') !== '</body></body></worldbody></mujoco>') return false

  const startsAt = /^<body name="forearm" pos="([\d.e+-]+) 0 0">$/
  const tip = /^<site name="tip" pos="([\d.e+-]+) 0 0" size="0\.008" \/>$/
  const rod = /^<geom type="cylinder" size="0\.006" fromto="0 0 0 ([\d.e+-]+) 0 0" contype="0" conaffinity="0" \/>$/
  const inertia = /^<inertial mass="([\d.e+-]+)" pos="([\d.e+-]+) 0 0" diaginertia="([\d.e+-]+) ([\d.e+-]+) ([\d.e+-]+)" \/>$/
  function validMass(index: number, length: number, load: number) {
    const values = inertia.exec(rows[index] ?? '')?.slice(1).map(Number)
    return values?.every(n => Number.isFinite(n) && n > 0) &&
      values[0] === length * 0.4 + load && values[1]! <= length
  }
  return Number(startsAt.exec(rows[8]!)?.[1]) === a && Number(tip.exec(rows[12]!)?.[1]) === b &&
    Number(rod.exec(rows[7]!)?.[1]) === a && Number(rod.exec(rows[11]!)?.[1]) === b &&
    !!validMass(6, a, 0.05) && !!validMass(10, b, arm.payloadG / 1000)
}
