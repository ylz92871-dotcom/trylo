import type { ActionDescriptor, ProviderVerificationRequest } from './provider-contract'
import { machineEvidence } from './provider-action-plan'

export function browserUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value || value.length > 2048) return undefined
  try {
    const url = new URL(value)
    if ((url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password) return url.href
  } catch {
    // A non-URL cannot be routed or used as proof of navigation.
  }
  return undefined
}

function record(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function listedPages(post: Readonly<Record<string, unknown>>): readonly Readonly<Record<string, unknown>>[] {
  if (Array.isArray(post.pages)) {
    return post.pages.flatMap(value => {
      const page = record(value)
      if (!page || (page.type !== 'page' && (typeof page.url !== 'string' ||
          (typeof page.id !== 'string' && !Number.isSafeInteger(page.id))))) return []
      return [{ ...page, type: 'page' }]
    })
  }
  // Titles in the pinned text renderer are unescaped. Require a complete
  // listing so a title containing newlines/headings cannot forge selection.
  // Structured pages remain usable when the response has other sections.
  if (typeof post.text !== 'string') return []
  const sections = post.text.split(/^## Pages\r?$/m)
  const listing = sections[1]
  if (sections.length !== 2 || listing === undefined) return []
  const pages = []
  for (const line of listing.trim().split(/\r?\n/)) {
    const match = /^(\d+): (.+?)( \[selected\])?(?: isolatedContext=\S+)?\s*$/.exec(line)
    const [, id, label, selected] = match ?? []
    if (!id || !label) return []
    const titleEnd = label.lastIndexOf(' (')
    const url = titleEnd >= 0 && label.endsWith(')') ? label.slice(titleEnd + 2, -1) : label
    try { new URL(url) } catch { return [] }
    pages.push({ type: 'page', id, url, selected: Boolean(selected) })
  }
  return pages
}

export function verifyBrowserAction(verifier: string, descriptor: ActionDescriptor | undefined, request: ProviderVerificationRequest) {
  const unknown = (predicate: string) => machineEvidence(verifier, predicate)
  const post = request.postState
  const predicate = descriptor?.actionId ?? 'browser.action'
  if (!descriptor || descriptor.mcpToolName !== request.mcpToolName || post?.ok === false || !post) {
    return unknown(predicate + '.effect_verified')
  }

  switch (request.actionId) {
    case 'browser.list_pages': {
      const found = listedPages(post).some(page => page.type === 'page')
      return machineEvidence(verifier, 'browser.list_pages_result_wellformed',
        found ? 'post-state contained a page listing' : 'post-state did not contain a page listing')
    }
    case 'browser.navigate': {
      const url = browserUrl(request.input.url)
      const selected = listedPages(post).filter(page => page.selected === true)
      const navigationFailure = typeof post.text === 'string' && /^Unable to navigate/m.test(post.text)
      const confirmed = !navigationFailure && !!url && selected.length === 1 && browserUrl(selected[0]?.url) === url
      return machineEvidence(verifier, 'browser.selected_page_url_matches',
        confirmed ? 'Fresh selected tab matches the requested URL.' : undefined)
    }
    case 'browser.new_page': {
      const url = browserUrl(request.input.url)
      const createdId = post.createdPageId
      const recordedCreation = (typeof createdId === 'string' || Number.isSafeInteger(createdId)) &&
        listedPages(post).some(page => page.id === createdId && browserUrl(page.url) === url)
      // The pinned new_page handler lists pages only after creating the tab
      // and awaiting its navigation. MCP selects that new tab for subsequent
      // calls even when it is created in the background.
      const selected = listedPages(post).filter(page => page.selected === true)
      const completedListing = post.ok === true &&
        typeof post.text === 'string' && /^## Pages\r?$/m.test(post.text) &&
        selected.length === 1 && browserUrl(selected[0]?.url) === url
      return machineEvidence(verifier, 'browser.new_page_identity_matches',
        url && (recordedCreation || completedListing) ? 'A newly created tab matches the requested URL.' : undefined)
    }
    case 'browser.screenshot':
      return machineEvidence(verifier, 'browser.screenshot_image_returned',
        post.imageReturned === true ? 'The capture result contains an image.' : undefined)
    default:
      return unknown(predicate + '.effect_verified')
  }
}
