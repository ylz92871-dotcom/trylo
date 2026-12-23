import { afterEach, expect, it } from 'vitest';
import { settingsDefaults, saveSettings, loadSettings, connectionFields } from './settings-store';
import { contextModelKey } from './context-window';
import { settingsForConversation, setConversationChoice } from './conversation-models';
import { updateModelRunPreferences } from './model-run-preferences';
import { amdReasoningChoices, modelReasoningEffort, parseModelReasoningPreferences } from './model-reasoning';
import { settingsForCodeRun } from '../runtime/conversation-run-supervisor';
afterEach(() => window.localStorage.clear());

it('keeps the free-model effort separate from private API settings and other pool models', () => {
  const qwen = { ...settingsDefaults, apiModel: 'private-model', reasoningEffort: 'high' as const, poolModel: 'Qwen3.8-Flash-Next' };
  expect(modelReasoningEffort(qwen)).toBeUndefined();
  const next = { ...qwen, modelReasoningPreferences: { [contextModelKey(qwen)]: 'low' as const } };
  saveSettings(next);
  expect(modelReasoningEffort(loadSettings())).toBe('low');
  expect(modelReasoningEffort({ ...next, poolModel: 'GLM-5.3-Flash' })).toBeUndefined();
  expect(modelReasoningEffort({ ...next, poolModel: '' })).toBe('high');
  const run = settingsForCodeRun(next, 'D:/fixture');
  expect(run.reasoningEffort).toBe('low'); expect(run.platformModel).toBe('Qwen3.8-Flash-Next');
  expect(run.apiKey).toBeUndefined();
  expect(settingsForCodeRun({ ...next, modelReasoningPreferences: { [contextModelKey(qwen)]: 'default' } }, 'D:/fixture')).not.toHaveProperty('reasoningEffort');
});
it('uses AMD-specific levels rather than direct-vendor GLM/Qwen assumptions', () => {
  expect(amdReasoningChoices('Qwen3.8-Flash-Next').levels).toEqual(['none', 'low', 'medium', 'xhigh']);
  expect(amdReasoningChoices('GLM-5.3-Flash').levels).toEqual(['low', 'medium', 'high']);
  expect(amdReasoningChoices('MiniCPM5-2B').levels).toEqual([]);
  expect(parseModelReasoningPreferences({ one: 'low', two: 'default', invalid: 'ultra', other: 12 })).toEqual({ one: 'low', two: 'default' });
});

it('applies the preference of the actual custom API connection before legacy profile effort', () => {
  const own = { ...settingsDefaults, apiFormat: 'openai' as const,
    apiHost: 'https://ark.example/v1', apiModel: 'model-alias', reasoningEffort: 'low' as const };
  const profile = { ...connectionFields(own), id: 'my-api', name: 'My API' };
  const appSettings = { ...settingsDefaults, modelProfiles: [profile] };
  const choices = setConversationChoice({}, 'workspace', 'chat', { kind: 'profile', id: profile.id });
  const selected = settingsForConversation(appSettings, 'workspace', 'chat', choices);
  const preferred = updateModelRunPreferences(appSettings, selected, { kind: 'reasoning', effort: 'high' });
  const changed = updateModelRunPreferences(preferred, selected, { kind: 'context', context: { window: 128_000 } });
  const actual = settingsForConversation(changed, 'workspace', 'chat', choices);
  expect(settingsForCodeRun(actual, 'D:/fixture')).toMatchObject({ reasoningEffort: 'high', contextTokenLimit: 128_000 });
  expect(modelReasoningEffort({ ...actual, apiHost: 'https://other.example/v1' })).toBe('low');
  expect(modelReasoningEffort({ ...own, modelReasoningPreferences: { [contextModelKey(own)]: 'default' } })).toBeUndefined();
});

it('selecting a regular preset updates the effort and exits Ultra in one settings snapshot', () => {
  const ultra = { ...settingsDefaults, apiModel: 'private-model', subagentMode: 'automatic' as const };
  const next = updateModelRunPreferences(ultra, ultra, {
    kind: 'reasoning', effort: 'high', subagentMode: 'on_request',
  });
  expect(settingsForCodeRun(next, 'D:/fixture')).toMatchObject({
    reasoningEffort: 'high', subagentMode: 'on_request',
  });
  const advanced = updateModelRunPreferences(ultra, ultra, { kind: 'reasoning', effort: 'low' });
  expect(settingsForCodeRun(advanced, 'D:/fixture')).toMatchObject({
    reasoningEffort: 'low', subagentMode: 'automatic',
  });
});
