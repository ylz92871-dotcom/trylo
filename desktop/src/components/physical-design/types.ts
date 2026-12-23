// Shared view of the offline worker's JSON contract. All positions are in millimetres.
export type Vec2 = [number, number]
export type Vec3 = [number, number, number]
export type Verdict = 'pass' | 'fail' | 'unknown'
export type Axes = 'xz' | 'xyz'

export interface Task {
  start_mm: Vec2
  target_mm: Vec2
  size_mm: number
  mass_g: number
  tray_inner_mm: number
  rim_mm: number
  hold_ms: number
}

export interface Stock {
  axes: Axes[]
  spans_mm: number[]
  openings_mm: number[]
  grip_forces_n: number[]
  pad_frictions: number[]
}

export interface World {
  offset_mm: Vec3
  friction_scale: number
  blind: boolean
  reverse_x: boolean
  reverse_y: boolean
}

export interface Experiment {
  task: Task
  stock: Stock
  world: World
}

export const DEFAULT_EXPERIMENT: Experiment = {
  task: { start_mm: [-80, 0], target_mm: [80, 0], size_mm: 30, mass_g: 65,
    tray_inner_mm: 90, rim_mm: 12, hold_ms: 400 },
  stock: { axes: ['xz', 'xyz'], spans_mm: [220, 320], openings_mm: [42, 60],
    grip_forces_n: [1, 6, 14], pad_frictions: [0.35, 1.1] },
  world: { offset_mm: [0, 0, 0], friction_scale: 1, blind: false, reverse_x: false, reverse_y: false },
}

export interface Body {
  axes: Axes
  span_mm: number
  opening_mm: number
  grip_force_n: number
  pad_friction: number
  rail_y_mm: number
}

export interface Frame {
  t_ms: number
  phase: string
  tcp_mm: Vec3
  encoder_mm?: Vec3
  gap_mm: number
  block_mm: Vec3
  quat_wxyz: [number, number, number, number]
  finger_n: Vec2
  finger_offsets_mm?: Vec2
  touch: boolean
}

export interface AttemptSummary {
  id: string
  body: Body
  choice: string
  verdict: Verdict
  reason: string
  final_mm: Vec3 | null
}

interface Probe {
  command_mm: Vec3
  observed_mm: Vec3
  setpoint_mm?: Vec3
}

export interface Attempt extends AttemptSummary {
  metrics: Record<string, number | string | null>
  calibration?: { offset_mm: Vec3; uncertainty_mm: number; axis_sign?: Record<string, number> }
  probes?: Probe[]
  motion?: {
    peak_force_n: Record<string, number>
    at_limit_ms: Record<string, number>
    force_limit_n: Record<string, number>
  }
  electrical?: {
    duration_ms: number
    step_ms: number
    copper_loss_j: number
    positive_work_j: number
    assumptions: string[]
    axes: Record<string, Record<string, number | null>>
  }
}

export interface EpisodeResult {
  solid?: SolidAudit
  robustness?: Robustness
  resilience?: Resilience
  scope: string
  task: Task
  probes?: Probe[]
  probe_body?: Body
  search?: {
    feasible_count: number
    rejected: Record<string, number>
    suggestions: string[]
    release_evidence?: Record<string, number>
    min_span_mm?: Record<string, number>
    required_grip_n?: number
  }
  verdict: Verdict
  reason: string
  attempts: Attempt[]
  last_model?: { xml: string; plan: unknown[]; attempt_id: string; replay?: unknown; assembly?: unknown }
}

export interface BodyRule {
  size_mm: number
  failed_ratio: number
  recovered_ratio: number
  failure: string
  source_ids: string[]
}

export interface SeriesResult {
  scope: string
  episodes: {
    episode: number
    withdraw: number[]
    verdict: Verdict
    reason: string
    attempts: AttemptSummary[]
  }[]
  learning: {
    advisory_only: boolean
    rules: BodyRule[]
    conflicts: (BodyRule & { counterexample_ids: string[] })[]
    revoked_ids: string[]
    revoked_pairs: string[][]
    disputed_ids: string[]
    evidence_ids: string[]
    unknown_ids: string[]
    scope: string
  }
}

export interface SimulationRun {
  result: EpisodeResult
  traces: { id: string; frames: Frame[]; solid?: SolidAudit }[]
  robustness?: Robustness
  resilience?: Resilience
}

export interface Resilience {
  status: 'already_robust' | 'recovered' | 'unresolved' | 'unknown'
  reason: string
  baseline_id: string
  baseline: Robustness
  selected: Body | null
  candidates: {
    body: Body
    nominal: { verdict: Verdict; reason: string }
    robustness: Robustness | null
  }[]
}

export interface SolidAudit {
  engine: string
  status: 'clear' | 'interference' | 'unavailable'
  samples: number
  peak_mm3: number
  at_ms: number | null
  pair: string | null
}

export interface Robustness {
  body: Body
  verdict: Verdict
  passed: number
  trials: {
    kind: 'mass_g' | 'friction_scale' | 'reverse_x'
    before: boolean | number
    after: boolean | number | null
    verdict: Verdict
    reason: string
  }[]
}
