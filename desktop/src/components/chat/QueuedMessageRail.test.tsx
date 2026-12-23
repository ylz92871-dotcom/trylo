import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { QueuedMessageRail, type QueuedMessageView } from './QueuedMessageRail'

afterEach(cleanup)

const items: QueuedMessageView[] = [
  { id: 'q1', text: '先跑一遍单测，把失败的都列出来', attachmentCount: 2 },
  {
    id: 'q2',
    text: '然后顺手更新 README 里的截图说明，写长一点以便验证省略号和预览弹层的行为是否正常。',
  },
]

describe('QueuedMessageRail', () => {
  it('renders nothing without queued messages', () => {
    const { container } = render(<QueuedMessageRail items={[]} />)
    expect(container.firstChild).toBeNull()
  })

  it('renders one row per queued message with send-now and delete actions', () => {
    const sendNow = vi.fn()
    const remove = vi.fn()
    render(<QueuedMessageRail items={items} onSendNow={sendNow} onDelete={remove} />)

    expect(screen.getByRole('region', { name: '排队消息' })).toBeTruthy()
    expect(screen.getAllByRole('listitem')).toHaveLength(2)
    expect(screen.getByText(items[0]!.text)).toBeTruthy()
    expect(screen.getByLabelText('2 个附件')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '立即发送第 2 条排队消息' }))
    expect(sendNow).toHaveBeenCalledWith('q2')
    fireEvent.click(screen.getByRole('button', { name: '删除第 1 条排队消息' }))
    expect(remove).toHaveBeenCalledWith('q1')
  })

  it('shows the interrupted-queue header and resumes', () => {
    const resume = vi.fn()
    render(<QueuedMessageRail items={items} paused onResume={resume} />)

    expect(screen.getByText('队列已暂停，因为你刚才打断了任务')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '继续' }))
    expect(resume).toHaveBeenCalledOnce()
  })

  it('opens the full-message preview on focus', () => {
    render(<QueuedMessageRail items={items} />)

    fireEvent.focus(screen.getByRole('group', { name: `预览第 2 条排队消息: ${items[1]!.text}` }))
    expect(screen.getByRole('dialog', { name: '排队消息预览' }).textContent).toContain('省略号')
  })
})
