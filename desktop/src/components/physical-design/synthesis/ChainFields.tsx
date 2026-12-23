// Controlled editor for one synthesis request. Every field keeps its text
// while the user types; submit builds the same JSON shape as the chat call and
// hands it to readChainInput, so the manual panel cannot grow a second
// validator. Editing never starts a run: only the run action does.
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { CHAIN_INPUT_LIMITS, readChainInput } from './input'
import { DEFAULT_CHAIN, type ChainInput } from './types'

type TextKey =
  | 'startX' | 'startY' | 'targetX' | 'targetY'
  | 'mass' | 'baseX' | 'baseY' | 'bar' | 'maxLink' | 'hinges' | 'stroke'
  | 'opening' | 'pad' | 'grip'
  | 'offsetX' | 'offsetY' | 'offsetZ' | 'scale'

type ControlKey = TextKey | 'blind'
type FocusKey = ControlKey | 'run' | 'restore'

type Draft = Record<TextKey, string> & { blind: boolean }

type Editor = {
  seed: string
  base: ChainInput
  draft: Draft
  error: { control: FocusKey, message: string } | null
}

interface ChainFieldsProps {
  initial: ChainInput
  busy: boolean
  unavailable: string | null
  onRun: (input: ChainInput) => void
}

// Groups follow the parser's task -> resources -> world order, so the first
// reported failure is also the first invalid control on screen.
const FIRST_SCREEN = new Set<FocusKey>(['startX', 'startY', 'targetX', 'targetY', 'run'])

const REASON_TEXT: Record<string, string> = {
  null_value: '这里不能为空',
  invalid_type: '需要数字',
  not_finite: '请填写有效数字',
  not_integer: '必须是整数',
  invalid_length: '坐标数量不对',
  missing_field: '缺少必填字段',
  unknown_field: '包含不支持的字段',
  reverse_not_allowed: '不支持反装',
  output_not_allowed: '不能包含输出选项',
  invalid_output: '输出选项无效',
}

const RANGE_REASONS = new Set(['not_finite', 'invalid_type', 'out_of_range'])

const FIELD_CONTROL: Record<string, ControlKey> = {
  'task.start_mm': 'startX',
  'task.target_mm': 'targetX',
  'task.mass_g': 'mass',
  'resources.base_mm': 'baseX',
  'resources.bar_mm': 'bar',
  'resources.max_link_mm': 'maxLink',
  'resources.hinges': 'hinges',
  'resources.stroke_mm': 'stroke',
  'resources.opening_mm': 'opening',
  'resources.pad_friction': 'pad',
  'resources.grip_forces_n': 'grip',
  'world.offset_mm': 'offsetX',
  'world.friction_scale': 'scale',
  'world.blind': 'blind',
}

function text(value: number): string {
  return String(value)
}

function draftOf(input: ChainInput): Draft {
  const { task, resources, world } = input
  return {
    startX: text(task.start_mm[0]), startY: text(task.start_mm[1]),
    targetX: text(task.target_mm[0]), targetY: text(task.target_mm[1]),
    mass: text(task.mass_g),
    baseX: text(resources.base_mm[0]), baseY: text(resources.base_mm[1]),
    bar: text(resources.bar_mm), maxLink: text(resources.max_link_mm),
    hinges: text(resources.hinges), stroke: text(resources.stroke_mm),
    opening: text(resources.opening_mm), pad: text(resources.pad_friction),
    grip: resources.grip_forces_n.join(', '),
    offsetX: text(world.offset_mm[0]), offsetY: text(world.offset_mm[1]),
    offsetZ: text(world.offset_mm[2]), scale: text(world.friction_scale),
    blind: world.blind,
  }
}

function createEditor(input: ChainInput): Editor {
  return { seed: JSON.stringify(input), base: input, draft: draftOf(input), error: null }
}

// An empty field is not zero: it must fail instead of silently becoming a
// legal number. Number('') is 0, so blank text is converted to NaN first.
function numeric(value: string): number {
  const trimmed = value.trim()
  return trimmed === '' ? Number.NaN : Number(trimmed)
}

function forces(value: string): number[] {
  return value.split(/[\s,，、]+/).filter(Boolean).map(Number)
}

function buildInput(base: ChainInput, draft: Draft): unknown {
  return {
    task: {
      ...base.task,
      start_mm: [numeric(draft.startX), numeric(draft.startY)],
      target_mm: [numeric(draft.targetX), numeric(draft.targetY)],
      mass_g: numeric(draft.mass),
    },
    resources: {
      ...base.resources,
      base_mm: [numeric(draft.baseX), numeric(draft.baseY)],
      bar_mm: numeric(draft.bar),
      max_link_mm: numeric(draft.maxLink),
      hinges: numeric(draft.hinges),
      stroke_mm: numeric(draft.stroke),
      opening_mm: numeric(draft.opening),
      pad_friction: numeric(draft.pad),
      grip_forces_n: forces(draft.grip),
    },
    world: {
      ...base.world,
      offset_mm: [numeric(draft.offsetX), numeric(draft.offsetY), numeric(draft.offsetZ)],
      friction_scale: numeric(draft.scale),
      blind: draft.blind,
    },
  }
}

function rangeOf(path: string): readonly [number, number] | undefined {
  const [group, key] = path.split('.')
  if (!key) return undefined
  if (group === 'task' && key in CHAIN_INPUT_LIMITS.task) {
    return CHAIN_INPUT_LIMITS.task[key as keyof typeof CHAIN_INPUT_LIMITS.task]
  }
  if (group === 'resources') {
    if (path === 'resources.grip_forces_n') return CHAIN_INPUT_LIMITS.resources.grip_force_n
    if (key in CHAIN_INPUT_LIMITS.resources) {
      return CHAIN_INPUT_LIMITS.resources[key as keyof typeof CHAIN_INPUT_LIMITS.resources]
    }
  }
  if (group === 'world' && key in CHAIN_INPUT_LIMITS.world) {
    return CHAIN_INPUT_LIMITS.world[key as keyof typeof CHAIN_INPUT_LIMITS.world]
  }
  return undefined
}

function describe(field: string, reason: string): string {
  const path = field.replace(/\[\d+\]$/, '')
  if (path === 'resources.hinges') {
    if (reason === 'not_integer') return '必须是整数'
    if (reason === 'out_of_range') return '请填写不小于 0 的整数'
  }
  const message = REASON_TEXT[reason] ?? '输入不合法'
  const range = rangeOf(path)
  if (!range || !RANGE_REASONS.has(reason)) return message
  return `${message}，允许 ${text(range[0])}–${text(range[1])}`
}

function controlForField(field: string): FocusKey {
  return FIELD_CONTROL[field.replace(/\[\d+\]$/, '')] ?? 'run'
}

function sameNumber(value: string, expected: number): boolean {
  return value.trim() !== '' && Number(value) === expected
}

function sameForces(value: string, expected: number[]): boolean {
  const parsed = forces(value)
  return parsed.length === expected.length && parsed.every((item, index) => item === expected[index])
}

function unchanged(draft: Draft, base: ChainInput): boolean {
  const { task, resources, world } = base
  return sameNumber(draft.startX, task.start_mm[0])
    && sameNumber(draft.startY, task.start_mm[1])
    && sameNumber(draft.targetX, task.target_mm[0])
    && sameNumber(draft.targetY, task.target_mm[1])
    && sameNumber(draft.mass, task.mass_g)
    && sameNumber(draft.baseX, resources.base_mm[0])
    && sameNumber(draft.baseY, resources.base_mm[1])
    && sameNumber(draft.bar, resources.bar_mm)
    && sameNumber(draft.maxLink, resources.max_link_mm)
    && sameNumber(draft.hinges, resources.hinges)
    && sameNumber(draft.stroke, resources.stroke_mm)
    && sameNumber(draft.opening, resources.opening_mm)
    && sameNumber(draft.pad, resources.pad_friction)
    && sameForces(draft.grip, resources.grip_forces_n)
    && sameNumber(draft.offsetX, world.offset_mm[0])
    && sameNumber(draft.offsetY, world.offset_mm[1])
    && sameNumber(draft.offsetZ, world.offset_mm[2])
    && sameNumber(draft.scale, world.friction_scale)
    && draft.blind === world.blind
}

interface FieldProps {
  control: TextKey
  label: string
  value: string
  unit?: string
  kind?: 'number' | 'text'
  step?: string
  min?: number
  range?: readonly [number, number]
  title?: string
  disabled: boolean
  error?: string
  bind: (control: FocusKey) => (element: HTMLElement | null) => void
  onChange: (value: string) => void
}

function Field({ control, label, value, unit, kind = 'number', step = 'any', min, range,
  title, disabled, error, bind, onChange }: FieldProps) {
  const id = useId()
  const name = unit ? `${label} (${unit})` : label
  const errorId = `${id}-error`
  return (
    <label title={title}>
      <span>{name}</span>
      <input
        ref={bind(control)}
        data-control={control}
        type={kind}
        step={kind === 'number' ? step : undefined}
        min={range?.[0] ?? min}
        max={range?.[1]}
        value={value}
        disabled={disabled}
        aria-label={name}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? errorId : undefined}
        onChange={event => onChange(event.currentTarget.value)}
      />
      {error && <span className="physical-chain__hint" id={errorId} role="alert">{error}</span>}
    </label>
  )
}

interface ToggleProps {
  control: ControlKey
  label: string
  title: string
  checked: boolean
  disabled: boolean
  error?: string
  bind: (control: FocusKey) => (element: HTMLElement | null) => void
  onChange: (checked: boolean) => void
}

function Toggle({ control, label, title, checked, disabled, error, bind, onChange }: ToggleProps) {
  const id = useId()
  return (
    <label title={title}>
      <input
        ref={bind(control)}
        data-control={control}
        type="checkbox"
        checked={checked}
        disabled={disabled}
        aria-label={label}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? `${id}-error` : undefined}
        onChange={event => onChange(event.currentTarget.checked)}
      />
      <span>{label}</span>
      {error && <span className="physical-chain__hint" id={`${id}-error`} role="alert">{error}</span>}
    </label>
  )
}

function Group({ title, children }: { title: string, children: ReactNode }) {
  return (
    <section className="physical-chain__section">
      <h3>{title}</h3>
      <div className="physical-chain__fields">{children}</div>
    </section>
  )
}

export function ChainFields({ initial, busy, unavailable, onRun }: ChainFieldsProps) {
  const [editor, setEditor] = useState(() => createEditor(initial))
  const controls = useRef(new Map<FocusKey, HTMLElement>())
  const conditions = useRef<HTMLDetailsElement>(null)

  // A different seed (another history record) replaces the draft. An equal
  // object rebuilt by the parent keeps whatever the user is typing.
  const seed = JSON.stringify(initial)
  if (editor.seed !== seed) setEditor(createEditor(initial))

  const failure = editor.error
  useEffect(() => {
    if (!failure) return
    controls.current.get(failure.control)?.focus()
  }, [failure])

  const bind = (control: FocusKey) => (element: HTMLElement | null) => {
    if (element) controls.current.set(control, element)
    else controls.current.delete(control)
  }

  const { draft } = editor
  const limits = CHAIN_INPUT_LIMITS

  function change(key: TextKey, value: string) {
    setEditor(current => ({
      ...current,
      draft: { ...current.draft, [key]: value },
      error: current.error?.control === key ? null : current.error,
    }))
  }

  function toggle(checked: boolean) {
    setEditor(current => ({
      ...current,
      draft: { ...current.draft, blind: checked },
      error: current.error?.control === 'blind' ? null : current.error,
    }))
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || unavailable !== null) return
    const read = readChainInput(buildInput(editor.base, draft), 'manual')
    if (!read.ok) {
      const control = controlForField(read.field)
      // A browser cannot focus a control inside a closed <details>.
      if (!FIRST_SCREEN.has(control) && conditions.current) conditions.current.open = true
      setEditor(current => ({
        ...current,
        error: { control, message: describe(read.field, read.reason) },
      }))
      return
    }
    setEditor(current => ({ ...current, base: read.value, error: null }))
    onRun(read.value)
  }

  function restore() {
    setEditor(current => ({ ...current, base: DEFAULT_CHAIN, draft: draftOf(DEFAULT_CHAIN), error: null }))
  }

  const errorFor = (control: ControlKey) => failure?.control === control ? failure.message : undefined
  const dirty = !unchanged(draft, editor.base)

  return (
    <form className="physical-chain__section" aria-label="合成任务" aria-busy={busy || undefined}
      noValidate onSubmit={submit}>
      <div className="physical-chain__fields">
        <Field control="startX" label="起点 X" unit="mm" value={draft.startX}
          range={limits.task.start_mm} disabled={busy} error={errorFor('startX')}
          bind={bind} onChange={value => change('startX', value)} />
        <Field control="startY" label="起点 Y" unit="mm" value={draft.startY}
          range={limits.task.start_mm} disabled={busy} error={errorFor('startY')}
          bind={bind} onChange={value => change('startY', value)} />
        <Field control="targetX" label="目标 X" unit="mm" value={draft.targetX}
          range={limits.task.target_mm} disabled={busy} error={errorFor('targetX')}
          bind={bind} onChange={value => change('targetX', value)} />
        <Field control="targetY" label="目标 Y" unit="mm" value={draft.targetY}
          range={limits.task.target_mm} disabled={busy} error={errorFor('targetY')}
          bind={bind} onChange={value => change('targetY', value)} />
      </div>

      {unavailable !== null && <p className="physical-chain__hint" role="status">{unavailable}</p>}

      <div className="physical-chain__actions">
        <button ref={bind('run')} data-control="run" type="submit"
          disabled={busy || unavailable !== null} aria-busy={busy || undefined}>运行仿真</button>
      </div>

      <details className="physical-chain__section" ref={conditions}>
        <summary data-control="conditions">
          <span>安装、杆料与条件</span>
          {' · '}
          <span className="physical-chain__metric">{dirty ? '已修改' : '未改动'}</span>
        </summary>

        <Group title="质量">
          <Field control="mass" label="方块质量" unit="g" value={draft.mass}
            range={limits.task.mass_g} disabled={busy} error={errorFor('mass')}
            bind={bind} onChange={value => change('mass', value)} />
        </Group>

        <Group title="安装点">
          <Field control="baseX" label="安装点 X" unit="mm" value={draft.baseX}
            range={limits.resources.base_mm} title="底座在世界坐标中的安装位置"
            disabled={busy} error={errorFor('baseX')}
            bind={bind} onChange={value => change('baseX', value)} />
          <Field control="baseY" label="安装点 Y" unit="mm" value={draft.baseY}
            range={limits.resources.base_mm} title="底座在世界坐标中的安装位置"
            disabled={busy} error={errorFor('baseY')}
            bind={bind} onChange={value => change('baseY', value)} />
        </Group>

        <Group title="可用杆料">
          <Field control="bar" label="杆料总长" unit="mm" value={draft.bar}
            range={limits.resources.bar_mm} title="可用杆料总长，0 表示没有可用杆料"
            disabled={busy} error={errorFor('bar')}
            bind={bind} onChange={value => change('bar', value)} />
          <Field control="maxLink" label="单杆长度上限" unit="mm" value={draft.maxLink}
            range={limits.resources.max_link_mm} title="单根转臂允许的最大长度"
            disabled={busy} error={errorFor('maxLink')}
            bind={bind} onChange={value => change('maxLink', value)} />
        </Group>

        <Group title="转轴与行程">
          <Field control="hinges" label="转轴数量" unit="个" value={draft.hinges}
            step="1" min={0} title="转轴数量，0 表示不使用转臂" disabled={busy}
            error={errorFor('hinges')} bind={bind} onChange={value => change('hinges', value)} />
          <Field control="stroke" label="伸缩行程" unit="mm" value={draft.stroke}
            range={limits.resources.stroke_mm} title="直轨伸缩行程，0 表示不使用直轨"
            disabled={busy} error={errorFor('stroke')}
            bind={bind} onChange={value => change('stroke', value)} />
        </Group>

        <Group title="夹具">
          <Field control="opening" label="夹爪开口" unit="mm" value={draft.opening}
            range={limits.resources.opening_mm} title="夹爪最大开口"
            disabled={busy} error={errorFor('opening')}
            bind={bind} onChange={value => change('opening', value)} />
          <Field control="pad" label="垫片摩擦系数" value={draft.pad}
            range={limits.resources.pad_friction} title="1 为标准摩擦，低于 1 更滑"
            disabled={busy} error={errorFor('pad')}
            bind={bind} onChange={value => change('pad', value)} />
          <Field control="grip" label="每指限力" unit="N" kind="text" value={draft.grip}
            title="每指限力候选，逗号分隔；留空表示没有可用夹力" disabled={busy}
            error={errorFor('grip')} bind={bind} onChange={value => change('grip', value)} />
        </Group>

        <Group title="世界扰动">
          <Field control="offsetX" label="夹具偏移 X" unit="mm" value={draft.offsetX}
            range={limits.world.offset_mm} title="夹具相对名义安装点的偏移"
            disabled={busy} error={errorFor('offsetX')}
            bind={bind} onChange={value => change('offsetX', value)} />
          <Field control="offsetY" label="夹具偏移 Y" unit="mm" value={draft.offsetY}
            range={limits.world.offset_mm} title="夹具相对名义安装点的偏移"
            disabled={busy} error={errorFor('offsetY')}
            bind={bind} onChange={value => change('offsetY', value)} />
          <Field control="offsetZ" label="夹具偏移 Z" unit="mm" value={draft.offsetZ}
            range={limits.world.offset_mm} title="夹具相对名义安装点的偏移"
            disabled={busy} error={errorFor('offsetZ')}
            bind={bind} onChange={value => change('offsetZ', value)} />
          <Field control="scale" label="摩擦倍率" value={draft.scale}
            range={limits.world.friction_scale} title="1 为标准摩擦"
            disabled={busy} error={errorFor('scale')}
            bind={bind} onChange={value => change('scale', value)} />
          <Toggle control="blind" label="遮挡观测" title="观测被遮挡时结果保持未知"
            checked={draft.blind} disabled={busy} error={errorFor('blind')}
            bind={bind} onChange={toggle} />
        </Group>

        <div className="physical-chain__actions">
          <button ref={bind('restore')} data-control="restore" type="button"
            disabled={busy} onClick={restore}>恢复默认</button>
        </div>
      </details>
    </form>
  )
}
