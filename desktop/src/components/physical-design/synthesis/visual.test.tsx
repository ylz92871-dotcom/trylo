import '@testing-library/jest-dom/vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { useState } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ChainFields } from './ChainFields'
import { ChainPlayback } from './ChainPlayback'
import { ChainReview } from './ChainReview'
import { ChainSignals } from './ChainSignals'
import { makeChainRun } from './fixtures.test-support'
import { DEFAULT_CHAIN, type ChainInput } from './types'

const SRC = resolve(process.cwd(), 'src')
const SYNTHESIS = join(SRC, 'components', 'physical-design', 'synthesis')
const read = (file: string) => readFileSync(join(SRC, file), 'utf8')
const strip = (sheet: string) => sheet.replace(/\/\*[\s\S]*?\*\//g, '')

const index = read('index.css')
const baseSheet = strip(read('styles/components/physical-chain.css'))
const polishSheet = strip(read('styles/components/physical-chain-polish.css'))
const tokens = strip(read('styles/tokens.css'))
const sheets = baseSheet + '\n' + polishSheet

function blockAt(sheet: string, header: string): string {
  const start = sheet.indexOf(header)
  if (start < 0) return ''
  const open = sheet.indexOf('{', start)
  if (open < 0) return ''
  let depth = 1
  for (let i = open + 1; i < sheet.length; i += 1) {
    if (sheet[i] === '{') depth += 1
    else if (sheet[i] === '}') {
      depth -= 1
      if (depth === 0) return sheet.slice(open + 1, i)
    }
  }
  return ''
}

function ruleHeaders(sheet: string): string[] {
  return [...sheet.matchAll(/([^{}]+)\{/g)]
    .map((match) => match[1]!.trim())
    .filter((header) => !header.startsWith('@'))
}

function splitSelectors(header: string): string[] {
  const out: string[] = []
  let depth = 0
  let start = 0
  for (let i = 0; i < header.length; i += 1) {
    if (header[i] === '(') depth += 1
    else if (header[i] === ')') depth -= 1
    else if (header[i] === ',' && depth === 0) {
      out.push(header.slice(start, i).trim())
      start = i + 1
    }
  }
  out.push(header.slice(start).trim())
  return out.filter(Boolean)
}

function declarations(block: string): Map<string, string> {
  const map = new Map<string, string>()
  for (const match of block.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) {
    map.set(match[1]!, match[2]!.trim())
  }
  return map
}

function merged(blocks: string[]): Map<string, string> {
  const map = new Map<string, string>()
  for (const block of blocks) {
    for (const [name, value] of declarations(block)) map.set(name, value)
  }
  return map
}

// Tokens are simple aliases in this sheet; resolve to the literal they point at.
function resolveToken(map: Map<string, string>, name: string): string {
  let value = map.get(name) ?? ''
  for (let hop = 0; hop < 6; hop += 1) {
    const alias = /^var\((--[\w-]+)(?:,\s*([^)]+))?\)$/.exec(value)
    if (!alias) break
    value = map.get(alias[1]!) ?? alias[2] ?? ''
  }
  return value
}

function channels(hex: string): [number, number, number] {
  const value = hex.trim().replace('#', '')
  if (!/^[0-9a-f]{6}$/i.test(value)) throw new Error(`not a hex colour: ${hex}`)
  return [0, 2, 4].map((at) => parseInt(value.slice(at, at + 2), 16) / 255) as [number, number, number]
}

function luminance(rgb: readonly [number, number, number]): number {
  const [r, g, b] = rgb.map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!
}

function contrast(first: string, second: string): number {
  const high = Math.max(luminance(channels(first)), luminance(channels(second)))
  const low = Math.min(luminance(channels(first)), luminance(channels(second)))
  return (high + 0.05) / (low + 0.05)
}

function over(foreground: string, background: string, alpha: number): string {
  const fg = channels(foreground)
  const bg = channels(background)
  const mixed = fg.map((value, index) => Math.round((value * alpha + bg[index]! * (1 - alpha)) * 255))
  return '#' + mixed.map((value) => value.toString(16).padStart(2, '0')).join('')
}

function RetryPanel() {
  const [run] = useState(() => makeChainRun('retry'))
  const [index, setIndex] = useState(0)
  const [active, setActive] = useState(0)
  const attempt = run.result.attempts[active]!
  const trace = run.traces.find((item) => item.id === attempt.id)!
  const cursor = Math.min(index, trace.frames.length - 1)

  return (
    <div className="physical-chain">
      <ChainPlayback attempt={attempt} trace={trace} index={cursor} onSeek={setIndex} />
      <ChainSignals trace={trace} index={cursor} onSeek={setIndex} />
      <ChainReview input={DEFAULT_CHAIN} result={run.result} traces={run.traces}
        active={active} onSelect={setActive} />
    </div>
  )
}

afterEach(cleanup)

describe('synthesis panel visual contract', () => {
  it('registers the polish layer once, after the chain base sheet', () => {
    const imports = [...index.matchAll(/@import\s+['"]([^'"]+)['"]/g)].map((match) => match[1]!)
    expect(imports.filter((path) => path.endsWith('/physical-chain-polish.css'))).toEqual([
      './styles/components/physical-chain-polish.css',
    ])
    expect(imports.at(-1)).toBe('./styles/components/physical-chain-polish.css')
    expect(imports.indexOf('./styles/components/physical-chain.css')).toBeLessThan(imports.length - 1)
    for (const file of readdirSync(join(SRC, 'styles', 'components'))) {
      if (!file.endsWith('.css') || file === 'physical-chain-polish.css') continue
      expect(strip(read('styles/components/' + file))).not.toMatch(/@import[^;]*physical-chain-polish\.css/)
    }
  })

  it('keeps every polish selector inside the panel and uses existing tokens only', () => {
    for (const header of ruleHeaders(polishSheet)) {
      for (const selector of splitSelectors(header)) {
        expect(selector.trim()).toMatch(/^\.physical-chain(?:$|[\s.:[>])/)
      }
    }
    expect(polishSheet).not.toMatch(/:root|(^|[\s,])html\b|(^|[\s,])body\b|\*/)
    expect(polishSheet).not.toMatch(/!important|@import/)
    expect(polishSheet).not.toMatch(/#[0-9a-f]{3,8}\b|\b(?:rgb|hsl|oklch|lab|lch)\(/i)

    const moduleTokens = ['physical-signals.css', 'physical-scene.css', 'physical-chain.css']
      .map((file) => strip(read('styles/components/' + file))).join('\n')
    const defined = new Set([...tokens.matchAll(/(--[\w-]+)\s*:/g)].map((match) => match[1]!))
    for (const match of moduleTokens.matchAll(/(--[\w-]+)\s*:/g)) defined.add(match[1]!)
    const used = [...new Set([...polishSheet.matchAll(/var\((--[\w-]+)/g)].map((match) => match[1]!))]
    expect(used.filter((name) => !defined.has(name))).toEqual([])
  })

  it('covers every chain class the new components render', () => {
    const classes = new Set<string>()
    for (const file of readdirSync(SYNTHESIS)) {
      if (!/\.(tsx|ts)$/.test(file) || /\.test\.(tsx|ts)$/.test(file)) continue
      const source = readFileSync(join(SYNTHESIS, file), 'utf8')
      for (const match of source.matchAll(/\bphysical-chain__[a-z][a-z0-9-]*/g)) classes.add(match[0])
    }
    expect(classes.size).toBeGreaterThan(8)
    for (const name of classes) expect(sheets).toContain('.' + name)
    // The playback icons come from the old simulation sheet; the panel styles them itself.
    expect(polishSheet).toContain('.physical-icon')
  })

  it('fixes the measured density and state gaps in the polish layer', () => {
    expect(polishSheet).toMatch(/\.physical-chain__playback \{[^}]*padding: var\(--space-2\) var\(--space-4\)/)
    expect(polishSheet).toMatch(/\.physical-chain__playback > \.physical-chain__toolbar \{[^}]*padding: 0/)
    expect(polishSheet).toMatch(/\.physical-chain__section \.physical-chain__section \{[^}]*padding: 0/)
    expect(polishSheet).toMatch(/\.physical-chain__scrub \{[^}]*flex: 1 1 120px/)
    expect(polishSheet).toContain("button[aria-current='step']")
    expect(polishSheet).toContain('transform: rotate(90deg)')
    expect(polishSheet).toMatch(/\.physical-chain__row > :last-child \{[^}]*text-align: end/)
    expect(polishSheet).toMatch(/\.physical-playback__label \{[^}]*overflow-wrap: anywhere/)
    expect(polishSheet).toMatch(/:not\(\[data-state='result'\]\) \.physical-chain__scene\.physical-chain__empty \{[^}]*flex: 0 0 auto/)
    expect(polishSheet).toMatch(/\.physical-signals__grid \{[^}]*stroke: var\(--ink-mute\)/)
    expect(polishSheet).toMatch(/\.physical-signals__reading strong \{[^}]*overflow-wrap: anywhere/)
    expect(polishSheet).toMatch(/\.physical-signals \{[^}]*--signal-readout: 96px/)
    expect(polishSheet).toMatch(/\.physical-signals__reading-head \{[^}]*display: flex/)
    expect(polishSheet).toMatch(/\.physical-signals__command \{[^}]*white-space: nowrap/)
    expect(polishSheet).toMatch(/\.physical-signals__zero \{[^}]*stroke: var\(--fg-muted\)/)
    expect(polishSheet).not.toMatch(/physical-signals__zero[^{]*\{[^}]*(?:#|rgb|!important)/)
  })

  it('keeps the narrow rail and reduced motion rules', () => {
    const narrow = blockAt(polishSheet, '@container chain (max-width: 420px)')
    expect(narrow).toContain('padding-inline: var(--space-3)')
    expect(narrow).toMatch(/\.physical-chain__scrub \{[^}]*flex-basis: 100%/)
    expect(narrow).toContain('justify-content: flex-start')
    const ultra = blockAt(polishSheet, '@container chain (max-width: 260px)')
    expect(ultra).toContain('--signal-scale: 0px')
    expect(ultra).toContain('display: none')
    expect(ultra).toMatch(/\.physical-scene__controls \{[^}]*flex-wrap: wrap/)
    expect(blockAt(polishSheet, '@media (prefers-reduced-motion: reduce)')).toContain('transition: none')
    expect(polishSheet).toContain('scroll-margin-block: var(--space-2)')
    expect(polishSheet).toContain('outline-offset: -2px')
  })

  it('keeps the colours used by the polish above AA contrast in both themes', () => {
    const root = blockAt(tokens, ':root')
    const dark = blockAt(tokens, ":root[data-theme='dark']")
    const work = blockAt(tokens, "[data-mode='work']")
    const code = blockAt(tokens, "[data-mode='code']")
    const darkWork = blockAt(tokens, ":root[data-theme='dark'] [data-mode='work']")
    const darkCode = blockAt(tokens, ":root[data-theme='dark'] [data-mode='code']")

    for (const theme of ['light', 'dark'] as const) {
      const scopes = theme === 'light' ? [root] : [root, dark]
      const plain = merged(scopes)
      const background = resolveToken(plain, '--bg')
      expect(contrast(resolveToken(plain, '--fg'), background)).toBeGreaterThanOrEqual(7)
      expect(contrast(resolveToken(plain, '--fg-muted'), background)).toBeGreaterThanOrEqual(4.5)
      expect(contrast(resolveToken(plain, '--success'), background)).toBeGreaterThanOrEqual(4.5)
      expect(contrast(resolveToken(plain, '--danger'), background)).toBeGreaterThanOrEqual(4.5)

      // The base hairline grid is the defect this layer fixes.
      expect(contrast(resolveToken(plain, '--ink-divider'), background)).toBeLessThan(1.5)
      const grid = over(resolveToken(plain, '--ink-mute'), background, 0.55)
      expect(contrast(grid, background)).toBeGreaterThanOrEqual(1.7)
      // The zero baseline reuses the muted text token at full strength; it must
      // stay a visible reference, not disappear into the grid.
      expect(contrast(resolveToken(plain, '--fg-muted'), background)).toBeGreaterThanOrEqual(3)

      for (const mode of ['work', 'code'] as const) {
        const modeBlock = theme === 'light'
          ? (mode === 'work' ? work : code)
          : (mode === 'work' ? darkWork : darkCode)
        const map = merged([...scopes, modeBlock])
        expect(contrast(resolveToken(map, '--mode-accent-strong'),
          resolveToken(map, '--mode-accent-soft'))).toBeGreaterThanOrEqual(4.5)
      }
    }
  })
})

describe('synthesis panel interaction', () => {
  it('keeps the retry run traceable across frames, events and attempts', () => {
    render(<RetryPanel />)

    const attempts = screen.getAllByRole('button', { name: /第 \d 次尝试/ })
    expect(attempts).toHaveLength(2)
    expect(screen.getByText('0.00 / 0.50 s')).toBeInTheDocument()

    const anchor = screen.getAllByRole('button', { name: /定位到/ })[0]!
    fireEvent.keyDown(anchor, { key: 'ArrowRight' })
    expect(screen.getByText('0.01 / 0.50 s')).toBeInTheDocument()
    fireEvent.keyDown(anchor, { key: 'End' })
    expect(screen.getByText('0.50 / 0.50 s')).toBeInTheDocument()
    fireEvent.keyDown(anchor, { key: 'Home' })
    expect(screen.getByText('0.00 / 0.50 s')).toBeInTheDocument()

    const scrub = screen.getByRole('slider', { name: '回放进度' }) as HTMLInputElement
    expect(scrub.value).toBe('0')
    const anchors = screen.getAllByRole('button', { name: /定位到/ })
    fireEvent.click(anchors.at(-1)!)
    expect(Number(scrub.value)).toBeGreaterThan(0)

    fireEvent.click(attempts[1]!)
    expect(screen.getByText(/入选：第 2 次尝试/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '第 2 次尝试，通过，入选，查看中' })).toBeInTheDocument()
    expect(document.querySelector('[data-verdict="pass"]')).not.toBeNull()
  })

  it('shows the blind and blocked absence without inventing a trial', () => {
    const blind = makeChainRun('blind').result
    render(
      <div className="physical-chain">
        <ChainReview input={DEFAULT_CHAIN} result={blind} active={0} onSelect={() => undefined} />
      </div>,
    )
    expect(screen.getByText('观测缺失')).toBeInTheDocument()
    expect(screen.getByText(/入选：无/)).toBeInTheDocument()
    expect(screen.queryAllByRole('button', { name: /第 \d 次尝试/ })).toHaveLength(0)
    expect(document.querySelector('[data-verdict="unknown"]')).not.toBeNull()
    cleanup()

    const blocked = makeChainRun('blocked').result
    render(
      <div className="physical-chain">
        <ChainReview input={DEFAULT_CHAIN} result={blocked} active={0} onSelect={() => undefined} />
      </div>,
    )
    expect(screen.getByText('资源不可达')).toBeInTheDocument()
    expect(screen.getByText(/入选：无/)).toBeInTheDocument()
    expect(document.querySelector('[data-verdict="fail"]')).not.toBeNull()
  })

  it('returns focus to the invalid control and only runs a valid request', () => {
    const onRun = vi.fn((_input: ChainInput) => undefined)
    render(
      <div className="physical-chain">
        <ChainFields initial={DEFAULT_CHAIN} busy={false} unavailable={null} onRun={onRun} />
      </div>,
    )

    const start = screen.getByLabelText('起点 X (mm)')
    fireEvent.change(start, { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: '运行仿真' }))
    expect(onRun).not.toHaveBeenCalled()
    expect(screen.getByRole('alert')).toHaveTextContent(/有效数字/)
    expect(document.activeElement).toBe(start)

    fireEvent.change(start, { target: { value: '-80' } })
    fireEvent.click(screen.getByRole('button', { name: '运行仿真' }))
    expect(onRun).toHaveBeenCalledTimes(1)
    expect(onRun.mock.calls[0]![0].task.start_mm).toEqual([-80, 0])
  })
})
