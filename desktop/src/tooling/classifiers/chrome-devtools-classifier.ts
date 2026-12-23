import { defineBrowserClassifier, type BrowserTool } from './browser-policy-shared';

export { BROWSER_LEASE_TTL_MS as CHROME_DEVTOOLS_LEASE_TTL_MS } from './browser-policy-shared';
export const CHROME_DEVTOOLS_SERVER_NAME = 'trylo-chrome';
const read: BrowserTool = { action: 'read' };
const interact: BrowserTool = { action: 'interact' };
const heavy: BrowserTool = { action: 'heavy' };
const output = { outputs: ['filePath'] };

const surface = defineBrowserClassifier({
  id: 'chrome-devtools', serverName: CHROME_DEVTOOLS_SERVER_NAME, title: '浏览器调试',
  reasonCodes: { browser_read: 'cdp_read' },
  tools: {
    list_pages: read,
    select_page: read,
    new_page: { action: 'navigate' },
    close_page: { action: 'close' },
    navigate_page: { action: 'history', scriptField: 'initScript' },
    wait_for: read,
    take_snapshot: { ...read, ...output, label: '页面快照' },
    take_screenshot: { ...read, ...output, label: '屏幕截图' },
    evaluate_script: { action: 'evaluate', ...output },
    get_console_message: read,
    list_console_messages: read,
    get_network_request: { ...read, outputs: ['requestFilePath', 'responseFilePath'], label: '网络请求详情' },
    list_network_requests: read,
    performance_start_trace: { ...heavy, ...output, label: '性能追踪' },
    performance_stop_trace: { ...heavy, ...output, label: '性能追踪' },
    performance_analyze_insight: read,
    lighthouse_audit: { ...heavy, outputs: ['outputDirPath'] },
    take_heapsnapshot: { ...heavy, ...output, label: '堆快照' },
    click: interact,
    drag: interact,
    hover: interact,
    fill: interact,
    fill_form: interact,
    press_key: interact,
    type_text: interact,
    handle_dialog: { ...interact, label: '对话框' },
    upload_file: { ...interact, upload: 'filePaths' },
    resize_page: read,
    emulate: heavy,
  },
});

export const {
  toolNames: CHROME_DEVTOOLS_TOOL_NAMES, expectedTools: CHROME_DEVTOOLS_EXPECTED_TOOLS,
  preview: buildChromeDevtoolsApprovalPreview, classify: classifyChromeDevtoolsTool, create: createChromeDevtoolsClassifier,
} = surface;
export const chromeDevtoolsClassifier = createChromeDevtoolsClassifier();
export default chromeDevtoolsClassifier;
