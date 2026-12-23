import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { Message } from './Message'
import { CodeReasoningTranscript } from './CodeReasoningTranscript'
import type { ToolMessage } from './types'

const dir = '.trylo/out/media/短片.edit/'
const result = { path: dir + '短片.mp4', project: dir + 'project.json', subtitles: dir + 'captions.srt',
  otio: dir + 'timeline.otio', width: 720, height: 1280, duration: 11 }
const entry: ToolMessage = {
  id: 't', kind: 'tool', role: 'assistant', createdAt: 1, turnId: 'u',
  tool: 'mcp__trylo-video__video_edit', summary: 'render', status: 'done', outputText: JSON.stringify(result),
}

describe('local video delivery', () => {
  it('links verified workspace video receipts, but never a pending task or remote output', () => {
    const open = vi.fn()
    const job = { ...entry, tool: 'video_get_result', outputText: JSON.stringify({ status: 'running' }) }
    const view = render(<Message message={job} onOpenArtifact={open} />)
    expect(screen.queryByRole('button', { name: '打开成片' })).toBeNull()
    for (const path of ['https://external.invalid/test.mp4', '../private.mp4', 'assets/crane.mp4']) {
      const outputText = JSON.stringify({ status: 'succeeded', files: [
        { path, mimeType: 'video/mp4', size: 1024, sha256: '1'.repeat(64) },
      ] })
      view.rerender(<Message message={{ ...job, outputText }} onOpenArtifact={open} />)
      if (path === 'assets/crane.mp4') fireEvent.click(screen.getByRole('button', { name: '打开成片' }))
      else expect(screen.queryByRole('button', { name: '打开成片' })).toBeNull()
    }
    expect(open.mock.calls).toEqual([['assets/crane.mp4']])
  })

  it('opens all published files with the host callback in both the shared history and the collapsed process', () => {
    const open = vi.fn()
    const view = render(<Message message={entry} onOpenArtifact={open} />)
    fireEvent.click(screen.getByRole('button', { name: '打开成片' }))
    view.rerender(<CodeReasoningTranscript entries={[entry]} active={false} turnId="u" phaseId="p" onOpenArtifact={open} />)
    fireEvent.click(screen.getByRole('button', { name: '剪辑工程' }))
    fireEvent.click(screen.getByRole('button', { name: '字幕文件' }))
    fireEvent.click(screen.getByRole('button', { name: 'OTIO 剪点' }))
    expect(open.mock.calls).toEqual([[result.path], [result.project], [result.subtitles], [result.otio]])
  })

  it('does not offer a link for a failed edit, a spoofed tool or a path outside the published folder', () => {
    const open = vi.fn()
    const view = render(<Message message={entry} onOpenArtifact={open} />)
    for (const change of [{ outputError: 'failed' }, { tool: 'read' }, { outputText: 'broken' },
      { outputText: JSON.stringify({ ...result, path: dir + '../secret.mp4' }) }]) {
      view.rerender(<Message message={{ ...entry, ...change }} onOpenArtifact={open} />)
      expect(screen.queryByRole('button', { name: '打开成片' })).toBeNull()
    }
    view.rerender(<Message message={{ ...entry, outputText: JSON.stringify({ ...result, subtitles: 'elsewhere.srt', otio: dir + '../timeline.otio' }) }} onOpenArtifact={open} />)
    expect(screen.queryByRole('button', { name: '字幕文件' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'OTIO 剪点' })).toBeNull()
    expect(open).not.toHaveBeenCalled()
  })
})
