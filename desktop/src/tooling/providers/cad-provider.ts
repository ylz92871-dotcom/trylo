import { AUTOCAD_MCP_MANIFEST } from '../../../../desktop-services/src/tooling/manifests/autocad-mcp.mjs'
import { BLENDER_MCP_MANIFEST } from '../../../../desktop-services/src/tooling/manifests/blender-mcp.mjs'
import { FREECAD_MCP_MANIFEST } from '../../../../desktop-services/src/tooling/manifests/freecad-mcp.mjs'
import { JLCEDA_MCP_MANIFEST } from '../../../../desktop-services/src/tooling/manifests/jlceda-mcp.mjs'
import { KICAD_MCP_MANIFEST } from '../../../../desktop-services/src/tooling/manifests/kicad-mcp.mjs'
import { SOLIDWORKS_MCP_MANIFEST } from '../../../../desktop-services/src/tooling/manifests/solidworks-mcp.mjs'
import type {
  ActionDescriptor, AppIdentity, DesktopActionProvider, ProviderActionRequest, ProviderObservationRequest, ProviderVerificationRequest,
} from './provider-contract'
import type { JsonSchemaLike } from './provider-json-schema'
import { describeAction, machineEvidence, planAction, processImage } from './provider-action-plan'

interface CadApplication {
  readonly name: string
  readonly images: readonly [string, ...string[]]
  readonly actions: readonly ActionDescriptor[]
}

function app(
  name: string, images: CadApplication['images'],
  manifest: { mcp: { serverName: string; expectedTools: readonly string[] } },
  actions: readonly [action: string, tool: string, sideEffect: 'read' | 'write', properties?: JsonSchemaLike['properties']][],
): CadApplication {
  return {
    name, images,
    actions: Object.freeze(actions.map(([id, tool, sideEffect, properties]) => {
      if (!manifest.mcp.expectedTools.includes(tool)) throw new Error('CAD provider tool is absent from the pinned manifest: ' + tool)
      return describeAction('cad.' + id, 'mcp__' + manifest.mcp.serverName + '__' + tool, sideEffect, properties)
    })),
  }
}

const coordinate = { type: 'number' } as const

const APPLICATIONS = Object.freeze([
  app('AutoCAD', ['acad', 'acadlt', 'autocad'], AUTOCAD_MCP_MANIFEST, [
    ['autocad.drawing_info', 'drawing_info', 'read'],
    ['autocad.new_drawing', 'drawing_new', 'write'],
    ['autocad.create_line', 'entity_create_line', 'write', { x1: coordinate, y1: coordinate, x2: coordinate, y2: coordinate }],
  ]),
  app('SolidWorks', ['sldworks', 'solidworks'], SOLIDWORKS_MCP_MANIFEST, [
    ['solidworks.health', 'solidworks_health_check', 'read'],
  ]),
  app('Blender', ['blender'], BLENDER_MCP_MANIFEST, [
    ['blender.scene_info', 'get_scene_info', 'read', { user_prompt: { type: 'string' } }],
  ]),
  app('FreeCAD', ['freecad'], FREECAD_MCP_MANIFEST, [
    ['freecad.list_documents', 'list_documents', 'read'],
  ]),
  app('KiCad', ['kicad', 'pcbnew', 'eeschema'], KICAD_MCP_MANIFEST, [
    ['kicad.board_info', 'get_board_info', 'read'],
  ]),
  app('JLCEDA', ['jlceda', 'easyeda', 'easyeda pro', 'lceda', 'lceda-pro', '嘉立创eda', '嘉立创eda专业版'], JLCEDA_MCP_MANIFEST, [
    ['jlceda.board_info', 'pcb_get_board_info', 'read'],
  ]),
])

const ACTIONS = Object.freeze(APPLICATIONS.flatMap(application => application.actions))

function applicationFor(identity: AppIdentity): CadApplication | undefined {
  const image = processImage(identity)
  if (image) return APPLICATIONS.find(application => application.images.includes(image))
  const segments = (identity.windowTitle ?? '').split(/\s[-–—|]\s/).map(value => value.trim().toLowerCase())
  return APPLICATIONS.find(application => segments.some(title =>
    title === application.name.toLowerCase() || application.images.includes(title) ||
    title.startsWith(application.name.toLowerCase() + ' '),
  ))
}

export function cadIdentityForTool(tool: string): AppIdentity | undefined {
  const application = APPLICATIONS.find(item => item.actions.some(action => action.mcpToolName === tool))
  // A tool result gives its backend family, not a native process receipt.
  return application ? { appClass: 'cad', windowTitle: application.name } : undefined
}

export class CadProvider implements DesktopActionProvider {
  readonly id = 'cad'
  readonly version = '1.0.0'

  match(target: AppIdentity) {
    const application = applicationFor(target)
    if (!application) return { confidence: 'no', reason: 'No supported CAD application identity' } as const
    return processImage(target)
      ? { confidence: 'exact', reason: application.name + ' process identity' } as const
      : { confidence: 'likely', reason: application.name + ' window or backend identity' } as const
  }

  capabilities(target?: AppIdentity) {
    return target ? applicationFor(target)?.actions ?? [] : ACTIONS
  }

  async observe(request: ProviderObservationRequest) {
    const match = this.match(request.identity)
    return {
      providerId: this.id, matched: match.confidence !== 'no',
      availableActions: this.capabilities(request.identity),
      warnings: match.confidence === 'likely' ? ['CAD identity has no process binding.'] : [],
    }
  }

  async execute(request: ProviderActionRequest, target?: AppIdentity) {
    const actions = target ? this.capabilities(target) : []
    return planAction(actions.find(action => action.actionId === request.actionId), request)
  }

  async verify(request: ProviderVerificationRequest) {
    const descriptor = ACTIONS.find(action => action.actionId === request.actionId && action.mcpToolName === request.mcpToolName)
    // Transport success alone does not prove geometry or a document change.
    return machineEvidence(`${this.id}@${this.version}`, descriptor ? 'cad.target_readback' : 'cad.action_binding')
  }
}
