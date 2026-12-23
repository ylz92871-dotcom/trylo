import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ToolMessage } from '../chat/types'
import { ArmPreview } from './ArmPreview'
import { isArmPreviewCall, parseArmPreview } from './arm-preview-data'
import { forward, interpolatedPose } from './arm-preview-geometry'

afterEach(cleanup)

// Captured from the isolated physical-design worker for the inputs below.
const arm = { upper_mm: 160, forearm_mm: 120, payload_g: 100 }
const poses = [[0, 90], [0, 0], [16.260204708311957, 90]]
const targets = [[160, 120], [280, 0], [120, 160]]
const reach = {
  reached: 3, targets: 3, rejected: [], poses_deg: poses, moving_mass_g: 262,
  static_peak_nm: [0.5069808, 0.1459728],
  scope: 'Planar point reach and static gravity only, no path or collision test.',
}
const motion = {
  peak_nm: [0.5619286176641151, 0.16693182309320745], peak_time_s: [1.195, 1.19],
  order: ['shoulder', 'elbow'], segment_s: 1, sample_step_s: 0.005, sample_count: 401,
  assumptions: {
    plane: 'XZ, zero along +X, rotation about -Y, relative elbow',
    link_lengths_m: [0.16, 0.12], link_density_kg_m: 0.4, elbow_kg: 0.05,
    tip_payload_kg: 0.1, gravity_m_s2: 9.81,
    trajectory: 'Rest-to-rest quintic per joint and segment, sampled absolute peaks',
  },
  limitations: 'Ideal rigid links. No friction, collision, motor selection or safety assessment.',
}
const evaluation = {
  status: 'pass', reach, motion, over_limit: [], margin_nm: [0.43807138233588494, 0.03306817690679256],
  scope: 'Sampled ideal rigid-body screen only. No collision or hardware validation.',
}
const input = { ...arm, targets_mm: targets, segment_s: 1, limits_nm: [1, 0.2] }
const xml = `<mujoco model="planar_arm">
  <compiler angle="degree" inertiafromgeom="false" />
  <option gravity="0 0 -9.81" />
  <worldbody>
    <body name="upper" pos="0 0 0">
      <joint type="hinge" name="shoulder" axis="0 -1 0" limited="true" range="-100 100" />
      <inertial mass="0.114" pos="0.11508771929824561 0 0" diaginertia="3.161824561403509e-10 0.0003161824561403509 0.0003161824561403509" />
      <geom type="cylinder" size="0.006" fromto="0 0 0 0.16 0 0" contype="0" conaffinity="0" />
      <body name="forearm" pos="0.16 0 0">
        <joint type="hinge" name="elbow" axis="0 -1 0" limited="true" range="0 150" />
        <inertial mass="0.14800000000000002" pos="0.10054054054054054 0 0" diaginertia="1.743567567567567e-10 0.0001743567567567567 0.0001743567567567567" />
        <geom type="cylinder" size="0.006" fromto="0 0 0 0.12 0 0" contype="0" conaffinity="0" />
        <site name="tip" pos="0.12 0 0" size="0.008" />
      </body>
    </body>
  </worldbody>
</mujoco>`

function call(kind: string, args: Record<string, unknown>, result: unknown): ToolMessage {
  return { kind: 'tool', id: 'a', role: 'assistant', status: 'done', summary: '', createdAt: 1,
    tool: 'mcp__trylo-body__' + kind, input: args, outputText: JSON.stringify(result) }
}
const direct = call('evaluate_design', input, evaluation)
const wrapped = { ...direct, tool: 'mcp_call_tool', input: { name: direct.tool, arguments: input } }

describe('mechanical arm preview', () => {
  it('recognises exact direct and discovered calls and preserves physical units', () => {
    for (const message of [direct, wrapped]) {
      expect(isArmPreviewCall(message)).toBe(true)
      const data = parseArmPreview(message)!
      expect(data.frames.map(f => f.target)).toEqual(targets)
      expect(data.frames.map(f => f.pose)).toEqual(poses)
      expect(forward(data, [0, 90]).tip).toEqual([160, 120])
      expect(interpolatedPose(data.frames, 0.25)).toEqual([0, 80.68359375])
      expect(interpolatedPose(data.frames, 2)).toEqual(poses[2])
    }
  })

  it('rejects mismatched, ambiguous, failed and partial reports', () => {
    for (const invalid of [
      { tool: 'mcp__other__evaluate_design' }, { status: 'error' as const },
      { truncated: true }, { outputError: 'failed' }, { input: { ...input, payload_g: NaN } },
      { input: { ...input, targets_mm: targets.slice().reverse() } },
      { input: { ...input, limits_nm: [0.1, 0.2] } },
      { input: { ...input, exec: 'not a parameter' } },
      { outputText: JSON.stringify({ ...evaluation, status: 'fail' }) },
      { outputText: JSON.stringify({ ...evaluation, motion: { ...motion, peak_time_s: [-1, 0] } }) },
      { outputContent: [{ type: 'text' as const, text: '{"wrong":true}' }] },
    ]) expect(parseArmPreview({ ...direct, ...invalid })).toBeNull()
    expect(isArmPreviewCall({ ...wrapped, input: { ...wrapped.input, extra: 3 } })).toBe(false)
  })

  it('selects keyframes and sampled peak times without claiming a simulation', () => {
    render(<ArmPreview data={parseArmPreview(wrapped)!} />)
    fireEvent.click(screen.getByRole('button', { name: '查看第 2 帧' }))
    expect(screen.getByLabelText('末端坐标').textContent).toContain('280')
    fireEvent.click(screen.getByRole('button', { name: '查看肩关节峰值时刻' }))
    expect(screen.getByLabelText('轨迹时间').getAttribute('aria-valuetext')).toBe('1.195 s')
    expect(screen.queryByText(/仿真通过/)).toBeNull()
  })

  it('preserves a sampled over-limit result, including structured-only messages', () => {
    const exceeded = {
      ...evaluation, status: 'fail', over_limit: ['shoulder'],
      margin_nm: [0.5 - motion.peak_nm[0]!, evaluation.margin_nm[1]],
    }
    const data = parseArmPreview({
      ...direct, input: { ...input, limits_nm: [0.5, 0.2] }, outputText: undefined,
      outputContent: [{ type: 'structured', value: exceeded }],
    })!
    render(<ArmPreview data={data} />)
    expect(screen.getByText(/超限/).textContent).toContain('0.062')
    expect(screen.getByRole('button', { name: '播放轨迹' })).toBeTruthy()
  })

  it('distinguishes point screening from continuous loads and validates the model dimensions', () => {
    const staticCall = call('screen_arm', { ...arm, targets_mm: targets }, reach)
    const dynamic = call('trajectory_loads', { ...arm, segment_s: 1, poses_deg: poses }, motion)
    expect(parseArmPreview(dynamic)?.frames[2]?.target[1]).toBeCloseTo(160)
    expect(parseArmPreview({ ...dynamic, input: { ...dynamic.input, upper_mm: 50 } })).toBeNull()
    render(<ArmPreview data={parseArmPreview(staticCall)!} />)
    expect(screen.queryByLabelText('轨迹时间')).toBeNull()
  })

  it('keeps all targets when the worker withheld poses because some targets failed', () => {
    const points = [[160, 120], [330, 0], [10, 0], [0, -140]]
    const partial = { ...reach, reached: 1, targets: 4, static_peak_nm: null, poses_deg: null, rejected: [
      { index: 1, point_mm: points[1], reason: 'beyond_reach', shortfall_mm: 50 },
      { index: 2, point_mm: points[2], reason: 'inside_dead_zone', shortfall_mm: 30 },
      { index: 3, point_mm: points[3], reason: 'joint_limit', required_deg: [-136.56746344221023, 122.08995125628032] },
    ] }
    const failed = call('evaluate_design', { ...input, targets_mm: points },
      { scope: evaluation.scope, status: 'fail', reach: partial, motion: null })
    const data = parseArmPreview(failed)!
    expect(data.frames.map(f => !!f.pose)).toEqual([true, false, false, false])
    render(<ArmPreview data={data} />)
    fireEvent.click(screen.getByRole('button', { name: '查看第 2 帧' }))
    expect(screen.getByText(/超出臂长/).textContent).toContain('50')
    expect(screen.queryByLabelText('轨迹时间')).toBeNull()
  })

  it('previews passive MJCF from the input dimensions only and allows local joint adjustment', () => {
    for (const invalid of [xml.replace('0.12 0 0', '0.16 0 0'), xml.replace('<worldbody>', '<worldbody><include file="other"/>')]) {
      expect(parseArmPreview(call('arm_mjcf', arm, { xml: invalid }))).toBeNull()
    }
    render(<ArmPreview data={parseArmPreview(call('arm_mjcf', arm, { xml }))!} />)
    expect(screen.getByLabelText('末端坐标').textContent).toContain('280')
    fireEvent.change(screen.getByLabelText('肘关节角度'), { target: { value: '90' } })
    expect(screen.getByLabelText('末端坐标').textContent).toContain('120')
    fireEvent.click(screen.getByRole('button', { name: '恢复零位' }))
    expect(screen.getByLabelText('末端坐标').textContent).toContain('280')
  })
})
