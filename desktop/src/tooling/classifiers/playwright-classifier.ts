import { defineBrowserClassifier, type BrowserTool } from './browser-policy-shared';

export {
  BROWSER_LEASE_TTL_MS, BrowserOriginLeases, INVALID_NAVIGATION_ARGUMENT_MESSAGE, parseBrowserOrigin,
  type BrowserLeaseGrant,
} from './browser-policy-shared';

export const PLAYWRIGHT_SERVER_NAME = 'trylo-browser';
const output = { outputs: ['filename'], relativeOutput: true };
const read: BrowserTool = { action: 'read' };
const interact: BrowserTool = { action: 'interact' };
const evaluate: BrowserTool = { action: 'evaluate', ...output };
const upload: BrowserTool = { ...interact, upload: 'paths' };

const surface = defineBrowserClassifier({
  id: 'playwright', serverName: PLAYWRIGHT_SERVER_NAME, title: '浏览器操作',
  reasonCodes: {
    page_close: 'tab_close', new_blank_page: 'new_tab', file_write_requires_approval: 'filename_writes_workspace',
    file_write_denied_read_only: 'filename_denied_read_only', unrestricted_file_write: 'unrestricted_workspace_file',
  },
  tools: {
    browser_snapshot: { ...read, ...output, label: '页面快照' },
    browser_console_messages: { ...read, ...output },
    browser_network_requests: { ...read, ...output },
    browser_network_request: { ...read, ...output },
    browser_find: read,
    browser_wait_for: read,
    browser_take_screenshot: { ...read, ...output, label: '屏幕截图' },
    browser_hover: interact,
    browser_resize: read,
    browser_close: { action: 'close' },
    browser_navigate_back: read,
    browser_navigate: { action: 'navigate' },
    browser_tabs: { action: 'tabs' },
    browser_click: interact,
    browser_type: interact,
    browser_press_key: interact,
    browser_fill_form: interact,
    browser_select_option: interact,
    browser_drag: interact,
    browser_drop: upload,
    browser_file_upload: upload,
    browser_handle_dialog: { ...interact, label: '对话框' },
    browser_evaluate: evaluate,
    browser_run_code_unsafe: evaluate,
  },
});

export const {
  toolNames: PLAYWRIGHT_TOOL_NAMES, expectedTools: PLAYWRIGHT_EXPECTED_TOOLS,
  preview: buildPlaywrightApprovalPreview, classify: classifyPlaywrightTool, create: createPlaywrightClassifier,
} = surface;
export const playwrightClassifier = createPlaywrightClassifier();
export default playwrightClassifier;
