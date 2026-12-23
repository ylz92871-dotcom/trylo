import { useEffect, useId, useState, type ReactNode } from 'react'
import { ChevronRight, Info } from 'lucide-react'
import { planarSpacing } from './report-format'
import { DEFAULT_EXPERIMENT, type Experiment, type Stock, type Task, type Vec2, type Vec3, type World } from './types'

interface ExperimentFieldsProps {
  value: Experiment
  disabled: boolean
  onChange: (next: Experiment) => void
}

interface NumberFieldProps {
  label: string
  unit?: string
  axis?: string
  value: number
  min: number
  max?: number
  step?: number
  hint?: string
  axisHelp?: string
  onChange: (value: number) => void
}

function NumberField({ label, unit, axis, value, min, max, step, hint, axisHelp, onChange }: NumberFieldProps) {
  // Retain incomplete text (including a leading minus) only in the editor.
  const [draft, setDraft] = useState<string | null>(null)
  const help = useId()
  const suffix = unit ? ' ' + unit : ''
  useEffect(() => setDraft(null), [value])

  return (
    <label className={axis ? 'physical-fields__axis' : 'physical-fields__row'} title={hint}>
      <span>{axis ?? label}</span>
      <input
        aria-label={label + (axis ? ' ' + axis : '') + (unit ? ' (' + unit + ')' : '')}
        aria-describedby={draft !== null ? axisHelp ?? help : undefined}
        aria-invalid={draft !== null || undefined}
        type="number" required min={min} max={max} step={step ?? 'any'} value={draft ?? value}
        onChange={event => {
          const input = event.currentTarget
          const valid = input.validity.valid
          setDraft(valid ? null : input.value)
          // Invalidate the previous run without sending bad geometry to the scene.
          onChange(valid ? input.valueAsNumber : value)
        }}
        onKeyDown={event => {
          if (event.key === 'Escape' && draft !== null && !event.nativeEvent.isComposing) {
            event.preventDefault()
            event.stopPropagation()
            setDraft(null)
          }
        }}
      />
      {!axis && <span className="physical-fields__unit">{unit}</span>}
      {!axis && draft !== null && (
        <span className="physical-fields__recovery" id={help}>
          {max === undefined ? '请输入正整数' : '范围 ' + min + '–' + max + suffix}，按 Esc 恢复 {value}{suffix}。
        </span>
      )}
    </label>
  )
}

function Coordinates<T extends Vec2 | Vec3>({ label, point, limit, onChange }: {
  label: string
  point: T
  limit: number
  onChange: (next: T) => void
}) {
  const help = useId()
  return (
    <div className="physical-fields__row" role="group" aria-label={label}>
      <span>{label}</span>
      <div className="physical-fields__coordinates">
        {point.map((value, i) => (
          <NumberField key={i} label={label} axis={'XYZ'.charAt(i)} axisHelp={help} unit="mm"
            value={value} min={-limit} max={limit}
            onChange={n => {
              const next = point.slice() as T
              next[i] = n
              onChange(next)
            }} />
        ))}
      </div>
      <span className="physical-fields__unit">mm</span>
      <span className="physical-fields__recovery" id={help}>范围 ±{limit} mm，按 Esc 恢复当前轴。</span>
    </div>
  )
}

// body_make.WALL_MM and body_choice._opening: axis-aligned footprints include
// contact. The additional calibration allowance is unknown until probing.
const TRAY_WALL_MM = 4

function GeometryAdvice({ task }: { task: Task }) {
  const dx = Math.abs(task.start_mm[0] - task.target_mm[0])
  const dy = Math.abs(task.start_mm[1] - task.target_mm[1])
  const limit = task.tray_inner_mm / 2 + TRAY_WALL_MM + task.size_mm / 2
  const overlaps = Math.max(dx, dy) <= limit
  const tight = task.tray_inner_mm <= task.size_mm
  if (!overlaps && !tight) return null

  return (
    <div className="physical-fields__advice" role="status" data-placement={overlaps && !tight ? 'position' : 'tray'}>
      <div><Info size={14} aria-hidden />几何提示<span>仍可运行仿真</span></div>
      {overlaps && <p>
        起点未避开托盘。X 相距 {Number(dx.toPrecision(12))} mm，Y 相距 {Number(dy.toPrecision(12))} mm，
        至少一轴应超过 {Number(limit.toPrecision(12))} mm。
      </p>}
      {tight && <p>
        托盘内宽 {task.tray_inner_mm} mm，{task.tray_inner_mm === task.size_mm ? '等于' : '小于'}方块边长 {task.size_mm} mm，未留放置余量。
      </p>}
    </div>
  )
}

function TaskProperties({ task, update }: { task: Task; update: (patch: Partial<Task>) => void }) {
  const spacing = planarSpacing(task)
  return (
    <>
      <section className="physical-fields__group">
        <div className="physical-fields__heading">
          <h3>搬运任务</h3>
          <span className="physical-fields__distance">平面间距 {spacing} mm</span>
        </div>
        <Coordinates label="起点" point={task.start_mm} limit={1000} onChange={start_mm => update({ start_mm })} />
        <Coordinates label="终点" point={task.target_mm} limit={1000} onChange={target_mm => update({ target_mm })} />
        <NumberField label="松手后稳定时间" unit="ms" value={task.hold_ms} min={1} step={1}
          onChange={hold_ms => update({ hold_ms })} />
      </section>
      <section className="physical-fields__group">
        <div className="physical-fields__heading"><h3>方块与托盘</h3></div>
        <NumberField label="方块边长" unit="mm" value={task.size_mm} min={24} max={40}
          onChange={size_mm => update({ size_mm })} />
        <NumberField label="质量" unit="g" value={task.mass_g} min={20} max={200}
          onChange={mass_g => update({ mass_g })} />
        <NumberField label="托盘内宽" unit="mm" value={task.tray_inner_mm} min={20} max={400}
          onChange={tray_inner_mm => update({ tray_inner_mm })} />
        <NumberField label="盘沿高度" unit="mm" value={task.rim_mm} min={1} max={80}
          onChange={rim_mm => update({ rim_mm })} />
      </section>
    </>
  )
}

function Advanced({ title, status, children }: { title: string; status: string; children: ReactNode }) {
  return (
    <details className="physical-fields__advanced" onInvalid={event => { event.currentTarget.open = true }}>
      <summary className="physical-fields__heading">
        <span>{title}</span>
        <span className="physical-fields__status">{status}</span>
        <ChevronRight size={14} aria-hidden />
      </summary>
      <div className="physical-fields__content">{children}</div>
    </details>
  )
}

function PartOptions<T extends number | string>({ label, choices, selected, unit, onChange }: {
  label: string
  choices: T[]
  selected: T[]
  unit?: string
  onChange: (next: T[]) => void
}) {
  return (
    <div className="physical-fields__row" role="group" aria-label={label}>
      <span>{label}</span>
      <div className="physical-fields__options">
        {choices.map(choice => (
          <label key={choice}>
            <input type="checkbox" checked={selected.includes(choice)}
              aria-label={String(choice).toUpperCase() + (unit ? ' ' + unit : '')}
              onChange={event => {
                const checked = event.currentTarget.checked
                onChange(choices.filter(part => part === choice ? checked : selected.includes(part)))
              }} />
            {String(choice).toUpperCase()}
          </label>
        ))}
      </div>
      <span className="physical-fields__unit">{unit}</span>
    </div>
  )
}

function Inventory({ stock, update }: { stock: Stock; update: (patch: Partial<Stock>) => void }) {
  const options = DEFAULT_EXPERIMENT.stock
  const missing = Object.values(stock).some(parts => parts.length === 0)
  const count = Object.values(stock).reduce((total, parts) => total + parts.length, 0)
  return (
    <Advanced title="可用库存" status={missing ? '缺件' : count + ' 种规格'}>
      <PartOptions label="运动轴" choices={options.axes} selected={stock.axes}
        onChange={axes => update({ axes })} />
      <PartOptions label="横向行程" unit="mm" choices={options.spans_mm} selected={stock.spans_mm}
        onChange={spans_mm => update({ spans_mm })} />
      <PartOptions label="夹爪开口" unit="mm" choices={options.openings_mm} selected={stock.openings_mm}
        onChange={openings_mm => update({ openings_mm })} />
      <PartOptions label="每指限力" unit="N" choices={options.grip_forces_n} selected={stock.grip_forces_n}
        onChange={grip_forces_n => update({ grip_forces_n })} />
      <PartOptions label="垫片摩擦系数" choices={options.pad_frictions} selected={stock.pad_frictions}
        onChange={pad_frictions => update({ pad_frictions })} />
    </Advanced>
  )
}

function Conditions({ world, update }: { world: World; update: (patch: Partial<World>) => void }) {
  const changed = [world.offset_mm.some(n => n !== 0), world.friction_scale !== 1,
    world.reverse_x, world.reverse_y, world.blind].filter(Boolean).length
  return (
    <Advanced title="仿真条件" status={changed ? '已调整 ' + changed + ' 项' : '默认'}>
      <Coordinates label="夹具偏移" point={world.offset_mm} limit={8} onChange={offset_mm => update({ offset_mm })} />
      <NumberField label="摩擦倍率" min={0.01} max={2} value={world.friction_scale} hint="1 为标准摩擦，低于 1 为低摩擦"
        onChange={friction_scale => update({ friction_scale })} />
      <div className="physical-fields__row">
        <span>水平轴反装</span>
        <div className="physical-fields__options">
          <label><input type="checkbox" aria-label="X 轴反装" checked={world.reverse_x}
            onChange={event => update({ reverse_x: event.currentTarget.checked })} />X 轴</label>
          <label><input type="checkbox" aria-label="Y 轴反装" checked={world.reverse_y}
            onChange={event => update({ reverse_y: event.currentTarget.checked })} />Y 轴</label>
        </div>
      </div>
      <label className="physical-fields__row">
        <span>遮挡观测</span>
        <input type="checkbox" checked={world.blind} onChange={event => update({ blind: event.currentTarget.checked })} />
      </label>
    </Advanced>
  )
}

export function ExperimentFields({ value, disabled, onChange }: ExperimentFieldsProps) {
  const { task, stock, world } = value
  return (
    <fieldset className="physical-fields" disabled={disabled} aria-label="搬运参数">
      <div className="physical-fields__grid">
        <TaskProperties task={task} update={patch => onChange({ ...value, task: { ...task, ...patch } })} />
        <GeometryAdvice task={task} />
        <Inventory stock={stock} update={patch => onChange({ ...value, stock: { ...stock, ...patch } })} />
        <Conditions world={world} update={patch => onChange({ ...value, world: { ...world, ...patch } })} />
      </div>
    </fieldset>
  )
}
