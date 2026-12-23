import { OFFICECLI_TOOL_NAME, tokenizeOfficecliCommand } from '../classifiers/officecli-classifier'
import type {
  AppIdentity, DesktopActionProvider, ProviderActionRequest, ProviderObservationRequest, ProviderVerificationRequest,
} from './provider-contract'
import { describeAction, machineEvidence, planAction, processImage } from './provider-action-plan'
import type { JsonSchemaLike } from './provider-json-schema'

const IMAGES = new Set(['winword', 'excel', 'powerpnt', 'wps', 'et', 'wpp'])
const FIELD: JsonSchemaLike = { type: 'string', maxLength: 2048 }
const DOCUMENT = { ...FIELD, pattern: '^(?!-)[^\\x00-\\x1f]+\\.(?:[dD][oO][cC][xX]|[xX][lL][sS][xX]|[pP][pP][tT][xX])$' }
const SELECTOR = { ...FIELD, pattern: '^/[^\\x00-\\x1f\\x7f]*$' }
const READ = describeAction('office.read_structure', OFFICECLI_TOOL_NAME, 'read', { file: DOCUMENT, selector: SELECTOR })
const WRITE = describeAction('office.set_text', OFFICECLI_TOOL_NAME, 'write', { file: DOCUMENT, selector: SELECTOR, text: { type: 'string', maxLength: 24_000 } })
const ACTIONS = Object.freeze([READ, WRITE])
const TEXT_ESCAPES: Readonly<Record<string, string>> = { '\\': '\\', n: '\n', r: '\r', t: '\t', v: '\v' }

/** Only recognize the two argument shapes this provider itself can build. */
export function officeActionFromInput(input: Readonly<Record<string, unknown>>): string | undefined {
  const raw = input.command
  const argv = typeof raw === 'string' ? tokenizeOfficecliCommand(raw) : raw
  if (!Array.isArray(argv)) return undefined
  const [verb, file, selector] = argv
  const spreadsheet = typeof file === 'string' && /\.xlsx$/i.test(file)
  const textIndex = spreadsheet ? 6 : 4
  const value = argv[textIndex]
  const safeWrite = verb === 'set' && argv.length === textIndex + 1 && argv[3] === '--prop' &&
    (!spreadsheet || (argv[4] === 'type=string' && argv[5] === '--prop')) &&
    typeof value === 'string' && value.startsWith('text=')
  const action = verb === 'get' && argv.length === 3 ? READ : safeWrite ? WRITE : undefined
  if (!action) return undefined
  const text = typeof value === 'string' ? value.slice(5).replace(/\\([\\nrtv])/g, (_, code: string) =>
    TEXT_ESCAPES[code] ?? code) : undefined
  const literal = spreadsheet && text?.startsWith("'") && text.length > 1 ? text.slice(1) : text
  const args = action === READ ? { file, selector } : { file, selector, text: literal }
  const plan = planAction(action, { actionId: action.actionId, input: args, interactionPolicy: 'background_only' })
  return plan.effect === 'unknown_outcome' ? action.actionId : undefined
}

export class OfficeProvider implements DesktopActionProvider {
  readonly id = 'office'
  readonly version = '1.0.0'

  match(identity: AppIdentity) {
    const image = processImage(identity)
    if (IMAGES.has(image)) return { confidence: 'exact', reason: 'Office process identity' } as const
    if (!image && (identity.appClass === 'office' ||
        /(?:^|\s[-–—|]\s)(?:Microsoft )?(?:Word|Excel|PowerPoint|WPS(?: Office)?)(?:\s[-–—|]\s|$)/i.test(identity.windowTitle ?? ''))) {
      return { confidence: 'likely', reason: 'Office window or application class' } as const
    }
    return { confidence: 'no', reason: 'Office identity unavailable' } as const
  }

  capabilities() { return ACTIONS }

  async observe(request: ProviderObservationRequest) {
    const { confidence } = this.match(request.identity)
    return { providerId: this.id, matched: confidence !== 'no', availableActions: confidence === 'no' ? [] : ACTIONS,
      warnings: confidence === 'likely' ? ['Office identity has no process binding.'] : [] }
  }

  async execute(request: ProviderActionRequest) {
    const action = ACTIONS.find(item => item.actionId === request.actionId)
    return planAction(action, request, input => {
      const { file, selector, text } = input
      if (action === READ) return { command: ['get', file, selector] }
      // Excel auto-detects '=' as a formula even for its text property.
      // Explicit string storage preserves literal text and its permissions.
      const spreadsheet = /\.xlsx$/i.test(String(file))
      const type = spreadsheet ? ['--prop', 'type=string'] : []
      // OfficeCLI resolves C escapes for text props. Excel also consumes one
      // leading apostrophe as its force-text marker, even with type=string.
      const protectedText = String(text).replace(/\\/g, '\\\\')
      const literal = spreadsheet && protectedText.startsWith("'") && protectedText.length > 1
        ? "'" + protectedText : protectedText
      return { command: ['set', file, selector, ...type, '--prop', 'text=' + literal] }
    })
  }

  async verify(_request: ProviderVerificationRequest) {
    // Generic OfficeCLI output provides neither a target-bound read-back nor
    // stable typed evidence for a document mutation.
    return machineEvidence(`${this.id}@${this.version}`, 'office.document_readback')
  }
}
