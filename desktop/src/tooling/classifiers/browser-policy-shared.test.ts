// @vitest-environment node
import { expect, it } from 'vitest';
import { classifyPlaywrightTool } from './playwright-classifier';
import { classifyChromeDevtoolsTool } from './chrome-devtools-classifier';
import type { ToolRiskContext } from '../tool-risk-classifier';

const levels = ['read_only', 'ask', 'workspace_write', 'unrestricted'] as const;
const context = (toolName: string, input: Record<string, unknown>, permissionLevel: ToolRiskContext['permissionLevel']): ToolRiskContext => ({
  profileId: 'code.core.v1', packageId: 'playwright', toolName, input, permissionLevel,
  projectRoot: 'D:/work/project', conversationId: 'browser-policy', at: 1,
});

const surfaces = [
  ['mcp__trylo-browser__', 'browser_navigate', classifyPlaywrightTool],
  ['mcp__trylo-chrome__', 'navigate_page', classifyChromeDevtoolsTool],
] as const;

for (const [prefix, navigate, classify] of surfaces) {
  it(`${prefix} rejects non-public host aliases, credential URLs, unsafe protocols and out-of-root file URLs`, () => {
    const urls = [
      'http://127.0.0.1:9100/', 'http://2130706433/', 'http://127.1/', 'http://LOCALHOST./',
      'http://service.localhost/', 'http://[::1]/', 'http://[::ffff:127.0.0.1]/', 'http://[fd00::1]/',
      'http://192.168.0.4/', 'http://169.254.169.254/', 'http://printer.lan/',
      'https://user:password@public.example/', 'javascript:42', 'data:text/plain,hello',
      'file://server/share/index.html', 'file://localhost/D:/work/project/index.html', 'file:///D:/work/other/index.html',
    ];
    for (const level of levels) {
      for (const url of urls) expect(classify(context(prefix + navigate, { url }, level)).behavior, url).toBe('deny');
    }
    const options = { allowedOrigins: ['http://127.0.0.1:9100'] };
    expect(classify(context(prefix + navigate, { url: 'http://127.0.0.1:9100/' }, 'unrestricted'), options).behavior).toBe('auto_allow');
    expect(classify(context(prefix + navigate, { url: 'http://127.1:9100/' }, 'unrestricted'), options).behavior).toBe('deny');
    expect(classify(context(prefix + navigate, { url: 'http://[2001:4860::1]/' }, 'unrestricted')).behavior).toBe('auto_allow');
    for (const origin of ['http://localhost:80', 'https://127.0.0.1:443', 'http://[::1]:80']) {
      expect(classify(context(prefix + navigate, { url: origin + '/index.html' }, 'unrestricted'), {
        allowedOrigins: [origin],
      }).behavior, origin).toBe('auto_allow');
    }
  });

  it(`${prefix} fails closed for unknown tools before inspecting their arguments`, () => {
    const decision = classify(context(prefix + 'future_tool', { text: 'x'.repeat(300_000) }, 'ask'));
    expect(decision).toMatchObject({ behavior: 'deny', reasonCode: 'unknown_tool' });
    expect(classify(context(prefix + 'future__' + navigate, { url: 'https://example.com/' }, 'unrestricted')))
      .toMatchObject({ behavior: 'deny', reasonCode: 'unknown_tool' });
  });

  it(`${prefix} requests sensitive-site approval without proposing an origin lease`, () => {
    expect(classify(context(prefix + navigate, { url: 'https://login.example.com/session?token=redacted' }, 'workspace_write')))
      .toMatchObject({ behavior: 'prompt', risk: 'sensitive', reasonCode: 'sensitive_origin',
        preview: { target: 'https://login.example.com' } });
    expect(classify(context(prefix + navigate, { url: 'https://login.example.com/' }, 'workspace_write')))
      .not.toHaveProperty('lease');
  });
}

it('equivalent Playwright and Chrome operations have matching decisions in all modes', () => {
  const pairs = [
    ['browser_snapshot', {}, 'take_snapshot', {}],
    ['browser_console_messages', {}, 'list_console_messages', {}],
    ['browser_network_requests', {}, 'list_network_requests', {}],
    ['browser_network_request', { index: 1 }, 'get_network_request', { reqid: 1 }],
    ['browser_wait_for', { text: 'Ready' }, 'wait_for', { text: ['Ready'] }],
    ['browser_resize', { width: 640, height: 480 }, 'resize_page', { width: 640, height: 480 }],
    ['browser_take_screenshot', { filename: 'shot.png' }, 'take_screenshot', { filePath: 'shot.png' }],
    ['browser_navigate', { url: 'https://public.example/' }, 'navigate_page', { url: 'https://public.example/' }],
    ['browser_navigate', { url: 'file:///D:/work/project/index.html' }, 'new_page', { url: 'file:///D:/work/project/index.html' }],
    ['browser_navigate_back', {}, 'navigate_page', { type: 'back' }],
    ['browser_tabs', { action: 'list' }, 'list_pages', {}],
    ['browser_tabs', { action: 'select', index: 0 }, 'select_page', { pageId: 1 }],
    ['browser_tabs', { action: 'close' }, 'close_page', {}],
    ['browser_close', {}, 'close_page', {}],
    ['browser_hover', { target: 'nav' }, 'hover', { uid: '1_2' }],
    ['browser_click', { target: 'button' }, 'click', { uid: '1_2' }],
    ['browser_drag', { startTarget: '#source', endTarget: '#destination' }, 'drag', { from_uid: '1_2', to_uid: '1_3' }],
    ['browser_press_key', { key: 'Enter' }, 'press_key', { key: 'Enter' }],
    ['browser_handle_dialog', { accept: true }, 'handle_dialog', { action: 'accept' }],
    ['browser_type', { text: 'Bearer example-token' }, 'type_text', { text: 'Bearer example-token' }],
    ['browser_fill_form', { fields: [{ value: 'Bearer example-token' }] },
      'fill_form', { elements: [{ uid: '1_2', value: 'Bearer example-token' }] }],
    ['browser_file_upload', { paths: ['sample.png'] }, 'upload_file', { filePaths: ['sample.png'] }],
    ['browser_file_upload', { paths: ['D:/elsewhere/sample.png'] }, 'upload_file', { filePaths: ['D:/elsewhere/sample.png'] }],
    ['browser_evaluate', { function: '() => 2' }, 'evaluate_script', { function: '() => 2' }],
  ] as const;
  for (const level of levels) for (const [pw, left, chrome, right] of pairs) {
    const a = classifyPlaywrightTool(context('mcp__trylo-browser__' + pw, left, level));
    const b = classifyChromeDevtoolsTool(context('mcp__trylo-chrome__' + chrome, right, level));
    expect([a.behavior, a.audit.risk], `${level} ${pw} / ${chrome}`).toEqual([b.behavior, b.audit.risk]);
    if (chrome === 'evaluate_script' && level !== 'read_only') expect(b.audit.risk).toBe('sensitive');
  }
});

it('validates every file output and every file upload argument', () => {
  expect(classifyChromeDevtoolsTool(context('mcp__trylo-chrome__get_network_request', {
    requestFilePath: 'request.txt', responseFilePath: 'D:/elsewhere/response.txt',
  }, 'unrestricted'))).toMatchObject({ behavior: 'deny', reasonCode: 'path_outside_workspace' });
  expect(classifyChromeDevtoolsTool(context('mcp__trylo-chrome__lighthouse_audit', {
    outputDirPath: 'D:/elsewhere/reports',
  }, 'unrestricted'))).toMatchObject({ behavior: 'deny', reasonCode: 'path_outside_workspace' });
  expect(classifyPlaywrightTool(context('mcp__trylo-browser__browser_file_upload', {
    paths: ['sample.txt', 7],
  }, 'unrestricted'))).toMatchObject({ behavior: 'deny', reasonCode: 'malformed_input' });
});

it('treats credentials in each browser form schema as sensitive', () => {
  const forms = [
    ['mcp__trylo-browser__browser_fill_form', { fields: [{ name: 'Account', value: 'Bearer secret-token' }] }],
    ['mcp__trylo-chrome__fill_form', { elements: [{ uid: '1_2', value: 'Bearer secret-token' }] }],
  ] as const;
  for (const [toolName, input] of forms) {
    const decision = toolName.includes('trylo-browser')
      ? classifyPlaywrightTool(context(toolName, input, 'workspace_write'))
      : classifyChromeDevtoolsTool(context(toolName, input, 'workspace_write'));
    expect(decision, toolName).toMatchObject({
      behavior: 'prompt', risk: 'sensitive', reasonCode: 'credential_value_typed',
    });
    expect(JSON.stringify(decision), toolName).not.toContain('secret-token');
  }
});

it('requires code approval for Chrome navigation initScript, including history navigation', () => {
  const tool = 'mcp__trylo-chrome__navigate_page';
  const inputs = [
    { url: 'https://public.example/', initScript: 'globalThis.injected = true' },
    { type: 'reload', initScript: 'globalThis.injected = true' },
  ];
  for (const input of inputs) {
    expect(classifyChromeDevtoolsTool(context(tool, input, 'read_only')))
      .toMatchObject({ behavior: 'deny', reasonCode: 'code_denied_read_only' });
    const approved = classifyChromeDevtoolsTool(context(tool, input, 'unrestricted'));
    expect(approved).toMatchObject({ behavior: 'prompt', risk: 'sensitive', reasonCode: 'evaluate_requires_approval' });
    expect(approved).not.toHaveProperty('lease');
  }
  expect(classifyChromeDevtoolsTool(context(tool, { type: 'reload', initScript: 7 }, 'unrestricted')))
    .toMatchObject({ behavior: 'deny', reasonCode: 'malformed_input' });
});
