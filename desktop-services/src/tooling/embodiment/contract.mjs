// Single source for Trylo's embodied tool surface: seven tool schemas, the
// argument validator the MCP adapter and tests share, and the capability
// metadata every surface reads (catalog export, Profile health, Desktop).
//
// Boundary: this module owns protocol shape only. Physical semantics (MuJoCo
// compile, controller specs, evaluator leaves, manifest view rules) stay with
// their Python owners under `toolchain/embodiment`; duplicating them here would
// create a second contract that silently drifts.
//
// Naming quirk: public arguments are snake_case. `record` is translated to the
// runner's native keys (`jointState`, `sampleHz`) by the MCP adapter so the
// agent never sees two vocabularies.

import path from 'node:path';

export const EMBODIMENT_ID = 'embodiment';
export const EMBODIMENT_SERVER_NAME = 'trylo-embodiment';
export const EMBODIMENT_DISPLAY_NAME = '通用具身仿真';
export const EMBODIMENT_VERSION = '1';

/** The one controller kind that executes caller Python; everything else is declarative. */
export const SANDBOX_CONTROLLER_KIND = 'sandbox_python';
export const CONTROLLER_KINDS = Object.freeze(['passive', 'trajectory', 'pd_law', 'state_machine', SANDBOX_CONTROLLER_KIND]);
export const SESSION_OPERATIONS = Object.freeze(['create', 'step', 'observe', 'perturb', 'fork', 'close', 'cancel', 'state_digest', 'list']);
export const RENDER_OVERLAYS = Object.freeze(['none', 'contacts']);
export const RENDER_FORMATS = Object.freeze(['jpeg', 'png']);
export const PREVIEW_LAYOUTS = Object.freeze(['single', 'stage-plus-inspector', 'split-compare', 'tabs']);
export const PREVIEW_VIEW_KINDS = Object.freeze(['universal-3d', 'rendered-media', 'telemetry-lab', 'iteration-diff', 'cad-model', 'custom-web']);
export const OBSERVE_MAX_POINTS = 512;
export const OBSERVE_MAX_INLINE_IMAGES = 8;
export const OBSERVE_MIN_INLINE_BYTES = 16 * 1024;
export const OBSERVE_MAX_INLINE_BYTES = 512 * 1024;

/** Media and artifacts this tool set owns inside the user's workspace. */
export const EMBODIMENT_OUT_ROOT = '.trylo/out/embodiment';

/**
 * One normalisation for the approval path and every scope comparison. The
 * writer and the readers of an approval record must agree byte for byte, or a
 * record that looks approved on Windows would never verify.
 */
export function normalizeRoot(projectRoot) {
  const resolved = path.resolve(String(projectRoot ?? '')).replaceAll('\\', '/');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

const IDENTIFIER = '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$';
const vector = (length) => ({ type: 'array', items: { type: 'number' }, minItems: length, maxItems: length });
const scalarList = { type: 'array', items: { type: 'number' }, maxItems: 4096 };
const window = { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 };
const identifier = { type: 'string', minLength: 1, maxLength: 128, pattern: IDENTIFIER };
// Platform text fields have no length limit; only emptiness is a protocol error.
const text = { type: 'string', minLength: 1 };

const overrides = {
  type: 'object', additionalProperties: false,
  properties: {
    gravity: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 },
    timestep_s: { type: 'number' },
    body_mass_scale: { type: 'object', additionalProperties: { type: 'number' } },
    geom_friction_scale: { type: 'object', additionalProperties: { type: 'number' } },
  },
};

const controller = {
  type: 'object', additionalProperties: false, required: ['kind'],
  properties: {
    kind: { type: 'string', enum: [...CONTROLLER_KINDS] },
    // Each controller owns its own spec keys; the platform controller module
    // rejects anything it does not understand with a typed code.
    spec: { type: 'object', additionalProperties: true },
  },
};

const perturbation = {
  type: 'object', additionalProperties: false, required: ['t_s', 'duration_s', 'body'],
  properties: {
    t_s: { type: 'number' },
    duration_s: { type: 'number' },
    body: { anyOf: [text, { type: 'integer' }] },
    force_n: vector(3),
    torque_nm: vector(3),
  },
};

const initial_state = {
  type: 'object', additionalProperties: false, minProperties: 1,
  properties: { qpos: scalarList, qvel: scalarList, ctrl: scalarList },
};

const run_record = {
  type: 'object', additionalProperties: false,
  properties: {
    contacts: { type: 'boolean' },
    joint_state: { type: 'boolean' },
    sample_hz: { type: 'number' },
    // Declared as an intent only; the runner records it as a limitation instead
    // of pretending to serve rendering.
    render_keyframes: { type: 'object', additionalProperties: true },
  },
};

const camera = {
  anyOf: [
    { type: 'string', minLength: 1 },
    {
      type: 'object', additionalProperties: false, required: ['mode'],
      properties: {
        mode: { type: 'string', enum: ['named', 'auto_overview', 'follow_body', 'contact_focus'] },
        name: text, body: text,
        azimuth: { type: 'number' }, elevation: { type: 'number' }, distance: { type: 'number' },
      },
    },
  ],
};

const render_request = {
  type: 'object', additionalProperties: false,
  properties: {
    mode: { type: 'string', enum: ['keyframes', 'filmstrip', 'video'] },
    times_s: { type: 'array', items: { type: 'number' }, maxItems: 2048 },
    window,
    failure_window: { type: 'boolean' },
    every_n: { type: 'integer', minimum: 1 },
    max_frames: { type: 'integer', minimum: 1, maximum: 2048 },
    cameras: { anyOf: [camera, { type: 'array', items: camera, minItems: 1, maxItems: 8 }] },
    width: { type: 'integer', minimum: 64, maximum: 4096 },
    height: { type: 'integer', minimum: 64, maximum: 4096 },
    overlay: { type: 'string', enum: [...RENDER_OVERLAYS] },
    depth: { type: 'boolean' },
    format: { type: 'string', enum: [...RENDER_FORMATS] },
    quality: { type: 'integer', minimum: 1, maximum: 100 },
    max_image_bytes: { type: 'integer', minimum: 16384 },
    video: {
      type: 'object', additionalProperties: false,
      properties: { fps: { type: 'number' }, max_frames: { type: 'integer', minimum: 1, maximum: 4096 } },
    },
  },
};

// Session observation renders exactly one frame per camera at the live state.
const session_render = {
  type: 'object', additionalProperties: false,
  properties: {
    cameras: { anyOf: [camera, { type: 'array', items: camera, minItems: 1, maxItems: 8 }] },
    overlays: { type: 'array', items: { type: 'string', enum: [...RENDER_OVERLAYS] }, maxItems: 1 },
    width: { type: 'integer', minimum: 64, maximum: 4096 },
    height: { type: 'integer', minimum: 64, maximum: 4096 },
    depth: { type: 'boolean' },
    format: { type: 'string', enum: [...RENDER_FORMATS] },
    quality: { type: 'integer', minimum: 1, maximum: 100 },
    maxBytes: { type: 'integer', minimum: 16384 },
    inline: { type: 'boolean' },
  },
};

const channel_selection = {
  anyOf: [
    { type: 'string', minLength: 1 },
    {
      type: 'object', additionalProperties: false,
      minProperties: 1,
      properties: { name: text, channel: text, window, max_points: { type: 'integer', minimum: 1, maximum: OBSERVE_MAX_POINTS } },
    },
  ],
};

const observe_query = {
  type: 'object', additionalProperties: false,
  properties: {
    channels: { anyOf: [{ type: 'string', minLength: 1 }, { type: 'array', items: channel_selection, maxItems: 24 }] },
    window,
    max_points: { type: 'integer', minimum: 1, maximum: OBSERVE_MAX_POINTS },
    contacts: {
      anyOf: [
        { type: 'boolean' },
        {
          type: 'object', additionalProperties: false,
          properties: {
            bodies: { anyOf: [text, { type: 'array', items: text, maxItems: 32 }] },
            window,
            max_events: { type: 'integer', minimum: 1, maximum: 64 },
            segments: { type: 'boolean' },
          },
        },
      ],
    },
    render: render_request,
    inline_images: { type: 'integer', minimum: 0, maximum: OBSERVE_MAX_INLINE_IMAGES },
    inline_max_bytes: { type: 'integer', minimum: OBSERVE_MIN_INLINE_BYTES, maximum: OBSERVE_MAX_INLINE_BYTES },
  },
};

const media_item = {
  type: 'object', additionalProperties: false, required: ['path', 'label'],
  properties: {
    path: text, label: text, tStartS: { type: 'number' }, tEndS: { type: 'number' }, camera: text,
  },
};

const chart_series = {
  type: 'object', additionalProperties: false, required: ['channel', 'label'],
  properties: { channel: text, label: text, unit: text, role: { type: 'string', enum: ['measured', 'command', 'effort', 'threshold'] } },
};

// Every view kind shares one envelope; `manifest.py` enforces the per-kind
// required keys and rejects unknown ones, so the MCP bounds the shape only.
const preview_view = {
  type: 'object', additionalProperties: false,
  required: ['kind', 'id', 'title'],
  properties: {
    kind: { type: 'string', enum: [...PREVIEW_VIEW_KINDS] },
    id: identifier, title: text,
    runId: identifier, compareRunId: identifier,
    camera: { type: 'object', additionalProperties: false, required: ['mode'], properties: { mode: { type: 'string', enum: ['auto', 'named', 'follow'] }, name: text, followBody: text } },
    overlays: { type: 'array', items: { type: 'string', enum: ['contacts', 'trails', 'axes', 'collision-geoms', 'tendons'] }, maxItems: 5 },
    trailTargets: { type: 'array', items: text, maxItems: 64 },
    mediaKind: { type: 'string', enum: ['video', 'filmstrip', 'image-grid'] },
    items: { type: 'array', items: media_item, maxItems: 64 },
    charts: {
      type: 'array', maxItems: 16,
      items: {
        type: 'object', additionalProperties: false, required: ['id', 'type', 'series'],
        properties: {
          id: identifier, type: { type: 'string', enum: ['timeseries', 'phase-plane', 'contact-timeline', 'bar-summary'] },
          xChannel: text, series: { type: 'array', items: chart_series, minItems: 1, maxItems: 16 },
        },
      },
    },
    runIds: { type: 'array', items: identifier, maxItems: 16 },
    summaryRows: { type: 'array', items: { type: 'object', additionalProperties: true }, maxItems: 64 },
    path: text,
    entryHtmlPath: text,
    boundRunIds: { type: 'array', items: identifier, maxItems: 16 },
  },
};

const preview_manifest = {
  type: 'object', additionalProperties: false,
  required: ['schema', 'previewId', 'title', 'layout', 'primaryViewId', 'views', 'truthBadge'],
  properties: {
    schema: { type: 'string', enum: ['trylo-embodiment-preview/1'] },
    previewId: identifier,
    title: text,
    subtitle: text,
    domainTag: text,
    primaryRunId: identifier,
    layout: { type: 'string', enum: [...PREVIEW_LAYOUTS] },
    primaryViewId: identifier,
    views: { type: 'array', items: preview_view, minItems: 1, maxItems: 12 },
    bookmarks: { type: 'array', items: { type: 'object', additionalProperties: true }, maxItems: 32 },
    truthBadge: {
      type: 'object', additionalProperties: false,
      required: ['hasSimulatedEvidence', 'hasCustomArtifacts', 'receiptPaths'],
      properties: {
        hasSimulatedEvidence: { type: 'boolean' },
        hasCustomArtifacts: { type: 'boolean' },
        verdict: { type: 'string', enum: ['pass', 'fail', 'unknown'] },
        receiptPaths: { type: 'array', items: text, maxItems: 16 },
      },
    },
  },
};

/** The seven tools. Descriptions state the truth level and the next step. */
export const EMBODIMENT_TOOLS = Object.freeze([
  {
    name: 'embodiment_compile_world',
    description: 'Compile one MuJoCo world (MJCF) into the scene contract this conversation reuses: bodies, joints, actuators, sensors and meshes. Pass exactly one of mjcf_path (workspace-relative) or mjcf_xml. Everything is simulated on CPU in this workspace: no network, no real hardware. Compile before running so malformed models fail early with a typed code.',
    inputSchema: {
      type: 'object', additionalProperties: false, minProperties: 1,
      properties: {
        mjcf_path: { type: 'string', minLength: 1 },
        mjcf_xml: { type: 'string', minLength: 1 },
        asset_dirs: { type: 'array', items: { type: 'string', minLength: 1 }, maxItems: 16 },
        overrides,
      },
    },
  },
  {
    name: 'embodiment_run_simulation',
    description: 'Step a world for duration_s and record a replay plus a sealed receipt (truthLevel=simulated). Returns run_id, status, divergence, frame count, digests and the controller payload. Use embodiment_observe next to read channels and to get rendered images, then embodiment_evaluate to judge the outcome. Cancelling the request stops the worker; a diverged run still returns its artifacts.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['duration_s'],
      anyOf: [
        { required: ['mjcf_path'] },
        { required: ['mjcf_xml'] },
      ],
      properties: {
        mjcf_path: { type: 'string', minLength: 1 },
        mjcf_xml: { type: 'string', minLength: 1 },
        asset_dirs: { type: 'array', items: { type: 'string', minLength: 1 }, maxItems: 16 },
        overrides,
        duration_s: { type: 'number' },
        sample_hz: { type: 'number' },
        keyframe: { anyOf: [text, { type: 'integer' }] },
        initial_state,
        controller,
        parent_run_id: identifier,
        perturbations: { type: 'array', items: perturbation, maxItems: 32 },
        record: run_record,
      },
    },
  },
  {
    name: 'embodiment_observe',
    description: 'Read a recorded run: slice channels (qpos/qvel/ctrl/sensor/actuator/tendon/contact patterns) into bounded windows, summarise contact segments, and optionally render frames. Rendered frames come back as native MCP image blocks, so you can look at the actual simulated state instead of guessing. Bounded answers declare every cap and truncation; pass inline_images=0 for numbers only.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['run_id'],
      properties: { run_id: identifier, query: observe_query, failure_window: { type: 'boolean' } },
    },
  },
  {
    name: 'embodiment_evaluate',
    description: 'Judge one run against an objective tree and return pass/fail/unknown per assertion plus robustness. write=true persists evaluation.json beside the artifacts only when the receipt verifies; an unverifiable receipt is reported as unknown, never written. Leaf semantics (assertion kinds, tolerances) belong to the platform evaluator, so an unknown kind is a typed refusal rather than a guess.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['run_id', 'objective'],
      properties: {
        run_id: identifier,
        // Leaf contract belongs to evaluator.py; the MCP enforces the node
        // selector (all|any|kind) and bounds only.
        objective: { type: 'object', additionalProperties: true },
        write: { type: 'boolean' },
      },
    },
  },
  {
    name: 'embodiment_session',
    description: 'Drive one live session: create, step, observe, perturb, fork, close, cancel, state_digest, list. Observation returns the live numeric state and, on request, native image blocks. step accepts a controller spec, a control vector or "hold"; controllers persist until replaced. Sessions stay in memory in this MCP process, so fork before a risky intervention and close when finished (finalize_run=true seals the session replay).',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['operation'],
      properties: {
        operation: { type: 'string', enum: [...SESSION_OPERATIONS] },
        session_id: identifier,
        // create
        mjcf_path: { type: 'string', minLength: 1 },
        mjcf_xml: { type: 'string', minLength: 1 },
        asset_dirs: { type: 'array', items: { type: 'string', minLength: 1 }, maxItems: 16 },
        overrides,
        keyframe: { anyOf: [text, { type: 'integer' }] },
        sample_hz: { type: 'number' },
        record_trace: { type: 'boolean' },
        controller,
        contact_limit: { type: 'integer', minimum: 1, maximum: 64 },
        joint_state: { type: 'boolean' },
        // step
        duration_s: { type: 'number' },
        ctrl: scalarList,
        // observe
        channels: { anyOf: [{ type: 'string', minLength: 1 }, { type: 'array', items: channel_selection, maxItems: 24 }] },
        render: session_render,
        // perturb
        body: { anyOf: [text, { type: 'integer' }] },
        force_n: vector(3),
        torque_nm: vector(3),
        // fork / close
        new_session_id: identifier,
        run_id: identifier,
        finalize_run: { type: 'boolean' },
      },
    },
  },
  {
    name: 'embodiment_render_media',
    description: 'Render a recorded replay into stills, a filmstrip or a video sequence and report every media path with its digest, camera and time window. Rendering is offline CPU rasterisation of recorded frames: it can show what the simulation recorded, never a frame the physics did not produce. Degradations (missing GPU/EGL, depth budget) are returned as data, not silent fallbacks.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['run_id'],
      properties: { run_id: identifier, request: render_request },
    },
  },
  {
    name: 'embodiment_publish_preview',
    description: 'Validate a PresentationManifest v1, verify the receipts every view references, lock the truth badge and write .trylo/out/embodiment/previews/<previewId>.json for the Desktop preview. A hand-written page can never be promoted to "simulated": the badge is derived from verified receipts. Paths are confined to the workspace control root.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['manifest'],
      properties: { manifest: preview_manifest, write: { type: 'boolean' } },
    },
  },
]);

export const EMBODIMENT_NAMES = Object.freeze(EMBODIMENT_TOOLS.map(tool => tool.name));

/** Capability metadata consumed by the catalog, Profile health and Desktop. */
export const EMBODIMENT_CAPABILITIES = Object.freeze({
  engine: 'mujoco',
  truthLevel: 'simulated',
  observation: Object.freeze({
    transport: 'mcp-image-content',
    mimeTypes: Object.freeze(['image/jpeg', 'image/png']),
    defaultInlineImages: 4,
    maxInlineImages: OBSERVE_MAX_INLINE_IMAGES,
  }),
  controllers: CONTROLLER_KINDS,
  sandboxExecution: Object.freeze({
    controllerKind: SANDBOX_CONTROLLER_KIND,
    gate: 'host-approval',
    refusalCode: 'embodiment_sandbox_python_not_authorized',
  }),
  outRoot: EMBODIMENT_OUT_ROOT,
  previewSchema: 'trylo-embodiment-preview/1',
});

export const EMBODIMENT = Object.freeze({
  id: EMBODIMENT_ID,
  serverName: EMBODIMENT_SERVER_NAME,
  displayName: EMBODIMENT_DISPLAY_NAME,
  version: EMBODIMENT_VERSION,
  expectedTools: EMBODIMENT_NAMES,
  capabilities: EMBODIMENT_CAPABILITIES,
});

/** Per-operation argument table; one owner for what each session call accepts. */
const SESSION_FIELDS = Object.freeze({
  create: { required: [], allowed: ['mjcf_path', 'mjcf_xml', 'asset_dirs', 'overrides', 'keyframe', 'sample_hz', 'record_trace', 'controller', 'contact_limit', 'joint_state'] },
  step: { required: ['session_id'], allowed: ['session_id', 'duration_s', 'ctrl', 'controller'] },
  observe: { required: ['session_id'], allowed: ['session_id', 'channels', 'render'] },
  perturb: { required: ['session_id', 'body', 'duration_s'], allowed: ['session_id', 'body', 'force_n', 'torque_nm', 'duration_s'] },
  fork: { required: ['session_id'], allowed: ['session_id', 'controller', 'new_session_id', 'run_id'] },
  close: { required: ['session_id'], allowed: ['session_id', 'finalize_run'] },
  cancel: { required: ['session_id'], allowed: ['session_id'] },
  state_digest: { required: ['session_id'], allowed: ['session_id'] },
  list: { required: [], allowed: [] },
});

function invalid(where, reason) {
  const error = new Error(`embodiment_invalid_arguments: ${where} ${reason}`);
  error.code = 'embodiment_invalid_arguments';
  throw error;
}

const isPlainObject = value => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Validate one JSON value against this module's schema subset.
 *
 * Supported keywords: type, enum, anyOf, properties, required, additionalProperties,
 * items, minItems, maxItems, minProperties, minimum, maximum, minLength, maxLength, pattern.
 * `anyOf` uses a failed branch as a predicate result; the terminal outcome is
 * always one typed `embodiment_invalid_arguments` error, never a swallowed one.
 */
/** All keyword checks except `anyOf`, which is evaluated by the caller. */
function checkKeywords(schema, value, where) {
  if (schema.enum && !schema.enum.includes(value)) invalid(where, `must be one of ${schema.enum.join('|')}`);

  // Keyword-only fragments (`{ required: [...] }`) carry no `type`; they apply
  // their keywords and leave other shapes to the enclosing schema.
  const type = schema.type ?? (schema.required || schema.properties || schema.additionalProperties !== undefined
    ? 'object'
    : schema.items || schema.minItems !== undefined || schema.maxItems !== undefined ? 'array' : undefined);

  switch (type) {
    case 'object': {
      if (!isPlainObject(value)) invalid(where, 'must be an object');
      const properties = schema.properties ?? {};
      // A keyword-only fragment (`{ required: [...] }`) constrains keys but does
      // not close the object; a declared object always states its closure.
      const closed = Object.hasOwn(schema, 'properties') || schema.additionalProperties !== undefined;
      if (closed) {
        for (const key of Object.keys(value)) {
          if (Object.hasOwn(properties, key)) continue;
          if (schema.additionalProperties === true) continue;
          if (schema.additionalProperties && isPlainObject(schema.additionalProperties)) {
            validateInput(schema.additionalProperties, value[key], `${where}.${key}`);
            continue;
          }
          invalid(where, `unexpected key '${key}'`);
        }
      }
      for (const key of schema.required ?? []) if (!Object.hasOwn(value, key)) invalid(where, `missing '${key}'`);
      if (schema.minProperties !== undefined && Object.keys(value).length < schema.minProperties) invalid(where, `needs at least ${schema.minProperties} keys`);
      for (const [key, sub] of Object.entries(properties)) {
        if (Object.hasOwn(value, key)) validateInput(sub, value[key], `${where}.${key}`);
      }
      return value;
    }
    case 'array': {
      if (!Array.isArray(value)) invalid(where, 'must be an array');
      if (schema.minItems !== undefined && value.length < schema.minItems) invalid(where, `needs at least ${schema.minItems} items`);
      if (schema.maxItems !== undefined && value.length > schema.maxItems) invalid(where, `accepts at most ${schema.maxItems} items`);
      if (schema.items) for (const [index, item] of value.entries()) validateInput(schema.items, item, `${where}[${index}]`);
      return value;
    }
    case 'string': {
      if (typeof value !== 'string') invalid(where, 'must be a string');
      if (schema.minLength !== undefined && value.length < schema.minLength) invalid(where, `needs at least ${schema.minLength} characters`);
      if (schema.maxLength !== undefined && value.length > schema.maxLength) invalid(where, `accepts at most ${schema.maxLength} characters`);
      if (schema.pattern && !new RegExp(schema.pattern).test(value)) invalid(where, `does not match ${schema.pattern}`);
      return value;
    }
    case 'number': {
      if (typeof value !== 'number' || !Number.isFinite(value)) invalid(where, 'must be a finite number');
      break;
    }
    case 'integer': {
      if (!Number.isSafeInteger(value)) invalid(where, 'must be an integer');
      break;
    }
    case 'boolean': {
      if (typeof value !== 'boolean') invalid(where, 'must be a boolean');
      return value;
    }
    default:
      if (schema.type === undefined) return value;
      throw new Error(`embodiment_contract_invalid: unsupported schema type ${JSON.stringify(schema.type)} at ${where}`);
  }

  if (schema.minimum !== undefined && value < schema.minimum) invalid(where, `must be >= ${schema.minimum}`);
  if (schema.maximum !== undefined && value > schema.maximum) invalid(where, `must be <= ${schema.maximum}`);
}

export function validateInput(schema, value, where = '$') {
  if (!isPlainObject(schema)) throw new Error('embodiment_contract_invalid: schema is not an object');

  // Parent keywords apply first, so `anyOf` can only narrow an already valid
  // envelope: a closed object with `anyOf` never admits an extra key.
  checkKeywords(schema, value, where);

  if (schema.anyOf) {
    // A failed branch is a predicate result, not a swallowed error; the caller
    // still receives one typed failure when no branch matches.
    const accepted = schema.anyOf.some(branch => {
      try { validateInput(branch, value, where); return true; }
      catch { return false; }
    });
    if (!accepted) invalid(where, 'matches none of the accepted shapes');
  }

  return value;
}

/** Node selector shared by the evaluator's composite/leaf contract. */
function assertObjectiveTree(node, where, depth) {
  if (depth > 64) invalid(where, 'objective tree is too deep');
  if (!isPlainObject(node)) invalid(where, 'objective node must be an object');
  const composites = ['all', 'any'].filter(key => Object.hasOwn(node, key));
  const leaf = Object.hasOwn(node, 'kind');
  if (composites.length + (leaf ? 1 : 0) !== 1) invalid(where, "a node carries exactly one of 'all', 'any' or 'kind'");
  if (leaf) {
    if (typeof node.kind !== 'string' || !node.kind) invalid(where, 'kind must be a non-empty string');
    return;
  }
  const [composite] = composites;
  if (!Array.isArray(node[composite]) || node[composite].length === 0) invalid(`${where}.${composite}`, 'must be a non-empty array');
  if (node[composite].length > 512) invalid(`${where}.${composite}`, 'accepts at most 512 children');
  for (const [index, child] of node[composite].entries()) assertObjectiveTree(child, `${where}.${composite}[${index}]`, depth + 1);
}

/**
 * Validate one tool call. Returns the same object (already shape-checked) so
 * adapters can build worker params from checked fields explicitly.
 */
export function validateToolInput(name, input) {
  const tool = EMBODIMENT_TOOLS.find(entry => entry.name === name);
  if (!tool) throw Object.assign(new Error('embodiment_invalid_arguments: unknown tool'), { code: 'embodiment_invalid_arguments' });
  const value = validateInput(tool.inputSchema, input, '$');

  if (name === 'embodiment_compile_world' || name === 'embodiment_run_simulation') {
    if (value.mjcf_path !== undefined && value.mjcf_xml !== undefined) invalid('$', 'pass either mjcf_path or mjcf_xml, not both');
  }
  if (name === 'embodiment_evaluate') assertObjectiveTree(value.objective, '$.objective', 0);
  if (name === 'embodiment_publish_preview') {
    // The manifest owner derives rather than trusts the badge; the MCP rejects
    // the ambiguous "assertions" spelling it would otherwise have to translate.
    if (Object.hasOwn(value.manifest, 'assertions')) invalid('$.manifest', "the preview manifest has no 'assertions' key");
  }
  if (name === 'embodiment_session') return sessionInput(value);

  return value;
}

/** Normalise one session call: per-operation allowed and required fields. */
export function sessionInput(input) {
  const operation = input?.operation;
  const table = SESSION_FIELDS[operation];
  if (!table) invalid('$.operation', 'is not a session operation');
  for (const key of Object.keys(input)) {
    if (key !== 'operation' && !table.allowed.includes(key)) invalid('$', `'${key}' is not accepted by ${operation}`);
  }
  for (const key of table.required) if (!Object.hasOwn(input, key)) invalid('$', `${operation} requires '${key}'`);
  if (operation === 'create' && input.mjcf_path !== undefined && input.mjcf_xml !== undefined) invalid('$', 'pass either mjcf_path or mjcf_xml, not both');
  if (operation === 'create' && input.mjcf_path === undefined && input.mjcf_xml === undefined) invalid('$', 'create requires mjcf_path or mjcf_xml');
  if (operation === 'step' && input.ctrl !== undefined && input.controller !== undefined) invalid('$', 'step accepts ctrl or controller, not both');
  return input;
}

/**
 * Which controller a call would execute, and therefore whether it needs the
 * host's sandbox approval. `null` means the call never runs caller Python.
 */
export function sandboxControllerOf(name, input) {
  if (name === 'embodiment_run_simulation') {
    return input?.controller?.kind === SANDBOX_CONTROLLER_KIND ? { kind: SANDBOX_CONTROLLER_KIND } : null;
  }
  if (name === 'embodiment_session') {
    const operation = input?.operation;
    if (operation !== 'create' && operation !== 'step' && operation !== 'fork') return null;
    return input?.controller?.kind === SANDBOX_CONTROLLER_KIND ? { kind: SANDBOX_CONTROLLER_KIND } : null;
  }
  return null;
}
