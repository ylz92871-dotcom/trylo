import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

import { resolveCodeToolPolicy } from '../../permission/code-tool-policy';
import type { PermissionLevel } from '../../permission/permission-policy';
import { createToolRiskClassifier } from '../tool-risk-classifier';
import {
  EMBODIMENT_SERVER_NAME,
  EMBODIMENT_TOOL_NAMES,
  SANDBOX_CONTROLLER_KIND,
  embodimentClassifier,
} from './embodiment-classifier';

const PROJECT_ROOT = 'D:/work/proj';
const FULL_NAME = (tool: string): string => `mcp__${EMBODIMENT_SERVER_NAME}__${tool}`;
const XML = { mjcf_xml: '<mujoco><worldbody/></mujoco>' };

/** The acceptance command runs from `desktop/`; also tolerate the repo root. */
function contractFile(): string {
  let directory = process.cwd();
  for (let depth = 0; depth < 4; depth += 1) {
    const candidate = path.join(
      directory,
      'desktop-services',
      'src',
      'tooling',
      'embodiment',
      'contract.mjs',
    );
    if (existsSync(candidate)) return candidate;
    directory = path.dirname(directory);
  }
  throw new Error('desktop-services embodiment contract is not reachable from the test working directory');
}

function contractSource(): string {
  return readFileSync(contractFile(), 'utf8');
}

const SANDBOX_CONTROLLER = {
  kind: SANDBOX_CONTROLLER_KIND,
  spec: { module: 'controllers/gait.py', source: 'SECRET_MARKER' },
};

function route(
  tool: string,
  input: Record<string, unknown>,
  permissionLevel: PermissionLevel = 'workspace_write',
  managedPackageIds: readonly string[] = ['embodiment'],
) {
  return createToolRiskClassifier([embodimentClassifier]).classify({
    toolName: FULL_NAME(tool),
    input,
    permissionLevel,
    projectRoot: PROJECT_ROOT,
    conversationId: 'conv-1',
    profileId: 'code.core.v1',
    managedPackageIds,
  });
}

function policyDecision(tool: string, input: Record<string, unknown>, permissionLevel: PermissionLevel) {
  const toolName = FULL_NAME(tool);
  return resolveCodeToolPolicy(
    { toolName, input, permissionLevel, projectRoot: PROJECT_ROOT, at: 1 },
    route(tool, input, permissionLevel),
  );
}

describe('embodiment tool surface', () => {
  it('pins the exact 7-tool surface to the schema owner', () => {
    const source = contractSource();
    const names = [...source.matchAll(/name: '(embodiment_[a-z_]+)'/g)].map(match => match[1] ?? '');
    expect(names).toHaveLength(7);
    expect([...EMBODIMENT_TOOL_NAMES].sort()).toEqual(names.sort());

    const serverName = /EMBODIMENT_SERVER_NAME = '([^']+)'/.exec(source)?.[1];
    expect(EMBODIMENT_SERVER_NAME).toBe(serverName);
    expect(embodimentClassifier.id).toBe('embodiment');
    expect(embodimentClassifier.serverName).toBe(EMBODIMENT_SERVER_NAME);
    expect(embodimentClassifier.expectedTools).toHaveLength(7);
  });

  it('classifies declarative simulation and observation as workspace-local effects', () => {
    expect(route('embodiment_compile_world', XML)).toMatchObject({
      behavior: 'auto_allow',
      risk: 'workspace-write',
      reasonCode: 'embodiment_local_simulation_write',
    });
    for (const kind of ['passive', 'trajectory', 'pd_law', 'state_machine']) {
      expect(
        route('embodiment_run_simulation', {
          ...XML,
          duration_s: 2,
          controller: { kind, spec: {} },
        }),
      ).toMatchObject({ behavior: 'auto_allow', risk: 'workspace-write' });
    }
    expect(route('embodiment_observe', { run_id: 'run_1' })).toMatchObject({
      behavior: 'auto_allow',
      risk: 'read',
      reasonCode: 'embodiment_local_simulation_read',
    });
    expect(route('embodiment_evaluate', { run_id: 'run_1', objective: { kind: 'stability' } })).toMatchObject({
      behavior: 'auto_allow',
      risk: 'workspace-write',
    });
    expect(
      route('embodiment_evaluate', { run_id: 'run_1', objective: { kind: 'stability' }, write: false }),
    ).toMatchObject({ behavior: 'auto_allow', risk: 'read' });
    expect(route('embodiment_render_media', { run_id: 'run_1' })).toMatchObject({
      behavior: 'auto_allow',
      risk: 'workspace-write',
    });
    expect(route('embodiment_session', { operation: 'create', ...XML })).toMatchObject({
      behavior: 'auto_allow',
      risk: 'workspace-write',
    });
    expect(route('embodiment_session', { operation: 'list' })).toMatchObject({
      behavior: 'auto_allow',
      risk: 'read',
    });
    expect(route('embodiment_session', { operation: 'observe', session_id: 's1' })).toMatchObject({
      behavior: 'auto_allow',
      risk: 'read',
      reasonCode: 'embodiment_local_simulation_read',
    });
  });

  it('treats publish_preview dry runs as reads and writes as workspace effects', () => {
    const manifest = { schema: 'trylo-embodiment-preview/1', views: [] };
    expect(route('embodiment_publish_preview', { manifest })).toMatchObject({
      behavior: 'auto_allow',
      risk: 'workspace-write',
    });
    expect(route('embodiment_publish_preview', { manifest, write: false })).toMatchObject({
      behavior: 'auto_allow',
      risk: 'read',
    });
  });
});

describe('sandbox_python approval class', () => {
  it('never folds caller Python into the declarative simulation class', () => {
    const run = route('embodiment_run_simulation', {
      ...XML,
      duration_s: 1,
      controller: SANDBOX_CONTROLLER,
    });
    expect(run).toMatchObject({
      behavior: 'prompt',
      risk: 'sensitive',
      reasonCode: 'embodiment_sandbox_python_approval',
    });
    if (run.behavior !== 'prompt') throw new Error('expected prompt');
    expect(run.preview).toMatchObject({
      kind: 'summary',
      title: '执行自定义 Python 控制器',
      target: 'controllers/gait.py',
    });
    expect(run.preview.reason).toContain('无网络');
    expect(JSON.stringify(run)).not.toContain('SECRET_MARKER');

    for (const operation of ['create', 'step', 'fork']) {
      expect(
        route('embodiment_session', { operation, session_id: 's1', controller: SANDBOX_CONTROLLER }),
      ).toMatchObject({ behavior: 'prompt', risk: 'sensitive' });
    }
  });

  it('matches the contract owner on which calls execute caller Python', async () => {
    const contract = await import(pathToFileURL(contractFile()).href) as {
      sandboxControllerOf: (name: string, input: Record<string, unknown>) => unknown;
    };
    const cases: Array<[string, Record<string, unknown>, boolean]> = [
      ['embodiment_run_simulation', { controller: SANDBOX_CONTROLLER }, true],
      ['embodiment_run_simulation', { controller: { kind: 'pd_law' } }, false],
      ['embodiment_session', { operation: 'create', controller: SANDBOX_CONTROLLER }, true],
      ['embodiment_session', { operation: 'step', controller: SANDBOX_CONTROLLER }, true],
      ['embodiment_session', { operation: 'fork', controller: SANDBOX_CONTROLLER }, true],
      ['embodiment_session', { operation: 'observe', controller: SANDBOX_CONTROLLER }, false],
      ['embodiment_observe', { controller: SANDBOX_CONTROLLER }, false],
    ];
    for (const [name, input, expected] of cases) {
      expect(Boolean(contract.sandboxControllerOf(name, input))).toBe(expected);
      expect(
        route(name, input).behavior === 'prompt',
      ).toBe(expected);
    }
  });

  it('keeps the approval class in every non-read-only mode', () => {    for (const permissionLevel of ['ask', 'workspace_write', 'unrestricted'] as const) {
      expect(
        route(
          'embodiment_run_simulation',
          { ...XML, duration_s: 1, controller: SANDBOX_CONTROLLER },
          permissionLevel,
        ),
      ).toMatchObject({ behavior: 'prompt', risk: 'sensitive' });
    }
  });

  it('refuses sandbox execution in read_only and offers declarative alternatives', () => {
    const decision = route(
      'embodiment_run_simulation',
      { ...XML, duration_s: 1, controller: SANDBOX_CONTROLLER },
      'read_only',
    );
    expect(decision).toMatchObject({
      behavior: 'deny',
      reasonCode: 'embodiment_sandbox_python_read_only',
    });
    if (decision.behavior !== 'deny') throw new Error('expected deny');
    expect(decision.userMessage).toContain('pd_law');
  });

  it('lets the shared mode policy own ordinary write gating', () => {
    expect(policyDecision('embodiment_compile_world', XML, 'read_only')).toMatchObject({
      behavior: 'deny',
      reasonCode: 'read_only',
    });
    expect(policyDecision('embodiment_compile_world', XML, 'ask')).toMatchObject({
      behavior: 'prompt',
      reasonCode: 'ask_level_write',
    });
    expect(policyDecision('embodiment_compile_world', XML, 'workspace_write')).toMatchObject({
      behavior: 'auto_allow',
      risk: 'workspace-write',
    });
    // The user's explicit full-access mode lifts the prompt; the MCP's host
    // approval record still gates sandbox execution (NWP-07).
    expect(
      policyDecision(
        'embodiment_run_simulation',
        { ...XML, duration_s: 1, controller: SANDBOX_CONTROLLER },
        'unrestricted',
      ),
    ).toMatchObject({ behavior: 'auto_allow' });
    for (const permissionLevel of ['ask', 'workspace_write'] as const) {
      expect(
        policyDecision(
          'embodiment_run_simulation',
          { ...XML, duration_s: 1, controller: SANDBOX_CONTROLLER },
          permissionLevel,
        ),
      ).toMatchObject({ behavior: 'prompt', risk: 'sensitive' });
    }
  });
});

describe('workspace confinement preflight', () => {
  it('denies escaping world paths as one repairable argument failure', () => {
    const escaping = [
      '../secret.xml',
      '..\\secret.xml',
      'C:\\models\\arm.xml',
      '\\\\server\\share\\arm.xml',
      '/etc/arm.xml',
      'meshes/../../arm.xml',
      'assets/\u0007/arm.xml',
    ];
    for (const mjcfPath of escaping) {
      const decision = route('embodiment_compile_world', { mjcf_path: mjcfPath });
      expect(decision).toMatchObject({
        behavior: 'deny',
        reasonCode: 'embodiment_path_outside_workspace',
        failureCode: 'invalid_arguments',
      });
      if (decision.behavior === 'deny') expect(decision.userMessage).not.toContain(mjcfPath);
    }
    expect(
      route('embodiment_compile_world', { mjcf_path: 'worlds/arm.xml', asset_dirs: ['../outside'] }),
    ).toMatchObject({ behavior: 'deny', reasonCode: 'embodiment_path_outside_workspace' });
    expect(
      route('embodiment_compile_world', { mjcf_path: 'worlds/arm.xml', asset_dirs: ['assets', 'meshes'] }),
    ).toMatchObject({ behavior: 'auto_allow', risk: 'workspace-write' });
    expect(route('embodiment_run_simulation', { mjcf_path: '../a.xml', duration_s: 1 })).toMatchObject({
      behavior: 'deny',
    });
    expect(route('embodiment_session', { operation: 'create', mjcf_path: 'C:/a.xml' })).toMatchObject({
      behavior: 'deny',
    });
  });

  it('denies an escaping or non-Python sandbox module before any process starts', () => {
    const badModules = ['../escape.py', 'C:\\escape.py', '/tmp/escape.py', 'scripts/../../escape.py', 'scripts/gait.txt'];
    for (const module of badModules) {
      expect(
        route('embodiment_run_simulation', {
          ...XML,
          duration_s: 1,
          controller: { kind: SANDBOX_CONTROLLER_KIND, spec: { module } },
        }),
      ).toMatchObject({
        behavior: 'deny',
        reasonCode: 'embodiment_sandbox_module_invalid',
        failureCode: 'invalid_arguments',
      });
    }
    expect(
      route('embodiment_run_simulation', {
        ...XML,
        duration_s: 1,
        controller: { kind: SANDBOX_CONTROLLER_KIND, spec: { module: 'scripts/gait.py' } },
      }),
    ).toMatchObject({ behavior: 'prompt' });
  });

  it('denies manifest artifacts outside the control root', () => {
    const badManifests = [
      { views: [{ kind: 'cad-model', id: 'c', title: 'c', path: '../outside.stl' }] },
      { views: [{ kind: 'custom-web', id: 'w', title: 'w', entryHtmlPath: 'C:/outside.html' }] },
      {
        views: [
          {
            kind: 'rendered-media',
            id: 'm',
            title: 'm',
            mediaKind: 'video',
            items: [{ path: '/tmp/a.mp4', label: 'a' }],
          },
        ],
      },
      {
        views: [
          {
            kind: 'rendered-media',
            id: 'm',
            title: 'm',
            mediaKind: 'video',
            items: [{ path: '.trylo/out/embodiment/../../secret', label: 'a' }],
          },
        ],
      },
      {
        views: [
          {
            kind: 'rendered-media',
            id: 'm',
            title: 'm',
            mediaKind: 'video',
            items: [{ path: '.trylo\\out\\embodiment\\runs\\r\\media\\a.mp4', label: 'a' }],
          },
        ],
      },
      {
        views: [],
        truthBadge: { hasSimulatedEvidence: true, hasCustomArtifacts: false, receiptPaths: ['.trylo/out/evil.json'] },
      },
    ];
    for (const manifest of badManifests) {
      expect(route('embodiment_publish_preview', { manifest })).toMatchObject({
        behavior: 'deny',
        reasonCode: 'embodiment_manifest_path_outside_workspace',
        failureCode: 'invalid_arguments',
      });
    }
  });

  it('does not pretend to validate the manifest schema', () => {
    // Full schema validation belongs to manifest.py; malformed shapes must
    // pass through to the MCP's typed refusal instead of throwing here.
    for (const manifest of [42, { views: 'nope' }, { views: [null, { items: [{ path: 3 }] }] }, { truthBadge: 'x' }]) {
      expect(route('embodiment_publish_preview', { manifest })).toMatchObject({
        behavior: 'auto_allow',
        risk: 'workspace-write',
      });
    }
  });
});

describe('host router integration', () => {
  it('only decides for the active embodiment package', () => {
    expect(route('embodiment_compile_world', XML, 'workspace_write', [])).toEqual({ behavior: 'unmanaged' });
    expect(
      createToolRiskClassifier([embodimentClassifier]).classify({
        toolName: FULL_NAME('os_shell'),
        input: {},
        permissionLevel: 'workspace_write',
        projectRoot: PROJECT_ROOT,
        conversationId: 'conv-1',
        profileId: 'code.core.v1',
        managedPackageIds: ['embodiment'],
      }),
    ).toMatchObject({ behavior: 'deny', reasonCode: 'unknown_tool' });
  });

  it('records a redacted audit without raw paths or control payloads', () => {
    const allowed = route('embodiment_compile_world', {
      mjcf_path: 'worlds/arm.xml',
      asset_dirs: ['assets'],
    });
    expect(allowed.behavior).toBe('auto_allow');
    if (allowed.behavior !== 'auto_allow') throw new Error('expected auto_allow');
    expect(allowed.audit.inputDigest).toMatch(/^[0-9a-f]{16}$/);
    expect(allowed.audit.pathZones).toEqual([
      { field: 'mjcf_path', zone: 'workspace' },
      { field: 'asset_dirs', zone: 'workspace' },
    ]);
    expect(JSON.stringify(allowed.audit)).not.toContain('worlds/arm.xml');
  });
});
