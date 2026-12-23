import path from 'node:path';

export const SOFTWARE_VERSION = '1';
export const SOFTWARE_RUNTIME_FILES = Object.freeze(['controller.py', 'launcher.py', 'worker.py', 'native.py', 'accessibility.py', 'applications.py', 'registry.json', 'rpc_proxy.py', 'blender_bootstrap.py', 'guard/sitecustomize.py']);
const schema = (properties = {}, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const modifierNames = ['Ctrl', 'Shift', 'Alt'];
const keyName = /^(?:[A-Z0-9]|F(?:[1-9]|1[0-9]|2[0-4])|Numpad[0-9]|Numpad(?:Add|Subtract|Multiply|Divide|Decimal|Enter)|Enter|Escape|Tab|Backspace|Delete|Insert|Home|End|PageUp|PageDown|ArrowLeft|ArrowUp|ArrowRight|ArrowDown|Space|CapsLock|NumLock|ScrollLock|Pause|PrintScreen|ContextMenu|Minus|Equal|BracketLeft|BracketRight|Backslash|Semicolon|Quote|Backquote|Comma|Period|Slash|Ctrl|Shift|Alt)$/;
const pointerKinds = ['click', 'doubleClick', 'hover', 'wheel'];
const patterns = ['invoke', 'setValue', 'toggle'];
const windowId = { type: 'string', description: 'For input, use a software_snapshot(mode=window) receipt. Model images are read-only and cannot supply window input coordinates. Coordinates are snapshot pixels in the window’s DPI context.' };
export const SOFTWARE_TOOLS = Object.freeze([
  { name: 'software_status', description: 'List this conversation’s background software applications and windows, plus installed Win32 executables discovered through Windows registration and direct Start menu shortcuts. Use software_open with an explicit .exe path for an unlisted app. Windows stay inside Trylo; the real desktop and mouse are not controlled. CAD/SOLIDWORKS API tools use the same owned background instance. A preexisting foreground instance is preserved and cannot be attached.', inputSchema: schema() },
  { name: 'software_open', description: 'Launch an installed .exe in this conversation’s background software workspace. Use a path returned by software_status or an explicit executable path. For Blender or FreeCAD a bridgePort can select a non-default port configured in this instance’s addon. Optional args are passed directly to that executable, without a shell. No main-desktop fallback. Inspect software_snapshot and handle visible startup dialogs. Do not acknowledge authentication/security dialogs without appropriate user authorization.', inputSchema: schema({ path: { type: 'string' }, args: { type: 'array', items: { type: 'string' } }, bridgePort: { type: 'integer', minimum: 1, maximum: 65535 } }, ['path']) },
  { name: 'software_snapshot', description: 'Return a fresh image of the actual background software window. mode=model uses SOLIDWORKS native JPEG export so its 3D model is visible; window capture reports captureDegraded when all methods return a blank frame. Request includeControls for window-scoped accessibility IDs, then use semantic input for dialog controls. Dialogs always use the window view. Inspect the image after operations; successful window-message delivery is not proof the app accepted input.', inputSchema: schema({ windowId, mode: { type: 'string', enum: ['window', 'model'] }, includeControls: { type: 'boolean' } }) },
  { name: 'software_input', description: 'Act inside an owned background software window. Prefer a semantic controlId and supported pattern from software_snapshot(includeControls=true) for buttons, edits and checkboxes. Otherwise click, double-click, drag, hover, scroll or type using the last window snapshot’s pixels and its seq as frameSeq. Keys accept combinations such as Ctrl+Shift+S or Alt+F4. A unique enabled shortcut declared by a standard Win32 window menu can dispatch as window-menu-command. Other posted keyboard messages leave the application’s modifier key state unchanged. Inspect a fresh screenshot to check the action and prefer the existing CAD API tools for modeling. Temporarily unavailable while the user holds control. Never falls back to global input.', inputSchema: schema({ windowId, kind: { type: 'string', enum: [...pointerKinds, 'text', 'key', 'semantic'] }, x: { type: 'number' }, y: { type: 'number' }, frameSeq: { type: 'integer', minimum: 1 }, button: { type: 'string', enum: ['left', 'right', 'middle'] }, delta: { type: 'integer' }, path: { type: 'array', items: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 } }, text: { type: 'string' }, key: { type: 'string' }, modifiers: { type: 'array', items: { type: 'string', enum: modifierNames }, uniqueItems: true }, controlId: { type: 'string' }, pattern: { type: 'string', enum: patterns } }, ['windowId', 'kind']) },
  { name: 'software_view', description: 'Set the owned SOLIDWORKS model to a standard view and fit it. Does not change model geometry. Then use software_snapshot with mode=model to inspect it.', inputSchema: schema({ preset: { type: 'string', enum: ['isometric', 'front', 'top', 'right'] } }, ['preset']) },
  { name: 'software_resize', description: 'Resize an owned background software window. Width and height are positive window pixels, using the same DPI context as its screenshots. Refresh software_snapshot afterward; old screenshot coordinates no longer apply.', inputSchema: schema({ windowId, width: { type: 'integer', minimum: 1 }, height: { type: 'integer', minimum: 1 } }, ['windowId', 'width', 'height']) },
  { name: 'software_close', description: 'Stop this conversation’s background software workspace and its API servers. Owned application windows are asked to close normally before process cleanup. Save documents first. Trylo does not answer save prompts, and unsaved changes may be lost. Does not close other desktop applications.', inputSchema: schema() },
]);
export const SOFTWARE_NAMES = Object.freeze(SOFTWARE_TOOLS.map(tool => tool.name));

export function softwareScope({ projectRoot, conversationId } = {}) {
  if (typeof projectRoot !== 'string' || !path.isAbsolute(projectRoot) || typeof conversationId !== 'string' || !conversationId.trim()) throw new Error('software_workspace_scope_required');
  const root = path.resolve(projectRoot).replaceAll('\\', '/').replace(/\/$/, '');
  return JSON.stringify([process.platform === 'win32' ? root.toLowerCase() : root, conversationId]);
}

export function softwareInput(operation, input = {}) {
  const tool = SOFTWARE_TOOLS.find(tool => tool.name === `software_${operation}`);
  if (!tool || !input || typeof input !== 'object' || Array.isArray(input)) throw new Error('software_invalid_operation');
  const { properties, required } = tool.inputSchema;
  if (Object.keys(input).some(key => !Object.hasOwn(properties, key)) || required.some(key => input[key] === undefined)) throw new Error('software_invalid_arguments');
  for (const [key, value] of Object.entries(input)) {
    const property = properties[key];
    if (property.enum && !property.enum.includes(value)) throw new Error(`software_invalid_${key}`);
    if (property.type === 'boolean' && typeof value !== 'boolean') throw new Error(`software_invalid_${key}`);
    if (property.type === 'string' && (typeof value !== 'string' || (key !== 'text' && !value) || value.includes('\0'))) throw new Error(`software_invalid_${key}`);
    if (['number', 'integer'].includes(property.type) && (!Number.isFinite(value) || (property.type === 'integer' && !Number.isInteger(value)))) throw new Error(`software_invalid_${key}`);
  }
  if (input.kind === 'text' && typeof input.text !== 'string') throw new Error('software_text_required');
  if (input.kind === 'key') {
    const chord = input.key?.split('+') ?? [];
    if (!keyName.test(chord.at(-1) ?? '') || chord.slice(0, -1).some(key => !modifierNames.includes(key)) || new Set(chord).size !== chord.length) throw new Error('software_invalid_key');
  }
  if (pointerKinds.includes(input.kind) && ![input.x, input.y].every(value => Number.isFinite(value) && value >= 0)) throw new Error('software_coordinates_required');
  if (input.frameSeq !== undefined && (!pointerKinds.includes(input.kind) || !Number.isSafeInteger(input.frameSeq) || input.frameSeq < 1)) throw new Error('software_invalid_frameSeq');
  if (input.kind === 'wheel' && (!Number.isInteger(input.delta) || input.delta < -32768 || input.delta > 32767)) throw new Error('software_delta_required');
  if (input.modifiers !== undefined && (!pointerKinds.includes(input.kind) || !Array.isArray(input.modifiers) || input.modifiers.some(value => !modifierNames.includes(value)) || new Set(input.modifiers).size !== input.modifiers.length)) throw new Error('software_invalid_modifiers');
  if (input.kind === 'semantic' && (!/^uia:[a-z0-9]+$/i.test(input.controlId ?? '') || !patterns.includes(input.pattern) || (input.pattern === 'setValue' && typeof input.text !== 'string'))) throw new Error('software_invalid_semantic_action');
  if (operation === 'resize' && (![input.width, input.height].every(value => Number.isInteger(value) && value > 0))) throw new Error('software_invalid_window_size');
  if (operation === 'input' && input.path !== undefined && (!Array.isArray(input.path) || input.path.some(point => !Array.isArray(point) || point.length !== 2 || !point.every(value => Number.isFinite(value) && value >= 0)))) throw new Error('software_invalid_drag_path');
  if (operation === 'open') {
    if (input.bridgePort !== undefined && (input.bridgePort < 1 || input.bridgePort > 65535)) throw new Error('software_invalid_bridge_port');
    if (typeof input.path !== 'string') throw new Error('software_path_required');
    if (input.args !== undefined && (!Array.isArray(input.args) || !input.args.every(value => typeof value === 'string' && !value.includes('\0')))) throw new Error('software_invalid_launch_arguments');
  }
  return { ...input };
}
