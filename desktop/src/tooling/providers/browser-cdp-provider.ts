// Trylo Desktop — Browser CDP provider (WCC-P2-03, spec §16 首批 #1).
//
// Routes app-level browser actions to the PINNED Chrome DevTools MCP
// surface (`mcp__trylo-chrome__*`, 29 tools — manifest + classifier agree).
// Design constraints:
//  - never raw CDP sockets: every action maps to ONE pinned MCP tool call
//    that the existing risk classifier already gates (defense in depth —
//    provider routing does not bypass approval);
//  - no arbitrary script execution exposed through this provider:
//    `evaluate_script` is deliberately NOT in capabilities (§16 禁止项);
//  - actions without a deterministic verification predicate refuse to
//    claim confirmed_success — they return unknown_outcome with an honest
//    detail instead.

import type {
  ActionDescriptor,
  AppIdentity,
  DesktopActionProvider,
  ProviderActionResult,
  ProviderMatch,
  ProviderObservation,
  ProviderObservationRequest,
  ProviderActionRequest,
  ProviderVerificationEvidence,
  ProviderVerificationRequest,
} from './provider-contract'
import { planAction, processImage } from './provider-action-plan'
import { verifyBrowserAction, browserUrl } from './browser-provider-evidence'

export const BROWSER_CDP_PROVIDER_ID = 'browser-cdp'
export const BROWSER_CDP_PROVIDER_VERSION = '1.0.0'
export const CHROME_MCP_SERVER_NAME = 'trylo-chrome'

function cdpTool(tool: string): string {
  return `mcp__${CHROME_MCP_SERVER_NAME}__${tool}`
}

/** The app-level actions v1 routes. Deliberately narrow: navigation and
 *  page lifecycle only. Interaction (click/fill/…) stays with the snapshot-
 *  uid flow the CDP MCP server already defines; routing those through an
 *  app-level provider adds a second targeting vocabulary without a second
 *  capability. */
const NAVIGATE: ActionDescriptor = {
  actionId: 'browser.navigate',
  mcpToolName: cdpTool('navigate_page'),
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: { url: { type: 'string', description: 'http/https URL' } },
    required: ['url'],
  },
  resultSchema: { type: 'object' },
  sideEffect: 'external_communication',
  interactionPolicy: 'background_only',
  retryClass: 'verify_before_retry',
  supportsProgress: false,
  supportsCancellation: false,
  supportsUndo: false,
}

const NEW_PAGE: ActionDescriptor = {
  actionId: 'browser.new_page',
  mcpToolName: cdpTool('new_page'),
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: { url: { type: 'string', description: 'http/https URL' } },
    required: ['url'],
  },
  resultSchema: { type: 'object' },
  sideEffect: 'external_communication',
  interactionPolicy: 'background_only',
  retryClass: 'verify_before_retry',
  supportsProgress: false,
  supportsCancellation: false,
  supportsUndo: false,
}

const LIST_PAGES: ActionDescriptor = {
  actionId: 'browser.list_pages',
  mcpToolName: cdpTool('list_pages'),
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  resultSchema: { type: 'object' },
  sideEffect: 'read',
  interactionPolicy: 'background_only',
  retryClass: 'idempotent',
  supportsProgress: false,
  supportsCancellation: false,
  supportsUndo: false,
}

const SCREENSHOT: ActionDescriptor = {
  actionId: 'browser.screenshot',
  mcpToolName: cdpTool('take_screenshot'),
  // No filePath: in-page capture stays a read; file writes go through the
  // classifier's file-write rules instead.
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  resultSchema: { type: 'object' },
  sideEffect: 'read',
  interactionPolicy: 'background_only',
  retryClass: 'idempotent',
  supportsProgress: false,
  supportsCancellation: false,
  supportsUndo: false,
}

const CAPABILITIES: readonly ActionDescriptor[] = Object.freeze([
  LIST_PAGES,
  NAVIGATE,
  NEW_PAGE,
  SCREENSHOT,
])

const CAPABILITY_BY_ID = new Map(CAPABILITIES.map((c) => [c.actionId, c]))

export class BrowserCdpProvider implements DesktopActionProvider {
  readonly id = BROWSER_CDP_PROVIDER_ID
  readonly version = BROWSER_CDP_PROVIDER_VERSION

  match(target: AppIdentity): ProviderMatch {
    const process = processImage(target)
    if (process === 'chrome') return { confidence: 'exact', reason: 'chrome process identity' }
    if (process === 'msedge' || process === 'chromium') {
      return { confidence: 'likely', reason: 'Chromium-family process identity' }
    }
    if (!process && target.appClass === 'browser') {
      if (target.browser?.vendor === 'chrome') return { confidence: 'exact', reason: 'chrome application identity' }
      return { confidence: 'likely', reason: 'browser application identity' }
    }
    return { confidence: 'no', reason: 'not a browser target' }
  }

  capabilities(): readonly ActionDescriptor[] {
    return CAPABILITIES
  }

  async observe(request: ProviderObservationRequest): Promise<ProviderObservation> {
    const match = this.match(request.identity)
    return {
      providerId: this.id,
      matched: match.confidence !== 'no',
      availableActions: match.confidence === 'no' ? [] : CAPABILITIES,
      warnings: match.confidence === 'likely' ? ['matched on class, not exact vendor'] : [],
    }
  }

  async execute(request: ProviderActionRequest): Promise<ProviderActionResult> {
    return planAction(CAPABILITY_BY_ID.get(request.actionId), request, input => {
      if (input.url !== undefined && !browserUrl(input.url)) return 'url must be http/https without credentials'
      return request.actionId === 'browser.new_page' ? { ...input, background: true } : input
    })
  }

  async verify(request: ProviderVerificationRequest): Promise<ProviderVerificationEvidence> {
    const verifier = `${this.id}@${this.version}`
    return verifyBrowserAction(verifier, CAPABILITY_BY_ID.get(request.actionId), request)
  }
}
