import { withContextPreference, type ContextModelIdentity, type ModelContextPreference } from './context-window'
import { withModelReasoningEffort } from './model-reasoning'
import type { ReasoningEffort } from './reasoning-effort'
import type { SubagentMode } from './subagent-mode'
import type { TryloSettings } from './settings-store'

export type ModelRunPreferenceChange =
  | {
      readonly kind: 'reasoning'
      readonly effort: ReasoningEffort | undefined
      readonly subagentMode?: SubagentMode
    }
  | { readonly kind: 'context'; readonly context: ModelContextPreference }
  | { readonly kind: 'subagent'; readonly mode: SubagentMode }

export function updateModelRunPreferences(
  settings: TryloSettings,
  identity: ContextModelIdentity,
  change: ModelRunPreferenceChange,
): TryloSettings {
  switch (change.kind) {
    case 'reasoning':
      return {
        ...settings,
        ...(change.subagentMode === undefined ? {} : { subagentMode: change.subagentMode }),
        modelReasoningPreferences: withModelReasoningEffort(
          settings.modelReasoningPreferences, identity, change.effort,
        ),
      }
    case 'context':
      return {
        ...settings,
        modelContextPreferences: withContextPreference({
          ...identity,
          modelContextPreferences: settings.modelContextPreferences,
        }, change.context),
      }
    case 'subagent':
      return { ...settings, subagentMode: change.mode }

  }
}
