// @vitest-environment jsdom
import { forwardRef, type ReactNode } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { setReasoningDisplayMode } from '../../settings/reasoning-display-store'
import { AgentConversationSurface } from './AgentConversationSurface'
import { CodeReasoningTranscript } from './CodeReasoningTranscript'
import { extractReasoningTurns, groupEntriesIntoSteps, ReasoningSidePanel } from './ReasoningSidePanel'
import { SideTurnProcessBlock } from './SideTurnProcessBlock'
import type { ChatMessage, CompactionMessage, ThinkingMessage, ToolMessage } from './types'

afterEach(() => {
  cleanup()
  setReasoningDisplayMode('inline')
})

vi.mock('react-virtuoso', () => ({
  Virtuoso: forwardRef(function Virtuoso(
    props: { data: readonly unknown[]; itemContent: (index: number, item: unknown) => ReactNode },
    _ref,
  ) {
    return <>{props.data.map((item, index) => props.itemContent(index, item))}</>
  }),
}))

const thinkingMsg = (over: Partial<ThinkingMessage> = {}): ThinkingMessage => ({
  id: 'th-1',
  kind: 'thinking',
  role: 'assistant',
  createdAt: 100,
  turnId: 'u-1',
  summary: '分析结构',
  preview: '原始思考第一段：先核对上下文边界。',
  fullLength: 20,
  partial: false,
  turn: 1,
  ...over,
})

const toolMsg = (over: Partial<ToolMessage> = {}): ToolMessage => ({
  id: 'tool-1',
  kind: 'tool',
  role: 'assistant',
  createdAt: 200,
  turnId: 'u-1',
  tool: 'read_file',
  input: { file_path: 'src/App.tsx' },
  summary: 'read App.tsx',
  status: 'done',
  durationMs: 420,
  ...over,
})

const compactMsg = (over: Partial<CompactionMessage> = {}): CompactionMessage => ({
  id: 'cmp-1',
  kind: 'compaction',
  role: 'system',
  createdAt: 250,
  turnId: 'u-1',
  reason: 'auto',
  tokensBefore: 182000,
  tokensAfter: 88000,
  ...over,
})

describe('ReasoningSidePanel and dual-mode reasoning', () => {
  it('extracts turns and keeps live turn continuously active across gaps between steps', () => {
    const messages: ChatMessage[] = [
      { id: 'u-1', kind: 'text', role: 'user', createdAt: 50, text: '检查第一处' },
      thinkingMsg(),
      { id: 'n-1', kind: 'text', role: 'assistant', createdAt: 150, turnId: 'u-1', text: '先查看应用入口。', frozen: true },
      toolMsg(),
      thinkingMsg({ id: 'th-1b', preview: '再检查导出页面' }),
      toolMsg({ id: 'tool-2', tool: 'view_image', input: { path: 'p06.png' } }),
      toolMsg({ id: 'tool-3', tool: 'view_image', input: { path: 'p08.png' } }),
      { id: 'final-1', kind: 'text', role: 'assistant', createdAt: 280, turnId: 'u-1', text: '最终回复：已完成检查。' },
      { id: 'u-2', kind: 'text', role: 'user', createdAt: 300, text: '检查第二处' },
      toolMsg({ id: 'tool-4', turnId: 'u-2', status: 'done' }),
    ]

    const turns = extractReasoningTurns(messages, true)
    expect(turns).toHaveLength(2)
    expect(turns[0]?.active).toBe(false)
    expect(turns[1]?.active).toBe(true)

    const steps = groupEntriesIntoSteps(turns[0]!.entries, false)
    expect(steps).toHaveLength(2)
    expect(steps[0]?.title).toBe('读取 App.tsx')
    expect(steps[0]?.narrations.map((n) => n.text)).toEqual(['先查看应用入口。'])
    expect(steps[1]?.title).toBe('查看图片 2 项')
    expect(turns[0]?.entries.some((e) => e.id === 'final-1')).toBe(false)
  })

  it('switches inline CodeReasoningTranscript to side mode when requested', () => {
    const onSwitchToSide = vi.fn()
    render(
      <CodeReasoningTranscript
        entries={[thinkingMsg(), toolMsg()]}
        active={false}
        turnId="u-1"
        phaseId="p-1"
        displayMode="inline"
        onSwitchToSidePanel={onSwitchToSide}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: '在右侧栏查看思考' }))
    expect(onSwitchToSide).toHaveBeenCalledWith('u-1')
  })

  it('never turns live status red on retry errors, restores spinner circles, integrates compaction, and keeps milestone summaries visible after settlement', () => {
    const onInspect = vi.fn()
    const entries = [
      thinkingMsg({ id: 'th-1', summary: 'Continue', preview: 'Continue' }),
      { id: 'n-1', kind: 'text' as const, role: 'assistant' as const, createdAt: 110, turnId: 'u-1', text: '先检查并修改绘图脚本的坐标范围。', frozen: true },
      toolMsg({ id: 't-1', tool: 'read_file', input: { file_path: 'plots.py' } }),
      toolMsg({ id: 't-2', tool: 'bash', input: { command: 'python plots.py' }, status: 'error' }),
      toolMsg({ id: 't-3', tool: 'edit_file', input: { file_path: 'plots.py' } }),
      compactMsg(),
      thinkingMsg({ id: 'th-live', summary: 'Check result', preview: 'Regenerate plots and verify axes range', partial: true }),
    ]

    const view = render(
      <SideTurnProcessBlock
        entries={entries}
        active={true}
        turnId="u-1"
        elapsedMs={14000}
        onInspectInSidePanel={onInspect}
      />,
    )

    // Never red while active even though an intermediate retry failed
    expect(view.container.querySelector('.side-process--error')).toBeNull()

    // Both top header and bottom live bar have spinning indicator + explicit status + blurred live veil
    expect(view.container.querySelectorAll('.side-process__spinner')).toHaveLength(2)
    expect(view.container.querySelector('.side-process__top-title')?.textContent).toBe('正在思考')
    expect(view.container.querySelector('.side-process__live-label')?.textContent).toBe('思考中')
    expect(view.container.querySelector('.side-process__live-bottom .code-reasoning__live-veil')).toBeTruthy()

    // Body alternates milestone summary with a default-collapsed execution block + compaction
    const viewport = view.container.querySelector('.side-process__viewport')!
    expect(viewport.textContent).toContain('先检查并修改绘图脚本的坐标范围。')
    expect(viewport.textContent).not.toContain('Continue')
    expect(viewport.textContent).toContain('已读取文件、运行了命令等 3 项操作')
    expect(viewport.querySelector('.side-process__exec-box')).toBeNull()
    expect(viewport.textContent).toContain('上下文已压缩')
    expect(viewport.textContent).toContain('182k → 88k tokens')

    // Expanding execution block reveals bounded scrollable rows + raw thinking record; clicking a tool row jumps to Right Panel
    fireEvent.click(viewport.querySelector('.side-process__exec-btn')!)
    const execBox = viewport.querySelector('.side-process__exec-box')!
    expect(execBox).toBeTruthy()
    expect(execBox.textContent).toContain('plots.py')
    expect(execBox.querySelector('.tool')).toBeNull()

    const toolButtons = execBox.querySelectorAll('.side-process__tool-btn')
    expect(toolButtons.length).toBeGreaterThanOrEqual(3)
    fireEvent.click(toolButtons[1]!)
    expect(onInspect).toHaveBeenCalledWith('u-1', { toolId: 't-2' })

    // Once settled, the entire work block auto-collapses by default and can be reopened cleanly on click
    view.rerender(
      <SideTurnProcessBlock
        entries={entries.slice(0, -1)}
        active={false}
        turnRecovered={true}
        turnId="u-1"
        elapsedMs={14000}
        onInspectInSidePanel={onInspect}
      />,
    )
    expect(view.container.querySelector('.side-process__top-title')?.textContent).toBe('用时 14秒')
    expect(view.container.querySelector('.side-process__live-bottom')).toBeNull()
    expect(view.container.querySelector('.side-process__viewport')).toBeNull()
    fireEvent.click(view.container.querySelector('.side-process__top-btn')!)
    expect(view.container.querySelector('.side-process__viewport')?.textContent).toContain('先检查并修改绘图脚本的坐标范围。')

    fireEvent.click(screen.getByRole('button', { name: '右侧详情' }))
    expect(onInspect).toHaveBeenCalledWith('u-1')
  })

  it('uses flat expandable tool rows and toggles compact/raw thoughts in ReasoningSidePanel', () => {
    const longThought = Array.from({ length: 6 }, (_, i) => `第 ${i + 1} 段很长的原始推理记录，用于验证精简模式下的折叠与展开体验。`).join('\n')
    const turns = [
      { turnId: 'u-1', title: '第一轮问题', entries: [thinkingMsg(), toolMsg()], active: false },
      {
        turnId: 'u-2',
        title: '第二轮问题',
        entries: [
          thinkingMsg({ id: 'th-2', preview: longThought }),
          toolMsg({ id: 'tool-2', outputText: 'TOOL_STDOUT_DETAIL' }),
        ],
        active: false,
      },
    ]
    const onSelectTurn = vi.fn()
    const onSwitchInline = vi.fn()
    const onClose = vi.fn()

    const { container } = render(
      <ReasoningSidePanel
        turns={turns}
        selectedTurnId={null}
        width={400}
        onSelectTurn={onSelectTurn}
        onSwitchInline={onSwitchInline}
        onClose={onClose}
      />,
    )

    expect(screen.getByRole('complementary', { name: '思考过程侧栏' })).toBeTruthy()
    expect(container.querySelector('.reasoning-step__thoughts--clamped')).toBeTruthy()

    expect(container.querySelector('.reasoning-tool-row__detail')).toBeNull()
    fireEvent.click(container.querySelector('.reasoning-tool-row__summary')!)
    expect(container.querySelector('.reasoning-tool-row__detail')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '展开思考' }))
    expect(container.querySelector('.reasoning-step__thoughts--clamped')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '原文' }))
    expect(container.querySelector('.reasoning-step__thoughts--clamped')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '上一轮思考' }))
    expect(onSelectTurn).toHaveBeenCalledWith('u-1')

    fireEvent.click(screen.getByRole('button', { name: '切回对话内联展示' }))
    expect(onSwitchInline).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: '收起思考栏' }))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('suppresses duplicate StreamingIndicator footer while live SideTurnProcessBlock is visible', () => {
    setReasoningDisplayMode('side')
    const messages: ChatMessage[] = [
      { id: 'u-1', kind: 'text', role: 'user', createdAt: 50, text: '设计一个实验' },
      thinkingMsg({ id: 'th-live', summary: '构思实验方案', preview: '正在构思实验变量和对照组方案', partial: true }),
    ]

    const { container } = render(
      <AgentConversationSurface
        surface="work"
        running={true}
        messages={messages}
        emptyState={null}
        composer={<textarea aria-label="聊天输入" />}
      />,
    )

    expect(container.querySelector('.side-process__top-title')?.textContent).toBe('正在思考')
    expect(container.querySelector('.side-process__live-label')?.textContent).toBe('思考中')
    expect(container.querySelector('.streaming-indicator')).toBeNull()
    expect(screen.getByRole('complementary', { name: '思考过程侧栏' })).toBeTruthy()
  })

  it.each(['code', 'work'] as const)(
    'retains distinct opening/current summaries, compaction and tool inspection in %s mode',
    (surface) => {
      setReasoningDisplayMode('side')
      const messages: ChatMessage[] = [
        { id: 'u-1', kind: 'text', role: 'user', createdAt: 50, text: '导出 PDF 文件' },
        thinkingMsg({ id: 'th-a', preview: 'First raw thought: inspect pdf.py' }),
        { id: 'a-1', kind: 'text', role: 'assistant', createdAt: 120, turnId: 'u-1', text: '我先读取并校验导出脚本，再重新生成 PDF。', frozen: true },
        toolMsg({ id: 'tool-a', tool: 'bash', input: { command: 'python pdfout.py' }, status: 'error' }),
        thinkingMsg({ id: 'th-b', preview: 'Second raw thought: fix and retry' }),
        { id: 'a-2', kind: 'text', role: 'assistant', createdAt: 220, turnId: 'u-1', text: '我先读取并校验导出脚本，这次修正页边距后重试。', frozen: true },
        toolMsg({ id: 'tool-b', tool: 'write_file', input: { file_path: 'pdfout.py' }, status: 'done' }),
        compactMsg({ id: 'cmp-inline' }),
        { id: 'a-final', kind: 'text', role: 'assistant', createdAt: 320, turnId: 'u-1', text: '最终答复：PDF 已导出完成（共 9 页）。' },
      ]

      const { container } = render(
        <AgentConversationSurface
          surface={surface}
          running={false}
          messages={messages}
          emptyState={null}
          composer={<textarea aria-label="聊天输入" />}
        />,
      )

      const chatPanel = container.querySelector('.chat-panel')!
      // Compaction is fused inside SideTurnProcessBlock (no separate CompactionCard below it)
      expect(chatPanel.querySelector('.compaction')).toBeNull()

      const block = chatPanel.querySelector('.side-process')!
      expect(block).toBeTruthy()
      // Settled turn auto-collapses the entire work block by default; clicking top bar opens it
      expect(block.querySelector('.side-process__viewport')).toBeNull()
      fireEvent.click(block.querySelector('.side-process__top-btn')!)

      const viewport = block.querySelector('.side-process__viewport')!
      expect(viewport.textContent).toContain('我先读取并校验导出脚本，再重新生成 PDF。')
      // A shared prefix must not hide the current corrective plan.
      expect(viewport.textContent).toContain('这次修正页边距后重试')
      expect(viewport.querySelectorAll('.side-process__summary-text')).toHaveLength(2)
      expect(viewport.querySelectorAll('.side-process__exec-btn')).toHaveLength(2)
      expect(viewport.textContent).toContain('上下文已压缩')

      // Execution block is collapsed by default; expanding shows interleaved chronological thinking & tool rows
      expect(viewport.querySelector('.side-process__exec-box')).toBeNull()
      for (const button of viewport.querySelectorAll('.side-process__exec-btn')) fireEvent.click(button)
      expect(viewport.querySelectorAll('.side-process__exec-box')).toHaveLength(2)
      expect(viewport.textContent).toContain('pdfout.py')
      const orderedRows = Array.from(
        viewport.querySelectorAll('.side-process__thought-row, .side-process__tool-btn'),
      )
      expect(orderedRows.map((el) => el.className)).toEqual([
        'side-process__thought-row',
        'side-process__tool-btn',
        'side-process__thought-row',
        'side-process__tool-btn',
      ])

      expect(chatPanel.textContent).toContain('最终答复：PDF 已导出完成（共 9 页）。')

      // Clicking a left tool row opens the right side panel, focuses and auto-expands that exact tool
      fireEvent.click(viewport.querySelectorAll('.side-process__tool-btn')[1]!)
      const sidePanel = screen.getByRole('complementary', { name: '思考过程侧栏' })
      expect(sidePanel.textContent).toContain('执行命令')
      expect(sidePanel.textContent).toContain('写入 pdfout.py')
      const focusedRow = sidePanel.querySelector('[data-tool-id="tool-b"]')!
      expect(focusedRow.classList.contains('reasoning-tool-row--focused')).toBe(true)
      expect(focusedRow.querySelector('.reasoning-tool-row__detail')).toBeTruthy()

      fireEvent.click(block.querySelector('.side-process__inspect-link')!)
      expect(screen.queryByRole('complementary', { name: '思考过程侧栏' })).toBeNull()
    },
  )
})
