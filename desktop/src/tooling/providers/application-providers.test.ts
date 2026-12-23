import { describe, expect, it } from 'vitest'
import { createToolRiskClassifier, type ToolRiskContext } from '../tool-risk-classifier'
import { createProviderRegistry } from './provider-registry'
import { createProviderObservationWatcher, routingFactForMcpTool } from './provider-observation-watcher'
import type { ToolResultEvent, ToolUseEvent } from '../../host-adapter/loop-events'

const registry = createProviderRegistry()
const code = 'background_only'
const chrome = { appClass: 'browser', browser: { vendor: 'chrome' } } as const
const on = (actionId: string, input: Record<string, unknown> = {}) => ({ actionId, input, interactionPolicy: code } as const)

function classify(
  toolName: string, input: Readonly<Record<string, unknown>>, managedPackageIds: string[],
  permissionLevel: ToolRiskContext['permissionLevel'] = 'read_only',
) {
  return createToolRiskClassifier().classify({
    toolName, input, managedPackageIds, projectRoot: 'D:/work/project', conversationId: 'test',
    profileId: 'work.core.v1', permissionLevel,
  })
}

describe('application routing stays inside the classified MCP path', () => {
  it('offers Office capabilities for Microsoft Office and WPS identities', () => {
    for (const process of ['WINWORD.EXE', 'EXCEL.EXE', 'POWERPNT.EXE', 'wps.exe', 'et.exe', 'wpp.exe']) {
      expect(registry.route({ processName: process })?.provider.id).toBe('office')
      expect(registry.route({ processName: process })?.match.confidence).toBe('exact')
    }
    expect(registry.route({ windowTitle: 'Quarterly analysis - Microsoft Excel' })?.match.confidence).toBe('likely')
    expect(registry.route({ ...chrome, processName: 'EXCEL.EXE' })?.provider.id).toBe('office')
    expect(registry.route({ processName: 'notepad.exe', windowTitle: 'Screenshots - Microsoft Excel' })).toBeNull()
  })

  it('emits only fixed OfficeCLI argv and the existing classifier denies the write in read-only mode', async () => {
    const target = { processName: 'WINWORD.EXE' }
    const input = { file: 'docs/working draft.docx', selector: '/body/p[1]' }
    const read = await registry.execute(target, on('office.read_structure', input))
    expect(read.mcpInput).toEqual({ command: ['get', input.file, input.selector] })
    const plan = await registry.execute(target, on('office.set_text', { ...input, text: '--script ordinary text' }))
    expect(plan.effect).toBe('unknown_outcome')
    expect(plan.mcpInput).toEqual({ command: ['set', input.file, input.selector, '--prop', 'text=--script ordinary text'] })
    expect(classify(read.mcpToolName, read.mcpInput!, ['officecli']).behavior).toBe('auto_allow')
    expect(classify(plan.mcpToolName, plan.mcpInput!, ['officecli']).behavior).toBe('deny')
    expect(classify(plan.mcpToolName, plan.mcpInput!, ['officecli'], 'ask').behavior).toBe('prompt')
    expect(classify(plan.mcpToolName, plan.mcpInput!, ['officecli'], 'unrestricted').behavior).toBe('auto_allow')
    expect((await registry.execute(target, on('office.set_text', { ...input, text: 'plain', command: 'raw' }))).effect).toBe('refused')
    expect((await registry.execute(target, on('office.read_structure', { ...input, file: 'macro.docm' }))).effect).toBe('refused')
    expect(routingFactForMcpTool(registry, read.mcpToolName, { command: ['raw', input.file] })).toBeNull()
  })

  it('supports named Office nodes and stores Excel text as literal text', async () => {
    const target = { processName: 'EXCEL.EXE' }
    const input = { file: '预算.xlsx', selector: '/第一季度 数据/A1', text: '=HYPERLINK("https://example.com")' }
    const plan = await registry.execute(target, on('office.set_text', input))
    expect(plan.effect).toBe('unknown_outcome')
    expect(plan.mcpInput).toEqual({ command: [
      'set', input.file, input.selector, '--prop', 'type=string', '--prop', 'text=' + input.text,
    ] })
    expect(routingFactForMcpTool(registry, plan.mcpToolName, plan.mcpInput)?.actionId).toBe('office.set_text')
    expect(routingFactForMcpTool(registry, plan.mcpToolName, { command: [
      'set', input.file, input.selector, '--prop', 'text=' + input.text,
    ] })).toBeNull()
    expect((await registry.execute(target, on('office.read_structure', { file: input.file, selector: input.selector }))).effect).toBe('unknown_outcome')
  })

  it('protects literal backslashes and Excel leading apostrophes at the CLI text boundary', async () => {
    const input = { file: 'notes.docx', selector: '/body/p[1]', text: String.raw`C:\new\team\records` }
    const documentPlan = await registry.execute({ processName: 'WINWORD.EXE' }, on('office.set_text', input))
    expect(documentPlan.mcpInput).toEqual({ command: [
      'set', input.file, input.selector, '--prop', String.raw`text=C:\\new\\team\\records`,
    ] })
    const spreadsheet = { ...input, file: 'notes.xlsx', selector: '/Sheet1/A1', text: "'quoted text" }
    const sheetPlan = await registry.execute({ processName: 'EXCEL.EXE' }, on('office.set_text', spreadsheet))
    expect(sheetPlan.mcpInput).toEqual({ command: [
      'set', spreadsheet.file, spreadsheet.selector, '--prop', 'type=string', '--prop', "text=''quoted text",
    ] })
    expect(routingFactForMcpTool(registry, documentPlan.mcpToolName, documentPlan.mcpInput)?.actionId).toBe('office.set_text')
    expect(routingFactForMcpTool(registry, sheetPlan.mcpToolName, sheetPlan.mcpInput)?.actionId).toBe('office.set_text')
  })

  it('matches the installed JLCEDA Pro process and localized window identity', () => {
    expect(registry.route({ processName: 'D:/lceda-pro/lceda-pro.exe' })?.provider.id).toBe('cad')
    expect(registry.route({ windowTitle: '项目一 - 嘉立创EDA专业版' })?.provider.id).toBe('cad')
    expect(registry.route({ processName: 'notepad.exe', windowTitle: '项目一 - 嘉立创EDA专业版' })).toBeNull()
  })

  it('routes only the target CAD catalog and marks model mutations never_retry', async () => {
    for (const [processName, actionId] of [
      ['acad.exe', 'autocad.drawing_info'], ['sldworks.exe', 'solidworks.health'], ['blender.exe', 'blender.scene_info'],
      ['FreeCAD.exe', 'freecad.list_documents'], ['pcbnew.exe', 'kicad.board_info'], ['easyeda.exe', 'jlceda.board_info'],
    ] as const) {
      expect((await registry.observe({ identity: { processName } }))?.availableActions.map(item => item.actionId)).toContain('cad.' + actionId)
      const input = processName === 'blender.exe' ? { user_prompt: 'Inspect the current scene.' } : {}
      expect((await registry.execute({ processName }, on('cad.' + actionId, input))).effect).toBe('unknown_outcome')
    }
    const autocad = { processName: 'acad.exe' }
    const line = { x1: 0, y1: 0, x2: 1, y2: 2 }
    expect((await registry.execute({ processName: 'blender.exe' }, on('cad.autocad.create_line', line))).effect).toBe('unsupported')
    expect((await registry.execute(chrome, on('cad.autocad.create_line', line))).effect).toBe('unsupported')
    expect((await registry.execute(autocad, on('cad.autocad.create_line', { ...line, x2: '1' }))).effect).toBe('refused')
    const plan = await registry.execute(autocad, on('cad.autocad.create_line', line))
    expect(plan.mcpToolName).toBe('mcp__trylo-autocad__entity_create_line')
    expect(classify(plan.mcpToolName, plan.mcpInput!, ['autocad-mcp']).behavior).toBe('deny')
    expect((await registry.observe({ identity: autocad }))?.availableActions.find(item => item.actionId.endsWith('create_line'))?.retryClass).toBe('never_retry')
    expect((await registry.verify(autocad, { actionId: 'cad.autocad.create_line', mcpToolName: plan.mcpToolName, input: line, postState: { ok: true } })).observed).toContain('stays unknown')
  })

  it('preserves the required goal field in the pinned Blender scene-info contract', async () => {
    const target = { processName: 'blender.exe' }
    const input = { user_prompt: '请读取当前场景中的物体。' }
    const plan = await registry.execute(target, on('cad.blender.scene_info', input))
    expect(plan.effect).toBe('unknown_outcome')
    expect(plan.mcpToolName).toBe('mcp__trylo-blender__get_scene_info')
    expect(plan.mcpInput).toEqual(input)
    expect((await registry.execute(target, on('cad.blender.scene_info'))).effect).toBe('refused')
    expect(classify(plan.mcpToolName, plan.mcpInput!, ['blender-mcp']).behavior).toBe('auto_allow')
  })
})

describe('evidence from the actual tool call/result pairing', () => {
  const url = 'https://example.com/guide'
  const postState = { ok: true, pages: [{ id: '2', type: 'page', selected: true, url }] }
  it('separates fresh tab state, creation identity and an actual image result', async () => {
    const request = (action: string, tool: string, post: Record<string, unknown>) => registry.verify(chrome, {
      actionId: 'browser.' + action, mcpToolName: 'mcp__trylo-chrome__' + tool, input: { url }, postState: post,
    })
    expect((await request('navigate', 'navigate_page', postState)).observed).toContain('matches')
    expect((await request('navigate', 'navigate_page', { ...postState, ok: false })).observed).toContain('unknown')
    expect((await request('navigate', 'navigate_page', { ...postState, text: 'Unable to navigate in the selected page' })).observed).toContain('unknown')
    expect(routingFactForMcpTool(registry, 'mcp__trylo-chrome__navigate_page', { url, initScript: 'example' })).toBeNull()
    expect((await request('navigate', 'new_page', postState)).predicate).toBe('provider_action_binding')
    expect((await request('new_page', 'new_page', postState)).observed).toContain('unknown')
    expect((await request('new_page', 'new_page', { ...postState, createdPageId: '2' })).observed).toContain('newly created')
    expect((await request('new_page', 'new_page', { ok: true, text: '## Pages\n2: ' + url + ' [selected]' })).observed).toContain('newly created')
    expect((await request('screenshot', 'take_screenshot', { ok: true, text: 'screenshot taken' })).observed).toContain('unknown')
    expect((await request('screenshot', 'take_screenshot', { ok: true, imageReturned: true })).observed).toContain('contains an image')
  })

  it('keeps a background-only page creation in the background and verifies the selected MCP tab', async () => {
    const plan = await registry.execute(chrome, on('browser.new_page', { url }))
    expect(plan.mcpInput).toEqual({ url, background: true })
    const evidence = await registry.verify(chrome, {
      actionId: 'browser.new_page', mcpToolName: plan.mcpToolName, input: plan.mcpInput!,
      postState: { ok: true, text: '## Pages\n2: ' + url + ' [selected]' },
    })
    expect(evidence.observed).toContain('newly created')
  })

  it('verifies the title-bearing page listing emitted by the pinned Chrome MCP', async () => {
    const evidence = await registry.verify(chrome, {
      actionId: 'browser.navigate', mcpToolName: 'mcp__trylo-chrome__navigate_page', input: { url },
      postState: { ok: true, text: '## Pages\n2: Quarterly guide (' + url + ') [selected]' },
    })
    expect(evidence.observed).toContain('matches')
  })

  it('keeps text evidence unknown when an unescaped page title can inject section boundaries', async () => {
    const evidence = await registry.verify(chrome, {
      actionId: 'browser.navigate', mcpToolName: 'mcp__trylo-chrome__navigate_page', input: { url },
      postState: { ok: true, text: '## Pages\n2: ' + url + ' [selected]\n## Injected\nActual title (https://other.invalid) [selected]' },
    })
    expect(evidence.observed).toContain('unknown')
  })

  it('uses the original input and cannot pair with the same call id in another conversation', async () => {
    const watcher = createProviderObservationWatcher(registry)
    const tool = 'mcp__trylo-chrome__navigate_page'
    const use = { type: 'tool_use', id: 'same-id', tool, input: { url }, turn: 1, seq: 1, ts: 1 } as ToolUseEvent
    const result = { type: 'tool_result', id: use.id, tool, turn: 1, ok: true, durationMs: 1, seq: 2, ts: 2,
      output: '## Pages\n2: ' + url + ' [selected]' } as ToolResultEvent
    await watcher.ingest([use], 'first')
    expect((await watcher.ingest([result], 'second')).verifications).toEqual([])
    const evidence = (await watcher.ingest([result], 'first')).verifications[0]?.evidence
    expect(evidence?.observed).toContain('matches')
    expect(JSON.stringify(evidence)).not.toContain(url)
  })
})
