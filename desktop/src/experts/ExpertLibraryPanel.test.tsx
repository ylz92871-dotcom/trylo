import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  ExpertConfiguration,
  ExpertRequest,
  ExpertVersion,
} from '../../../new trylo cli/src/internal/subagent/experts/contracts'
import { ExpertLibraryPanel } from './ExpertLibraryPanel'
import { ExpertSelector } from './ExpertSelector'
import { createExpertLibraryClient, type ExpertCommand } from './client'

afterEach(cleanup)

const configuration: ExpertConfiguration = {
  displayName: '前端无障碍专家',
  specialty: '可访问性审查',
  situations: ['组件交付'],
  responsibilities: ['检查键盘导航'],
  constraints: ['保留用户约束'],
  collaboration: ['向验收成员交接问题'],
  baseRole: 'worker',
  role: { name: 'worker', description: '无障碍实现', skills: ['a11y'] },
  toolRefs: ['runtime:read_file'],
  methods: [
    {
      title: '键盘检查',
      instructions: '逐项检查焦点顺序',
      sourceUris: ['https://www.w3.org/WAI/'],
    },
  ],
  sources: [
    { kind: 'official', title: 'WAI', uri: 'https://www.w3.org/WAI/', excerpt: '键盘导航方法' },
  ],
}
const expert: ExpertVersion = {
  expertId: 'expert-a11y',
  experienceKey: 'expert:expert-a11y',
  version: 2,
  requestId: 'saved-request',
  createdAt: 1,
  configuration,
}
const draft: ExpertRequest = {
  requestId: 'request-1',
  expertId: expert.expertId,
  experienceKey: expert.experienceKey,
  origin: 'settings',
  instruction: '专项前端无障碍审查',
  state: 'awaiting_retention',
  revision: 1,
  createdAt: 1,
  baseVersion: 2,
  userEdits: {},
  configuration,
  creationAuthorization: 'permission:create',
}
const builtin: ExpertVersion = {
  expertId: 'builtin:code-reviewer',
  experienceKey: 'expert:builtin:code-reviewer',
  version: 1,
  requestId: 'builtin:code-reviewer',
  createdAt: 1_797_897_600_000,
  builtin: {
    category: '编程开发',
    tags: ['代码审查', '缺陷排查'],
    examples: ['审查这次改动，按严重程度列出问题与修改建议'],
    featured: true,
  },
  configuration: {
    displayName: '代码审查专家',
    specialty: '在合并前审查代码改动的正确性、边界条件与回归风险。',
    situations: ['合并前代码评审'],
    responsibilities: ['按严重程度输出问题清单'],
    constraints: ['只报告有代码依据的问题'],
    collaboration: ['修复后交由验收席位复验'],
    baseRole: 'reviewer',
    role: { name: 'reviewer', description: '只读审查代码改动' },
    toolRefs: [],
    methods: [
      {
        title: '影响面扫描',
        instructions: '先梳理改动的影响面',
        sourceUris: ['builtin:code-reviewer/review-guide'],
      },
    ],
    sources: [
      {
        kind: 'user',
        title: 'Trylo 内置·代码审查准则',
        uri: 'builtin:code-reviewer/review-guide',
        excerpt: '先确认改动意图与影响范围。',
      },
    ],
  },
}

describe('expert settings and selection contracts', () => {
  it('opens the expert catalog first and keeps a saved expert fully readable', async () => {
    const invoke = vi.fn(async (command: ExpertCommand) =>
      command.operation === 'query' ? [expert] : [],
    )
    render(<ExpertLibraryPanel client={createExpertLibraryClient({ invoke })} />)
    const card = await screen.findByRole('button', { name: /前端无障碍专家.*可访问性审查/ })
    expect(screen.queryByRole('button', { name: '同意创建并构建' })).toBeNull()
    fireEvent.click(card)
    const open = await screen.findByRole('button', { name: '阅读完整专家说明' })
    expect(screen.getByText('逐项检查焦点顺序')).toBeTruthy()
    fireEvent.click(open)
    const reader = screen.getByRole('region', { name: '学习文档阅读' })
    expect(reader.textContent).toContain('工作方法')
    expect(reader.textContent).toContain('键盘检查')
    expect(
      invoke.mock.calls.every(([command]) => ['query', 'requests'].includes(command.operation)),
    ).toBe(true)
  })
  it('presents built-in experts as a filterable card catalog and wires real use paths', async () => {
    const invoke = vi.fn(async (command: ExpertCommand) => {
      if (command.operation === 'query') return command.text ? [builtin] : [builtin, expert]
      if (command.operation === 'requests') return []
      throw new Error('unexpected command')
    })
    const onUseExpert = vi.fn()
    render(
      <ExpertLibraryPanel
        client={createExpertLibraryClient({ invoke })}
        onUseExpert={onUseExpert}
      />,
    )
    const builtinCard = () =>
      screen.getByRole('button', { name: /代码审查专家.*合并前审查代码改动/ })
    await screen.findByRole('button', { name: /代码审查专家.*合并前审查代码改动/ })
    expect(screen.getByText('编辑精选')).toBeTruthy()
    expect(screen.getByRole('button', { name: /前端无障碍专家.*可访问性审查/ })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: /^编程开发/ }))
    expect(screen.queryByRole('button', { name: /前端无障碍专家.*可访问性审查/ })).toBeNull()
    expect(builtinCard()).toBeTruthy()

    fireEvent.click(builtinCard())
    await screen.findByText('可以这样用它')
    expect(screen.getByText('审查这次改动，按严重程度列出问题与修改建议')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '编辑配置' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '让 Personal Agent 使用' }))
    expect(onUseExpert).toHaveBeenCalledWith(builtin)

    fireEvent.click(screen.getByRole('button', { name: '基于此专家新建' }))
    const instruction = screen.getByLabelText('用自然语言描述专家') as HTMLTextAreaElement
    expect(instruction.value).toContain('基于内置专家「代码审查专家」')

    fireEvent.click(screen.getByRole('button', { name: '返回专家库' }))
    await screen.findByRole('button', { name: /代码审查专家.*合并前审查代码改动/ })
    fireEvent.change(screen.getByLabelText('搜索专家'), { target: { value: '审查' } })
    fireEvent.click(screen.getByRole('button', { name: '查询' }))
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(
        { operation: 'query', text: '审查' },
        expect.any(AbortSignal),
      ),
    )
    await screen.findByText('“审查”匹配到 1 位专家')
  })
  it('shows a clear empty state for unmatched searches and offers the team selector built-ins', async () => {
    const invoke = vi.fn(async (command: ExpertCommand) => {
      if (command.operation === 'query') return command.text ? [] : [builtin]
      if (command.operation === 'requests') return []
      throw new Error('unexpected command')
    })
    render(<ExpertLibraryPanel client={createExpertLibraryClient({ invoke })} />)
    await screen.findByRole('button', { name: /代码审查专家.*合并前审查代码改动/ })
    fireEvent.change(screen.getByLabelText('搜索专家'), { target: { value: '不存在的专家' } })
    fireEvent.click(screen.getByRole('button', { name: '查询' }))
    await screen.findByText('没有匹配的专家')
    expect(screen.getByRole('button', { name: '新建专家' })).toBeTruthy()

    cleanup()
    const selected = vi.fn()
    const selectorClient = createExpertLibraryClient({
      invoke: vi.fn(async () => [builtin]),
    })
    render(<ExpertSelector client={selectorClient} targetRole="reviewer" onSelect={selected} />)
    expect(await screen.findByText('内置')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '选用 代码审查专家' }))
    expect(selected).toHaveBeenCalledWith({
      expertId: builtin.expertId,
      version: 1,
      experienceKey: builtin.experienceKey,
    })
  })
  it('creates after a user action, builds an authorized draft, and saves only on a separate gesture', async () => {
    const userAction = vi.fn(async (command: ExpertCommand) => {
      if (command.operation === 'submit')
        return { ...draft, state: 'authorized', configuration: undefined }
      if (command.operation === 'retain')
        return { ...draft, state: 'saved', retentionAuthorization: 'permission:retain' }
      throw new Error('unexpected action')
    })
    const invoke = vi.fn(async (command: ExpertCommand) => {
      if (command.operation === 'query' || command.operation === 'requests') return []
      if (command.operation === 'build') return draft
      throw new Error('unexpected command')
    })
    render(
      <ExpertLibraryPanel
        client={createExpertLibraryClient({ invoke, invokeUserAction: userAction })}
      />,
    )
    await screen.findByText('还没有自定义专家')
    fireEvent.click(screen.getByRole('button', { name: '新建专家' }))
    fireEvent.change(screen.getByLabelText('用自然语言描述专家'), {
      target: { value: draft.instruction },
    })
    fireEvent.click(screen.getByRole('button', { name: '同意创建并构建' }))
    await screen.findByRole('button', { name: '长期保存' })
    expect(userAction).toHaveBeenCalledTimes(1)
    expect(invoke).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'build', requestId: draft.requestId }),
      expect.any(AbortSignal),
    )
    fireEvent.click(screen.getByRole('button', { name: '长期保存' }))
    await waitFor(() =>
      expect(userAction).toHaveBeenCalledWith(
        expect.objectContaining({ operation: 'retain', result: { kind: 'save' } }),
        expect.any(AbortSignal),
        { kind: 'request', request: draft },
      ),
    )
    await screen.findByText('已长期保存')
  })

  it('keeps failed operations visible and does not report a failed save as persisted', async () => {
    const client = createExpertLibraryClient({
      invoke: vi.fn(async (command: ExpertCommand) => {
        if (command.operation === 'query') return []
        if (command.operation === 'requests') return [draft]
        throw new Error('存储暂时不可用')
      }),
    })
    render(<ExpertLibraryPanel client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: /继续审核/ }))
    fireEvent.click(screen.getByRole('button', { name: '长期保存' }))
    await screen.findByRole('alert')
    expect(screen.getByRole('alert').textContent).toContain('存储暂时不可用')
    expect(screen.queryByText('已长期保存')).toBeNull()
  })

  it('returns a stable expert version for the dispatch boundary and labels unresolved tools honestly', async () => {
    const selected = vi.fn()
    const client = createExpertLibraryClient({
      invoke: vi.fn(async (command: ExpertCommand) => {
        if (command.operation === 'query') return [expert]
        throw new Error('unexpected command')
      }),
    })
    render(<ExpertSelector client={client} onSelect={selected} />)
    fireEvent.click(await screen.findByRole('button', { name: '选用 前端无障碍专家' }))
    expect(selected).toHaveBeenCalledWith({
      expertId: expert.expertId,
      version: 2,
      experienceKey: expert.experienceKey,
    })
    expect(screen.getByText('工具将在派发时解析并检查权限')).toBeTruthy()
  })

  it('preserves multiline user edits and an explicit empty tool allowlist before retention', async () => {
    const invoke = vi.fn(async (command: ExpertCommand) => {
      if (command.operation === 'query') return []
      if (command.operation === 'requests') return [draft]
      if (command.operation === 'edit')
        return { ...draft, revision: 2, configuration: { ...configuration, ...command.edits } }
      throw new Error('unexpected command')
    })
    render(<ExpertLibraryPanel client={createExpertLibraryClient({ invoke })} />)
    fireEvent.click(await screen.findByRole('button', { name: /继续审核/ }))
    const responsibilities = screen.getByLabelText('职责（每行一项）') as HTMLTextAreaElement
    fireEvent.change(responsibilities, { target: { value: '检查键盘导航\n' } })
    expect(responsibilities.value).toBe('检查键盘导航\n')
    expect((screen.getByRole('button', { name: '长期保存' }) as HTMLButtonElement).disabled).toBe(
      true,
    )
    fireEvent.change(responsibilities, { target: { value: '检查键盘导航\n检查焦点恢复' } })
    fireEvent.change(screen.getByLabelText('允许工具的方式'), { target: { value: 'selected' } })
    fireEvent.click(screen.getByRole('button', { name: '应用配置修改' }))
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(
        expect.objectContaining({
          operation: 'edit',
          edits: expect.objectContaining({
            responsibilities: ['检查键盘导航', '检查焦点恢复'],
            role: expect.objectContaining({ allowedTools: [] }),
          }),
        }),
        expect.any(AbortSignal),
      ),
    )
    const submittedEdit = invoke.mock.calls
      .map(([command]) => command)
      .find((command) => command.operation === 'edit')
    if (submittedEdit?.operation !== 'edit') throw new Error('No configuration edit was submitted')
    expect(submittedEdit.edits).not.toHaveProperty('specialty')
    expect(submittedEdit.edits).not.toHaveProperty('constraints')
    await waitFor(() =>
      expect((screen.getByRole('button', { name: '长期保存' }) as HTMLButtonElement).disabled).toBe(
        false,
      ),
    )
  })

  it('rejects malformed transport success data instead of displaying a saved expert', async () => {
    const client = createExpertLibraryClient({
      invoke: vi.fn(async () => [{ expertId: expert.expertId, version: 2 }]),
    })
    await expect(client.query('', new AbortController().signal)).rejects.toThrow(
      'Invalid expert version',
    )
  })

  it('opens a saved expert configuration for direct edits without invoking the builder', async () => {
    const invoke = vi.fn(async (command: ExpertCommand) => {
      if (command.operation === 'query') return [expert]
      if (command.operation === 'requests') return []
      throw new Error('Direct edits must not invoke the builder')
    })
    const invokeUserAction = vi.fn(async () => draft)
    render(<ExpertLibraryPanel client={createExpertLibraryClient({ invoke, invokeUserAction })} />)
    fireEvent.click(await screen.findByRole('button', { name: /前端无障碍专家.*可访问性审查/ }))
    fireEvent.click(await screen.findByRole('button', { name: '编辑配置' }))
    await screen.findByLabelText('职责（每行一项）')
    expect(invokeUserAction).toHaveBeenCalledWith(
      { operation: 'draft_revision', expertId: expert.expertId },
      expect.any(AbortSignal),
      { kind: 'expert', expert },
    )
    expect(invoke.mock.calls.map(([command]) => command.operation)).not.toContain('build')
  })

  it('repaints the expert catalog from its session snapshot when reopened', async () => {
    const invoke = vi.fn(async (command: ExpertCommand) => {
      if (command.operation === 'query') return [builtin]
      if (command.operation === 'requests') return []
      throw new Error('unexpected command')
    })
    const client = createExpertLibraryClient({ invoke })
    const first = render(<ExpertLibraryPanel client={client} />)
    await screen.findByRole('button', { name: /代码审查专家.*合并前审查代码改动/ })
    first.unmount()
    invoke.mockClear()
    render(<ExpertLibraryPanel client={client} />)
    expect(screen.getByRole('button', { name: /代码审查专家.*合并前审查代码改动/ })).toBeTruthy()
    expect(screen.queryByText('正在读取专家库…')).toBeNull()
    expect(invoke).not.toHaveBeenCalled()
  })

  it('shares one in-flight catalog read between prefetch and panel mount', async () => {
    let resolveQuery: ((value: unknown) => void) | undefined
    const invoke = vi.fn((command: ExpertCommand) =>
      command.operation === 'query'
        ? new Promise((resolve) => {
            resolveQuery = resolve
          })
        : Promise.resolve([]),
    )
    const client = createExpertLibraryClient({ invoke })
    const prefetch = client.query('', new AbortController().signal)
    const panelRead = client.query('', new AbortController().signal)
    const aborted = client.query('', AbortSignal.abort())
    expect(invoke).toHaveBeenCalledTimes(1)
    await expect(aborted).rejects.toBeTruthy()
    resolveQuery!([builtin])
    await expect(prefetch).resolves.toHaveLength(1)
    await expect(panelRead).resolves.toHaveLength(1)
  })

  it('does not offer an implementation expert to a read-only review seat', async () => {
    const onSelect = vi.fn()
    const client = createExpertLibraryClient({ invoke: vi.fn(async () => [expert]) })
    render(<ExpertSelector client={client} targetRole="reviewer" onSelect={onSelect} />)
    const button = await screen.findByRole('button', { name: '选用 前端无障碍专家' })
    expect((button as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(button)
    expect(onSelect).not.toHaveBeenCalled()
    expect(screen.getByText('基础席位不相容，请选择审查专家')).toBeTruthy()
  })
})
