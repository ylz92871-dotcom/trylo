// Trylo Desktop — trylo-embodiment tool risk classification (NWP-14, spec §6).
//
// Seven tools share one offline simulator. Six of them only write beneath the
// workspace control root `.trylo/out/embodiment`; `observe` reads a recorded
// run. The exception is a `sandbox_python` controller (run_simulation, and
// session create/step/fork), which executes caller-written Python. That call
// is never folded into the local-simulation risk class: this classifier
// returns `prompt` with a redacted preview, and the host approval record from
// NWP-07 remains the execution gate. Read-only mode refuses it instead of
// asking, with a declarative-controller alternative.
//
// Path arguments are checked lexically only. A traversal, drive, UNC, NTFS
// ADS or control-character path is denied as ONE failed tool result
// (`failureCode: 'invalid_arguments'`) so the model can correct the call and
// continue in the same turn. Real paths are re-checked (realpath) by
// `path_guard.py` and `manifest.py`; this module never touches the filesystem,
// so the permission path can call it inline.

import type { ApprovalPreview } from '../../approval/approval-preview';
import { inputDigestOf } from '../input-digest';
import type {
  PackageRiskClassifier,
  SafeAudit,
  ToolRiskContext,
  ToolRiskDecision,
} from '../tool-risk-classifier';

/** Mirrors `desktop-services/src/tooling/embodiment/contract.mjs` (schema owner). */
export const EMBODIMENT_SERVER_NAME = 'trylo-embodiment';
export const EMBODIMENT_TOOL_NAMES = [
  'embodiment_compile_world',
  'embodiment_run_simulation',
  'embodiment_observe',
  'embodiment_evaluate',
  'embodiment_session',
  'embodiment_render_media',
  'embodiment_publish_preview',
] as const;
export const SANDBOX_CONTROLLER_KIND = 'sandbox_python';

const TOOL_SET: ReadonlySet<string> = new Set(EMBODIMENT_TOOL_NAMES);
const WORK_ROOT = '.trylo/out';
const RUN_ROOT = '.trylo/out/embodiment';
const PATH_TOOLS: ReadonlySet<string> = new Set([
  'embodiment_compile_world',
  'embodiment_run_simulation',
  'embodiment_session',
]);
const SESSION_SANDBOX_OPERATIONS: ReadonlySet<string> = new Set(['create', 'step', 'fork']);
const SESSION_READ_OPERATIONS: ReadonlySet<string> = new Set(['observe', 'cancel', 'state_digest', 'list']);

const PATH_MESSAGE = (field: string): string =>
  `参数「${field}」必须位于当前工作区内，并使用相对路径；不能包含 ..、盘符、UNC、绝对路径或控制字符。请修正后重试。`;
const MANIFEST_MESSAGE = (field: string, root: string): string =>
  `预览清单中的 ${field} 必须位于工作区 ${root} 受控目录内，且使用正斜杠相对路径。请修正后重试。`;
const SANDBOX_MODULE_MESSAGE =
  'sandbox_python 的 controller.spec.module 必须是指向工作区内 .py 文件的相对路径。请修正后重试。';

type Risk = 'read' | 'workspace-write';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function shortNameOf(toolName: string): string {
  const separator = toolName.lastIndexOf('__');
  return separator >= 0 ? toolName.slice(separator + 2) : toolName;
}

function hasControlCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 32 || code === 127) return true;
  }
  return false;
}

/**
 * Reject only paths that can leave the workspace or cannot name a file. The
 * Python guards own the complete Windows/POSIX rule set; this preflight exists
 * so an obviously hostile argument fails before any process starts.
 */
function lexicalProblem(value: string): string | null {
  if (value.length === 0 || value !== value.trim()) return 'untrimmed';
  if (hasControlCharacter(value)) return 'control';
  if (value.startsWith('~')) return 'home';
  if (/^[/\\]/.test(value)) return 'absolute';
  if (/^[a-zA-Z]:/.test(value)) return 'drive';
  const segments = value.split(/[\\/]+/).filter(segment => segment.length > 0 && segment !== '.');
  if (segments.includes('..')) return 'parent';
  if (segments.some(segment => segment.includes(':'))) return 'ads';
  if (segments.some(segment => segment.endsWith('.') || segment.endsWith(' '))) return 'segment';
  return null;
}

/** Manifest paths are POSIX-relative and start at the documented control root. */
function manifestValueProblem(value: string, root: string): string | null {
  const problem = lexicalProblem(value);
  if (problem) return problem;
  if (value.includes('\\')) return 'backslash';
  if (value.split('/').some(segment => segment.length === 0)) return 'empty-segment';
  if (!value.startsWith(`${root}/`)) return 'outside-root';
  return null;
}

function workspacePathProblem(
  name: string,
  input: Readonly<Record<string, unknown>>,
): { field: string; problem: string } | null {
  if (!PATH_TOOLS.has(name)) return null;

  const mjcfPath = input['mjcf_path'];
  if (typeof mjcfPath === 'string') {
    const problem = lexicalProblem(mjcfPath);
    if (problem) return { field: 'mjcf_path', problem };
  }
  const assetDirs = input['asset_dirs'];
  if (Array.isArray(assetDirs)) {
    for (const dir of assetDirs) {
      if (typeof dir !== 'string') continue;
      const problem = lexicalProblem(dir);
      if (problem) return { field: 'asset_dirs', problem };
    }
  }
  return null;
}

function manifestPathProblem(manifest: unknown): { field: string; problem: string } | null {
  if (!isRecord(manifest)) return null;

  const views = manifest['views'];
  if (Array.isArray(views)) {
    for (const [index, view] of views.entries()) {
      if (!isRecord(view)) continue;
      for (const key of ['path', 'entryHtmlPath'] as const) {
        const value = view[key];
        if (typeof value !== 'string') continue;
        const problem = manifestValueProblem(value, WORK_ROOT);
        if (problem) return { field: `manifest.views[${index}].${key}`, problem };
      }
      const items = view['items'];
      if (!Array.isArray(items)) continue;
      for (const [itemIndex, item] of items.entries()) {
        if (!isRecord(item)) continue;
        const media = item['path'];
        if (typeof media !== 'string') continue;
        const problem = manifestValueProblem(media, RUN_ROOT);
        if (problem) return { field: `manifest.views[${index}].items[${itemIndex}].path`, problem };
      }
    }
  }

  const badge = manifest['truthBadge'];
  if (!isRecord(badge)) return null;
  const receipts = badge['receiptPaths'];
  if (!Array.isArray(receipts)) return null;
  for (const [index, receipt] of receipts.entries()) {
    if (typeof receipt !== 'string') continue;
    const problem = manifestValueProblem(receipt, RUN_ROOT);
    if (problem) return { field: `manifest.truthBadge.receiptPaths[${index}]`, problem };
  }
  return null;
}

function controllerOf(input: Readonly<Record<string, unknown>>): Record<string, unknown> | null {
  const controller = input['controller'];
  return isRecord(controller) ? controller : null;
}

function sandboxRequested(name: string, input: Readonly<Record<string, unknown>>): boolean {
  if (controllerOf(input)?.['kind'] !== SANDBOX_CONTROLLER_KIND) return false;
  if (name === 'embodiment_run_simulation') return true;
  if (name !== 'embodiment_session') return false;
  const operation = input['operation'];
  return typeof operation === 'string' && SESSION_SANDBOX_OPERATIONS.has(operation);
}

function sandboxModuleProblem(
  input: Readonly<Record<string, unknown>>,
): { field: string; problem: string } | null {
  const spec = controllerOf(input)?.['spec'];
  if (!isRecord(spec)) return null;
  const module = spec['module'];
  if (typeof module !== 'string') return null;

  const problem = lexicalProblem(module);
  if (problem) return { field: 'controller.spec.module', problem };
  if (!module.toLowerCase().endsWith('.py')) return { field: 'controller.spec.module', problem: 'not-python' };
  return null;
}

function writesArtifacts(name: string, input: Readonly<Record<string, unknown>>): boolean {
  switch (name) {
    case 'embodiment_observe':
      return false;
    case 'embodiment_evaluate':
    case 'embodiment_publish_preview':
      return input['write'] !== false;
    case 'embodiment_session': {
      const operation = input['operation'];
      return !(typeof operation === 'string' && SESSION_READ_OPERATIONS.has(operation));
    }
    default:
      return true;
  }
}

function zonesOf(fields: readonly string[], zone: string): SafeAudit['pathZones'] {
  return fields.map(field => ({ field, zone }));
}

function denied(
  context: ToolRiskContext,
  reasonCode: string,
  userMessage: string,
  failureCode?: 'invalid_arguments',
  pathZones: SafeAudit['pathZones'] = [],
): ToolRiskDecision {
  return {
    behavior: 'deny',
    reasonCode,
    userMessage,
    ...(failureCode ? { failureCode } : {}),
    audit: {
      at: context.at,
      profileId: context.profileId,
      packageId: context.packageId,
      toolName: context.toolName,
      behavior: 'deny',
      risk: null,
      reasonCode,
      inputDigest: inputDigestOf(context.input),
      pathZones,
    },
  };
}

function sandboxPreview(context: ToolRiskContext): ApprovalPreview {
  const spec = controllerOf(context.input)?.['spec'];
  const module = isRecord(spec) && typeof spec['module'] === 'string' ? spec['module'] : undefined;
  return {
    kind: 'summary',
    title: '执行自定义 Python 控制器',
    actionLabel: shortNameOf(context.toolName),
    ...(module ? { target: module } : {}),
    reason:
      '自定义控制器将在隔离、无网络的 Python 子进程中执行，仅限当前工作区和本次对话；' +
      '宿主签发批准记录后才可运行，可随时撤销。',
  };
}

function classify(context: ToolRiskContext): ToolRiskDecision {
  const name = shortNameOf(context.toolName);
  if (!TOOL_SET.has(name)) {
    return denied(context, 'unknown_tool', '该工具不属于 trylo-embodiment 固定的 7 个工具。');
  }

  const workspaceProblem = workspacePathProblem(name, context.input);
  if (workspaceProblem) {
    return denied(
      context,
      'embodiment_path_outside_workspace',
      PATH_MESSAGE(workspaceProblem.field),
      'invalid_arguments',
      zonesOf([workspaceProblem.field], 'outside'),
    );
  }

  if (name === 'embodiment_publish_preview') {
    const manifestProblem = manifestPathProblem(context.input['manifest']);
    if (manifestProblem) {
      return denied(
        context,
        'embodiment_manifest_path_outside_workspace',
        MANIFEST_MESSAGE(manifestProblem.field, WORK_ROOT),
        'invalid_arguments',
        zonesOf([manifestProblem.field], 'outside'),
      );
    }
  }

  if (sandboxRequested(name, context.input)) {
    const moduleProblem = sandboxModuleProblem(context.input);
    if (moduleProblem) {
      return denied(
        context,
        'embodiment_sandbox_module_invalid',
        SANDBOX_MODULE_MESSAGE,
        'invalid_arguments',
        zonesOf([moduleProblem.field], 'outside'),
      );
    }
    if (context.permissionLevel === 'read_only') {
      return denied(
        context,
        'embodiment_sandbox_python_read_only',
        '当前对话为只读模式，不能执行自定义 Python 控制器。' +
          '可改用 trajectory / pd_law / state_machine 等声明式控制器继续。',
      );
    }
    const sandboxSpec = controllerOf(context.input)?.['spec'];
    const audit: SafeAudit = {
      at: context.at,
      profileId: context.profileId,
      packageId: context.packageId,
      toolName: context.toolName,
      behavior: 'prompt',
      risk: 'sensitive',
      reasonCode: 'embodiment_sandbox_python_approval',
      inputDigest: inputDigestOf(context.input),
      pathZones: isRecord(sandboxSpec) && typeof sandboxSpec['module'] === 'string'
        ? zonesOf(['controller.spec.module'], 'workspace')
        : [],
    };
    return {
      behavior: 'prompt',
      risk: 'sensitive',
      reasonCode: 'embodiment_sandbox_python_approval',
      preview: sandboxPreview(context),
      audit,
    };
  }

  const risk: Risk = writesArtifacts(name, context.input) ? 'workspace-write' : 'read';
  const reasonCode =
    risk === 'read' ? 'embodiment_local_simulation_read' : 'embodiment_local_simulation_write';
  const audit: SafeAudit = {
    at: context.at,
    profileId: context.profileId,
    packageId: context.packageId,
    toolName: context.toolName,
    behavior: 'auto_allow',
    risk,
    reasonCode,
    inputDigest: inputDigestOf(context.input),
    pathZones: PATH_TOOLS.has(name)
      ? zonesOf(
          ['mjcf_path', 'asset_dirs'].filter(field => context.input[field] !== undefined),
          'workspace',
        )
      : [],
  };
  return { behavior: 'auto_allow', risk, reasonCode, audit };
}

/**
 * Local simulation is a workspace effect, not an external one. The shared
 * `resolveCodeToolPolicy` remains the mode owner: ask prompts workspace writes,
 * read-only denies them, unrestricted lifts them. `sandbox_python` is the only
 * class this package itself escalates to an approval.
 *
 * Desktop must register this instance in its `riskClassifier` list. Until it
 * does, embodiment calls are unmanaged and every call asks for confirmation;
 * the MCP host approval record still gates sandbox execution.
 */
export const embodimentClassifier: PackageRiskClassifier = {
  id: 'embodiment',
  serverName: EMBODIMENT_SERVER_NAME,
  requiresActiveProfile: true,
  expectedTools: EMBODIMENT_TOOL_NAMES.map(name => `mcp__${EMBODIMENT_SERVER_NAME}__${name}`),
  classify,
};
