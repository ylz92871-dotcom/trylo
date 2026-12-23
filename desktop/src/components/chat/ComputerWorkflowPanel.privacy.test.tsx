import { cleanup, render } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { afterEach, describe, expect, it } from 'vitest'
import { CodeReasoningTranscript } from './CodeReasoningTranscript'
import { Message } from './Message'
import type { ToolMessage } from './types'

afterEach(cleanup)

describe('computer evidence production caller privacy', () => {
  it.each(['Type', 'Clipboard', 'Ocr'])('redacts %s descriptions in Code and Work', tool => {
    const secret = 'private-description-content'
    const message: ToolMessage = {
      id: 'private-call', kind: 'tool', role: 'assistant', createdAt: 1,
      tool: 'mcp__trylo-windows__' + tool, status: 'running', summary: secret,
      input: { description: secret, text: secret }, outputText: secret,
    }
    const work = render(<Message message={message} />)
    expect(work.container.innerHTML).not.toContain(secret)
    work.unmount()

    const code = render(<CodeReasoningTranscript entries={[message]} active turnId="turn" phaseId="phase" />)
    expect(code.container.querySelector('.code-reasoning__summary')).not.toHaveTextContent(secret)
    expect(code.container.innerHTML).not.toContain(secret)
  })

  it('redacts rejected OCR query content in the collapsed Code and Work callers', () => {
    const secret = 'private-protected-ocr-query'
    const message: ToolMessage = {
      id: 'rejected-private-call', kind: 'tool', role: 'assistant', createdAt: 1,
      tool: 'mcp__trylo-windows__Ocr', status: 'error', summary: secret,
      input: { query: secret }, outputError: secret,
    }
    const work = render(<Message message={message} />)
    expect(work.container.innerHTML).not.toContain(secret)
    work.unmount()

    const code = render(<CodeReasoningTranscript entries={[message]} active={false} turnId="turn" phaseId="phase" />)
    expect(code.container.querySelector('.code-reasoning__target')).not.toHaveTextContent(secret)
    expect(code.container.innerHTML).not.toContain(secret)
  })
})
