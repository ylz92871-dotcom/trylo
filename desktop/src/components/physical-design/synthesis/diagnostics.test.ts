import { describe, expect, it } from 'vitest'
import { chainDiagnosis } from './diagnostics'
import { makeChainRun } from './fixtures.test-support'
import type { ChainAssembly, ChainAttempt, ChainResult } from './types'
import { DEFAULT_CHAIN } from './types'

function assembly(links: number[], grip: number): ChainAssembly {
  return { base_mm: [0, -150], links_mm: links, stroke_mm: 0, opening_mm: 42,
    pad_friction: 1.1, grip_force_n: grip }
}

function attempt(
  id: string,
  choice: ChainAttempt['choice'],
  links: number[],
  grip: number,
  verdict: ChainAttempt['verdict'],
  reason: string,
  metrics: ChainAttempt['metrics'],
  final: [number, number, number],
): ChainAttempt {
  return { id, choice, assembly: assembly(links, grip), metrics, final_mm: final, verdict, reason }
}

function probes(offset: [number, number, number]): NonNullable<ChainResult['probes']> {
  return [140, 128, 140].map((z) => ({
    command_mm: [0, -150, z] as [number, number, number],
    observed_mm: [offset[0], -150 + offset[1], z + offset[2]] as [number, number, number],
  }))
}

function resultOf(verdict: ChainResult['verdict'], reason: string): ChainResult {
  return {
    scope: 'simulation',
    task: DEFAULT_CHAIN.task,
    attempts: [],
    selected_id: null,
    calibration: { offset_mm: [0, 0, 0], uncertainty_mm: 0.15 },
    probes: probes([0, 0, 0]),
    verdict,
    reason,
  }
}

function polar(): ChainResult {
  const first = attempt('79fa2ccedd61c71874f6', 'minimum_actuators', [74.5422584934663], 1,
    'fail', 'no_grasp', {
      sample_ms: 10, samples: 731, contact_samples: 27, loaded_samples: 0,
      first_touch_ms: 3910, last_touch_ms: 4170, peak_bottom_mm: 0, final_margin_mm: -130,
    }, [-80, 0.1, 15])
  const second = attempt('878290ee1b49477f848e', 'increase_grip', [74.5422584934663], 6,
    'pass', 'verified', {
      sample_ms: 10, samples: 731, contact_samples: 214, loaded_samples: 180,
      min_carry_finger_n: 5.708, first_touch_ms: 3860, last_touch_ms: 5990,
      pickup_ms: 4030, lifted_ms: 4130, release_ms: 6000, release_error_mm: 0,
      min_rim_clearance_mm: 33.1, withdrawn_at_ms: 6520, withdrawn_ms: 780,
      hold_ms: 400, min_margin_mm: 29.5,
    }, [80, 0.5, 15])
  return {
    scope: 'simulation',
    task: DEFAULT_CHAIN.task,
    attempts: [first, second],
    selected_id: second.id,
    calibration: { offset_mm: [4, -3, 2], uncertainty_mm: 0.15000000000000013 },
    probes: probes([4, -3, 2]),
    verdict: 'pass',
    reason: 'verified',
  }
}

function evidenceText(result: ChainResult, item?: ChainAttempt) {
  return chainDiagnosis(result, item).evidence.join('\n')
}

describe('chain diagnosis', () => {
  it('keeps a search interruption separate from a previous failure', () => {
    const result = polar()
    result.attempts.pop()
    result.selected_id = null
    result.verdict = 'unknown'
    result.reason = 'invalid_physics_feedback'
    const diagnosis = chainDiagnosis(result)
    expect(diagnosis.title).toBe('仿真反馈无效')
    expect(diagnosis.evidence.join(' ')).toContain('invalid_physics_feedback')
    expect(diagnosis.evidence.join(' ')).toContain('no_grasp')
    expect(chainDiagnosis(result, result.attempts[0]).title).toContain('未能抓起')
  })

  it('explains load loss without asserting that contact was lost or the block dropped', () => {
    const result = makeChainRun('retry').result
    const diagnosis = chainDiagnosis(result, result.attempts[0])
    expect(diagnosis.title).toContain('失载')
    expect(diagnosis.detail).not.toMatch(/掉回|滑落|失去接触/)
    expect(diagnosis.evidence.join(' ')).toContain('60 ms')
  })

  it('uses only the current result for a selected id and never mixes foreign probe data', () => {
    const result = polar()
    const attempt = structuredClone(result.attempts[0]!)
    attempt.reason = 'slip'
    expect(chainDiagnosis(result, attempt).title).toContain('未能抓起')
    attempt.id = '00000000000000000000'
    expect(evidenceText(result, attempt)).not.toContain('标定实测偏移')
  })

  it('reports a blind run as missing observation without inventing a zero offset', () => {
    const run = makeChainRun('blind').result
    const diagnosis = chainDiagnosis(run)
    const text = diagnosis.evidence.join('\n')

    expect(diagnosis.title).toBe('观测缺失')
    expect(diagnosis.detail).toContain('没有返回可用的观测帧')
    expect(text).toContain('原因码：missing_observation')
    expect(text).not.toContain('标定实测偏移')
    expect(text).not.toContain('[0,0,0]')
    expect(diagnosis.hint).toContain('盲测')
    expect(diagnosis.hint).toContain('零偏置')
  })

  it('names unreachable stock and shows the measured calibration', () => {
    const run = makeChainRun('blocked').result
    const diagnosis = chainDiagnosis(run)
    const text = diagnosis.evidence.join('\n')

    expect(diagnosis.title).toBe('资源不可达')
    expect(diagnosis.detail).toContain('无法同时覆盖起点与目标')
    expect(text).toContain('原因码：unreachable')
    expect(text).toContain('标定实测偏移 [0,0,0] mm；不确定度 0.15 mm')
    expect(text).toContain('探针 1：指令 [0,-150,140] → 观测 [0,-150,140] mm，差 [0,0,0] mm')
    expect(text).toContain('尝试：0 次')
    expect(diagnosis.hint).toContain('杆长')
    expect(diagnosis.hint).not.toContain('夹力')
  })

  it('traces an exhausted search to the last measured failure', () => {
    const last = attempt('dffb87bc325ea3fc2445', 'minimum_actuators', [170], 1,
      'fail', 'no_grasp', {
        sample_ms: 10, samples: 658, contact_samples: 28, loaded_samples: 0,
        first_touch_ms: 3210, last_touch_ms: 3480, peak_bottom_mm: 0, final_margin_mm: -130,
        min_bottom_mm: 0, min_finger_bottom_mm: 5,
      }, [-80, 0, 15])
    const result: ChainResult = {
      scope: 'simulation',
      task: DEFAULT_CHAIN.task,
      attempts: [last],
      selected_id: null,
      calibration: { offset_mm: [0, 0, 0], uncertainty_mm: 0.15 },
      probes: probes([0, 0, 0]),
      verdict: 'fail',
      reason: 'exhausted',
    }
    const diagnosis = chainDiagnosis(result)
    const text = diagnosis.evidence.join('\n')

    expect(diagnosis.title).toBe('库存已耗尽')
    expect(diagnosis.detail).toContain('未能抓起')
    expect(diagnosis.detail).toContain('no_grasp')
    expect(diagnosis.detail).toContain('实测失败')
    expect(text).toContain('第 1 次尝试 dffb87bc325ea3fc2445：未能抓起（no_grasp）')
    expect(text).toContain('接触 28 帧；承载 0 帧')
    expect(text).toContain('终点最小边距 -130 mm')
    expect(text).toContain('终点 [-80,0,15] mm')
  })

  it('shows polar calibration [4,-3,2] and keeps the failed first attempt separate', () => {
    const result = polar()
    const diagnosis = chainDiagnosis(result)
    const text = diagnosis.evidence.join('\n')
    const failed = chainDiagnosis(result, result.attempts[0])

    expect(diagnosis.title).toBe('搬运通过')
    expect(diagnosis.detail).toContain('第 2 次尝试通过并入选')
    expect(text).toContain('标定实测偏移 [4,-3,2] mm；不确定度 0.15 mm')
    expect(text).toContain('探针 1：指令 [0,-150,140] → 观测 [4,-153,142] mm，差 [4,-3,2] mm')
    expect(text).toContain('单指最小承载 5.708 N')
    expect(text).toContain('稳定停留 400 ms（任务要求 ≥ 400 ms）')

    expect(failed.title).toBe('第 1 次尝试：未能抓起')
    expect(failed.detail).toContain('后续尝试已通过')
    expect(failed.evidence.join('\n')).toContain('接触 27 帧；承载 0 帧')
  })

  it('does not mutate the result it explains', () => {
    const result = polar()
    const before = JSON.stringify(result)
    chainDiagnosis(result)
    chainDiagnosis(result, result.attempts[0])
    expect(JSON.stringify(result)).toBe(before)
  })

  it('does not call an attempt outside the result attempt zero', () => {
    const outside = attempt('aaaaaaaaaaaaaaaaaaaa', 'minimum_actuators', [170], 1, 'fail',
      'slip', { sample_ms: 10, samples: 81, unloaded_at_ms: 50 }, [0, 0, 0])
    const diagnosis = chainDiagnosis(resultOf('unknown', 'missing_probes'), outside)

    expect(diagnosis.title).toBe('本次尝试：夹指失载')
    expect(diagnosis.evidence.join('\n')).toContain('本次尝试 aaaaaaaaaaaaaaaaaaaa：夹指失载（slip）')
    expect(diagnosis.evidence.join('\n')).not.toContain('第 0 次尝试')
  })

  it('keeps an unknown reason code instead of guessing a translation', () => {
    const result: ChainResult = { ...resultOf('unknown', 'new_backend_code'), calibration: undefined, probes: undefined }
    const diagnosis = chainDiagnosis(result)
    const text = diagnosis.evidence.join('\n')

    expect(diagnosis.title).toContain('new_backend_code')
    expect(diagnosis.detail).toContain('保留原码')
    expect(text).toContain('原因码：new_backend_code')
    expect(text).not.toContain('标定实测偏移')
  })

  it('does not default missing probes to zero and keeps the original code', () => {
    const result: ChainResult = {
      scope: 'simulation',
      task: DEFAULT_CHAIN.task,
      attempts: [],
      selected_id: null,
      verdict: 'unknown',
      reason: 'missing_probes',
    }
    const diagnosis = chainDiagnosis(result)
    const text = diagnosis.evidence.join('\n')

    expect(text).toContain('原因码：missing_probes')
    expect(text).not.toContain('[0,0,0]')
    expect(diagnosis.hint).toContain('不要用默认零偏置')
  })

  it.each([
    ['slip', { unloaded_at_ms: 5080, min_carry_finger_n: 0.9, last_touch_ms: 5070 },
      '承载在 5080 ms 丢失'],
    ['unstable', { drift_mm: 1.2, extent_drift_mm: 0.8, hold_ms: 400 },
      '方块漂移 1.2 mm；外形漂移 0.8 mm'],
    ['insufficient_dwell', { withdrawn_ms: 200, hold_ms: 400 },
      '撤离后持续 200 ms'],
    ['missing_observation', { missing_index: 3 }, '缺失采样索引 3'],
    ['ambiguous', { evidence_issue: 'floor_conflict' }, '证据问题：方块或夹指低于桌面允许误差'],
  ])('lists measured evidence for %s', (reason, metrics, expected) => {
    const last = attempt('0123456789abcdef0123', 'minimum_actuators', [170], 1, 'fail', reason,
      { sample_ms: 10, samples: 658, ...metrics }, [80, 0, 15])
    const result: ChainResult = {
      scope: 'simulation',
      task: DEFAULT_CHAIN.task,
      attempts: [last],
      selected_id: null,
      calibration: { offset_mm: [0, 0, 0], uncertainty_mm: 0.15 },
      probes: probes([0, 0, 0]),
      verdict: 'fail',
      reason: 'exhausted',
    }
    expect(evidenceText(result)).toContain(expected)
  })

  it('does not promise that more grip force will solve an unverified failure', () => {
    const failed = attempt('0123456789abcdef0123', 'minimum_actuators', [170], 1, 'fail',
      'no_grasp', { sample_ms: 10, samples: 81 }, [-80, 0, 15])
    const result: ChainResult = {
      ...resultOf('fail', 'exhausted'),
      attempts: [failed],
    }
    const diagnosis = chainDiagnosis(result)
    expect(diagnosis.hint).not.toContain('夹力')
    expect(chainDiagnosis(result, failed).hint).toContain('必须实跑验证')

    const blocked = chainDiagnosis(resultOf('fail', 'insufficient_grip'))
    expect(blocked.hint).toContain('不等于夹力一定能解决')
  })
})
