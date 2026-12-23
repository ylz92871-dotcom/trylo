/** Read the machine prefix before any desktop names, window titles or UI text. */
export function legacyComputerObservation(texts: readonly string[]) {
  const text = texts.find(value => /^[\r\n \t]*Cursor Position: [^\r\n]+\r?\n/.test(value))
  if (!text) return undefined

  const metadata = text.split(/\r?\n[ \t]*(?:Active Desktop|All Desktops|Focused Window|Opened Windows|UI Tree):/, 1)[0] ?? ''
  const receipt = /^[ \t]*Snapshot Receipt: [A-Za-z0-9_-]+ \(schema=2, revision=(\d+), elements=(\d+)\)\r?$/m.exec(metadata)
  if (!receipt) return undefined
  const revision = Number(receipt[1])
  const elements = Number(receipt[2])
  if (!Number.isSafeInteger(revision) || !Number.isSafeInteger(elements)) return undefined

  const frame = /^[ \t]*Frame Reference: [A-Za-z0-9_-]+ \(\d+x\d+, scope=(exact_window|application|display|virtual_desktop|region), backend=[A-Za-z0-9_:.-]+\)\r?$/m.exec(metadata)

  return { revision, elements, scope: frame?.[1] }
}
