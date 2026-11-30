import { AlignLeft, Moon, PanelRight, Sun, Monitor } from 'lucide-react'
import { setAppearance, useAppearance, type Appearance } from '../../settings/appearance-store'
import {
  setReasoningDisplayMode,
  useReasoningDisplayMode,
  type ReasoningDisplayMode,
} from '../../settings/reasoning-display-store'

const options = [
  { value: 'light', label: '浅色', Icon: Sun },
  { value: 'dark', label: '深色', Icon: Moon },
  { value: 'system', label: '跟随系统', Icon: Monitor },
] as const

const reasoningOptions = [
  { value: 'inline', label: '对话内联', Icon: AlignLeft },
  { value: 'side', label: '右侧栏', Icon: PanelRight },
] as const

export function AppearanceSettings(): JSX.Element {
  const { preference } = useAppearance()
  const reasoningMode = useReasoningDisplayMode()
  return (
    <>
      <fieldset className="settings-modal__section">
        <legend>外观</legend>
        <p className="appearance__description">选择适合你的界面，设置会自动保存。</p>
        <div className="appearance__options" role="group" aria-label="界面主题">
          {options.map(({ value, label, Icon }) => (
            <button
              key={value}
              type="button"
              className="appearance__option"
              aria-pressed={preference === value}
              onClick={() => setAppearance(value as Appearance)}
            >
              <Icon size={22} />
              <span>{label}</span>
            </button>
          ))}
        </div>
        <p className="settings-modal__hint">开场标题使用 MiSans 字体（小米）。</p>
      </fieldset>
      <fieldset className="settings-modal__section">
        <legend>思考过程展示</legend>
        <p className="appearance__description">
          控制模型原始思考与工具步骤的展示位置，Code 与 Work 同步生效。
        </p>
        <div className="appearance__options" role="group" aria-label="思考过程展示">
          {reasoningOptions.map(({ value, label, Icon }) => (
            <button
              key={value}
              type="button"
              className="appearance__option"
              aria-pressed={reasoningMode === value}
              onClick={() => setReasoningDisplayMode(value as ReasoningDisplayMode)}
            >
              <Icon size={22} />
              <span>{label}</span>
            </button>
          ))}
        </div>
      </fieldset>
    </>
  )
}
