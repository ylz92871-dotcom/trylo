// @vitest-environment jsdom
import { forwardRef, type ReactNode } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { setReasoningDisplayMode } from '../../settings/reasoning-display-store'
import { AgentConversationSurface } from './AgentConversationSurface'
import { SideTurnProcessBlock } from './SideTurnProcessBlock'
import type { ChatMessage, TextMessage, ThinkingMessage, ToolMessage } from './types'

vi.mock('react-virtuoso', () => ({
  Virtuoso: forwardRef(function Virtuoso(
    props: { data: readonly unknown[]; itemContent: (index: number, item: unknown) => ReactNode },
    _ref,
  ) {
    return <>{props.data.map((item, index) => props.itemContent(index, item))}</>
  }),
}))

afterEach(() => {
  cleanup()
  setReasoningDisplayMode('inline')
})

const narrations = [
  '继续精简。已有四处压缩写入文件。',
  '继续精简。我选择保留表格，主要删掉冗长论述。',
  '继续精简。上一步压缩了表 3 的行数。',
  '上一步删除了流程图，图号需要整体前移一位。',
  '删掉流程图后，要同步修改正文中的引用。',
  '继续精简。图和表都已就绪。',
  '继续精简：压缩扰动段、学时章节和两个附录。',
  '压缩已写入多处。现在重建并导出，确认页数。',
]

function narration(text: string, index: number): TextMessage {
  return { id: `n-${index}`, kind: 'text', role: 'assistant', turnId: 'u', createdAt: 100 + index * 10, text, frozen: true }
}

function tool(index: number): ToolMessage {
  return { id: `t-${index}`, toolCallId: `call-${index}`, kind: 'tool', role: 'assistant', turnId: 'u', createdAt: 105 + index * 10,
    tool: 'edit_file', input: { file_path: 'build_doc.py' }, summary: 'build_doc.py', status: 'done', durationMs: 80 }
}

it.each(['code', 'work'] as const)('%s keeps opening/current progress while full narration remains inspectable', surface => {
  setReasoningDisplayMode('side')
  const messages: ChatMessage[] = [{ id: 'u', kind: 'text', role: 'user', createdAt: 1, text: '精简报告' }]
  narrations.forEach((text, index) => messages.push(narration(text, index), tool(index)))
  messages.push(
    { id: 'approval', kind: 'approval', role: 'system', turnId: 'u', createdAt: 190,
      approvalId: 'request', authority: surface, type: 'write_file', description: '需要批准写入报告', status: 'pending' },
    { id: 'error', kind: 'error', role: 'system', turnId: 'u', createdAt: 191,
      userMessage: '导出失败，需要检查文件占用。', diagnosticId: 'export-failed' },
  )
  const original = JSON.stringify(messages)
  const element = (running: boolean, items = messages) => <AgentConversationSurface surface={surface} running={running}
    messages={items} emptyState={null} composer={<textarea aria-label="聊天输入" />} />
  const view = render(element(true))
  const block = view.container.querySelector('.side-process')!
  expect(Array.from(block.querySelectorAll('.side-process__summary-text'), row => row.textContent)).toEqual([narrations[0], narrations.at(-1)])
  expect(view.container.textContent).toContain('需要批准写入报告')
  expect(view.container.textContent).toContain('导出失败，需要检查文件占用。')

  if (screen.queryByRole('complementary', { name: '思考过程侧栏' })) {
    fireEvent.click(block.querySelector('.side-process__inspect-link')!)
    expect(screen.queryByRole('complementary', { name: '思考过程侧栏' })).toBeNull()
  }
  fireEvent.click(block.querySelector('.side-process__inspect-link')!)
  const details = screen.getByRole('complementary', { name: '思考过程侧栏' })
  expect(Array.from(details.querySelectorAll('.reasoning-step__narration'), row => row.textContent)).toEqual(narrations)
  expect(details.querySelectorAll('[data-tool-id]')).toHaveLength(8)

  const final: TextMessage = { ...narration('最终结果：文档已导出并核对。', 9), id: 'final', frozen: false }
  view.rerender(element(false, [...messages, final]))
  expect(view.container.querySelector('.chat-panel')?.textContent).toContain(final.text)
  expect(JSON.stringify(messages)).toBe(original)
})

it('updates the current milestone instead of accumulating earlier progress and preserves numeric changes', () => {
  const first = narration('表 8 校验结果：页数 10，尚需修正。', 0)
  const middle = narration('已处理多处版式，继续核对。', 1)
  const latest = narration('表 8 校验结果：页数 9，已满足要求。', 2)
  const view = render(<SideTurnProcessBlock entries={[first, tool(0), middle, tool(1)]} active turnId="u" />)
  view.rerender(<SideTurnProcessBlock entries={[first, tool(0), middle, tool(1), latest, tool(2)]} active turnId="u" />)
  expect(Array.from(view.container.querySelectorAll('.side-process__summary-text'), row => row.textContent)).toEqual([first.text, latest.text])
  expect(view.container.querySelector('.side-process__viewport')?.textContent).not.toContain(middle.text)
})

it('keeps fallback thinking milestones bounded while preserving execution details', () => {
  const entries: (ThinkingMessage | ToolMessage)[] = []
  for (let index = 0; index < 10; index += 1) {
    const text = `检查项目 ${String.fromCharCode(65 + index)} 的实际结果。`
    entries.push({ id: `th-${index}`, kind: 'thinking', role: 'assistant', turnId: 'u', createdAt: 100 + index * 10,
      summary: text, preview: text, fullLength: text.length, partial: false, turn: 1 }, tool(index))
  }
  const inspect = vi.fn()
  const view = render(<SideTurnProcessBlock entries={entries} active turnId="u" onInspectInSidePanel={inspect} />)
  expect(Array.from(view.container.querySelectorAll('.side-process__summary-text'), row => row.textContent)).toEqual([
    '检查项目 A 的实际结果。', '检查项目 J 的实际结果。',
  ])
  for (const button of view.container.querySelectorAll('.side-process__exec-btn')) fireEvent.click(button)
  expect(view.container.querySelectorAll('.side-process__tool-btn')).toHaveLength(10)
})
