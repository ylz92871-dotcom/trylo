import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const SRC = resolve(process.cwd(), 'src')
const read = (file: string) => readFileSync(join(SRC, file), 'utf8')
const stripComments = (sheet: string) => sheet.replace(/\/\*[\s\S]*?\*\//g, '')

function stylesheets(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry)
    if (statSync(path).isDirectory()) out.push(...stylesheets(path))
    else if (entry.endsWith('.css')) out.push(path)
  }
  return out
}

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

function property(body: string, name: string): string {
  return body.match(new RegExp(name + ':\\s*([^;]+);'))?.[1]?.trim() ?? ''
}

function ruleHeaders(sheet: string): string[] {
  return [...sheet.matchAll(/([^{}]+)\{/g)]
    .map((match) => match[1]!.trim())
    .filter((header) => !header.startsWith('@'))
}

function selectors(header: string): string[] {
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

const css = stripComments(read('styles/components/physical-chain.css'))
const tokens = stripComments(read('styles/tokens.css'))
const index = read('index.css')
const chainClasses = ['toolbar', 'scene', 'section', 'row', 'fields', 'metric', 'hint', 'empty', 'actions']

describe('synthesis sidebar styles', () => {
  it('registers one chain sheet from the single entry without replacing old simulation sheets', () => {
    const imports = [...index.matchAll(/@import\s+['"]([^'"]+)['"]/g)].map((match) => match[1]!)
    expect(imports.filter((path) => path.endsWith('/physical-chain.css'))).toEqual([
      './styles/components/physical-chain.css',
    ])
    for (const sheet of ['physical-simulation', 'physical-fields', 'physical-scene', 'physical-report', 'physical-signals']) {
      expect(imports.some((path) => path.includes('/' + sheet + '.css'))).toBe(true)
    }
    for (const file of stylesheets(join(SRC, 'styles'))) {
      expect(stripComments(readFileSync(file, 'utf8'))).not.toMatch(/@import[^;]*physical-chain\.css/)
    }
  })

  it('keeps every selector inside the shared panel', () => {
    for (const header of ruleHeaders(css)) {
      for (const selector of selectors(header)) {
        expect(selector.trim()).toMatch(/^\.physical-chain(?:$|[\s.:[>])/)
      }
    }
    for (const name of chainClasses) expect(css).toContain('.physical-chain__' + name)
    expect(css).not.toMatch(/\.physical-(?:shell|dialog|dock|playback|scene|fields|report|chat|arm|signals)\b/)
  })

  it('uses only theme tokens and leaves colour to light and dark themes', () => {
    const defined = new Set([...tokens.matchAll(/(--[\w-]+)\s*:/g)].map((match) => match[1]!))
    const used = [...new Set([...css.matchAll(/var\((--[\w-]+)/g)].map((match) => match[1]!))]
    expect(used.filter((name) => !defined.has(name))).toEqual([])
    for (const name of [
      '--fg',
      '--fg-muted',
      '--bg',
      '--bg-elevated',
      '--surface-card',
      '--border',
      '--border-strong',
      '--border-faint',
      '--mode-accent',
      '--mode-accent-soft',
      '--mode-accent-strong',
      '--mode-accent-edge',
      '--mode-accent-ink',
      '--focus-ring',
      '--text-xs',
      '--text-sm',
      '--font-body',
      '--font-mono',
    ]) {
      expect(used).toContain(name)
    }
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b|\b(?:rgb|hsl|oklch|lab|lch)\(/i)
  })

  it('resolves the same tokens through both themes and mode accents', () => {
    const light = blockAt(tokens, ':root')
    const dark = blockAt(tokens, ":root[data-theme='dark']")
    for (const name of ['--ink-deep', '--ink-paper', '--ink-fog', '--surface-card', '--border-faint']) {
      expect(property(light, name)).not.toBe('')
      expect(property(dark, name)).not.toBe('')
    }
    expect(property(light, '--ink-deep')).not.toBe(property(dark, '--ink-deep'))
    expect(property(light, '--ink-paper')).not.toBe(property(dark, '--ink-paper'))
    expect(property(light, '--surface-card')).not.toBe(property(dark, '--surface-card'))
    const work = blockAt(tokens, "[data-mode='work']")
    const code = blockAt(tokens, "[data-mode='code']")
    expect(property(work, '--mode-accent')).not.toBe('')
    expect(property(code, '--mode-accent')).not.toBe('')
    expect(property(work, '--mode-accent')).not.toBe(property(code, '--mode-accent'))
  })

  it('adapts the field grid at narrow, medium and wide container widths', () => {
    expect(css).toMatch(/container:\s*chain\s*\/\s*inline-size/)
    expect(css).toMatch(/grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/)
    expect(blockAt(css, '@container chain (max-width: 420px)')).toContain(
      'grid-template-columns: minmax(0, 1fr)',
    )
    expect(blockAt(css, '@container chain (min-width: 720px)')).toContain(
      'grid-template-columns: repeat(3, minmax(0, 1fr))',
    )
    expect(css).toMatch(/\.physical-chain__scene\s*\{[^}]*min-height:\s*268px/)
    expect(css).toMatch(/\.physical-chain\s*\{[^}]*overflow:\s*auto/)
  })

  it('defines control, field, empty and focus states without global selectors', () => {
    for (const state of [':enabled:hover', '[aria-pressed=', '[aria-busy=', ':disabled', ':focus-visible', ':focus-within']) {
      expect(css).toContain(state)
    }
    expect(css).toMatch(/\.physical-chain__fields > label\s*\{[^}]*display:\s*grid/)
    expect(css).toContain("label:has(> input[type='checkbox']")
    expect(css).toMatch(/\.physical-chain__fields[^}]*textarea/)
    expect(css).toMatch(/\.physical-chain__section > :where\(h2, h3, h4\)/)
    expect(css).toContain('outline: 2px solid var(--focus-ring, var(--mode-accent))')
    expect(css).toContain('outline-offset: 2px')
    expect(css).toContain('.physical-chain__empty')
  })

  it('collapses motion without touching the host scrollbar or theme', () => {
    const reduce = blockAt(css, '@media (prefers-reduced-motion: reduce)')
    expect(reduce).toContain('scroll-behavior: auto')
    expect(reduce).toContain('transition: none')
    expect(reduce).toContain('animation: none')
    expect(css).not.toMatch(/scrollbar-|::-webkit-scrollbar/)
  })
})
