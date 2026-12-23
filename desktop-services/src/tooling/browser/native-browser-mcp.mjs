// Thin stdio relay: the upstream MCP retains all tool semantics. The lease
// covers the complete tools/call, including locator retries and mouse release.
import readline from 'node:readline';
import { spawn } from 'node:child_process';

const OUTPUT_FIELDS = {
  browser_take_screenshot: ['filename'], browser_snapshot: ['filename'],
  browser_console_messages: ['filename'], browser_network_requests: ['filename'], browser_network_request: ['filename'],
  browser_evaluate: ['filename'], browser_run_code_unsafe: ['filename'],
  take_screenshot: ['filePath'], take_snapshot: ['filePath'], evaluate_script: ['filePath'],
  performance_start_trace: ['filePath'], performance_stop_trace: ['filePath'], take_heapsnapshot: ['filePath'],
  lighthouse_audit: ['outputDirPath'], screencast_start: ['filePath'],
  get_network_request: ['requestFilePath', 'responseFilePath'],
};

export function nativeBrowserMcpArgs(gate, args) {
  const expected = `${gate.replace('http:', 'ws:')}/cdp/browser`;
  const output = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg !== '--browserUrl' && !arg.startsWith('--browserUrl=')) { output.push(arg); continue; }
    const value = arg === '--browserUrl' ? args[++index] : arg.slice('--browserUrl='.length);
    if (value !== gate && value !== `${gate}/`) throw new Error('native browser endpoint does not match its session');
    // Compatibility for profiles produced by an already-running Service Host.
    output.push('--wsEndpoint', expected);
  }
  return output;
}

export async function runNativeBrowserMcp({ gate, entry, args = [], stdin = process.stdin, stdout = process.stdout, stderr = process.stderr, spawnProcess = spawn } = {}) {
  if (!/^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]+$/.test(gate) || !entry) throw new Error('invalid native browser MCP bridge');
  const childArgs = nativeBrowserMcpArgs(gate, args);
  const abort = new AbortController();
  const post = async (route, value, signal = abort.signal) => {
    const response = await fetch(`${gate}/${route}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value), signal });
    const result = await response.json(); if (!response.ok) throw new Error(result.error ?? `HTTP ${response.status}`); return result;
  };
  const { clientId } = await post('client/open', { pid: process.pid });
  const closeClient = () => post('client/close', { clientId }, AbortSignal.timeout(3000));
  let child;
  try { child = spawnProcess(process.execPath, [entry, ...childArgs], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }); }
  catch (error) {
    await closeClient().catch(() => { /* The host also reaps exited clients. */ });
    throw error;
  }
  const leases = new Map(), waiting = new Map(), pendingRequests = new Set(), draining = new Set();
  let disposed = false, childEnded = false, childFailure, outputTail = Promise.resolve();
  const writeError = (id, error) => {
    pendingRequests.delete(id);
    stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32000, message: String(error.message ?? error) } }) + '\n');
  };
  const input = readline.createInterface({ input: stdin, crlfDelay: Infinity });
  const output = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  child.stderr.pipe(stderr, { end: false });
  async function stop() {
    if (disposed) return; disposed = true; abort.abort();
    for (const controller of waiting.values()) controller.abort();
    pendingRequests.clear();
    child.stdin.end(); child.kill(); input.close(); output.close();
    await closeClient().catch(() => { /* The host also reaps exited clients. */ });
  }
  input.on('line', line => {
    let message; try { message = JSON.parse(line); } catch { return; }
    const request = typeof message.method === 'string' && message.id !== undefined;
    if (request) pendingRequests.add(message.id);
    if (childEnded) { if (request) writeError(message.id, childFailure); return; }
    if (message.method === 'notifications/cancelled') {
      const id = message.params?.requestId;
      const controller = waiting.get(id);
      if (controller) { controller.abort(); return; }
      if (leases.has(id)) {
        // The upstream MCP SDK suppresses the terminal reply after receiving
        // cancellation. Drain the already dispatched tool so takeover cannot
        // be confirmed while it can still send browser commands.
        draining.add(id);
        return;
      }
      child.stdin.write(line + '\n'); return;
    }
    if (message.method !== 'tools/call') { child.stdin.write(line + '\n'); return; }
    const controller = new AbortController(); waiting.set(message.id, controller);
    void post('lease/start', { clientId }, controller.signal).then(async ({ leaseId }) => {
      if (disposed || childEnded || controller.signal.aborted) { void post('lease/end', { clientId, leaseId }).catch(() => {}); return; }
      leases.set(message.id, leaseId);
      const call = message.params;
      const navigation = call?.name === 'browser_navigate' || call?.name === 'new_page'
        || (call?.name === 'browser_tabs' && call.arguments?.action === 'new')
        || (call?.name === 'navigate_page' && (call.arguments?.type === undefined || call.arguments.type === 'url'));
      const url = typeof call?.arguments?.url === 'string' ? call.arguments.url.trim() : '';
      if (navigation && /^file:/i.test(url)) {
        const preview = await post('preview/resolve', { clientId, leaseId, url }, controller.signal);
        message.params = { ...call, arguments: { ...call.arguments, url: preview.url } };
        line = JSON.stringify(message);
      }
      const validateFiles = (files, write) => post('files/validate', { clientId, leaseId, files, write }, controller.signal);
      const args = call?.arguments;
      const uploadField = call?.name === 'upload_file' ? 'filePaths'
        : ['browser_file_upload', 'browser_drop'].includes(call?.name) ? 'paths' : undefined;
      if (uploadField && args?.[uploadField] != null) {
        const { files } = await validateFiles(args[uploadField], false);
        message.params = { ...call, arguments: { ...args, [uploadField]: files } };
        line = JSON.stringify(message);
      }
      const writeFields = Object.hasOwn(OUTPUT_FIELDS, call?.name) ? OUTPUT_FIELDS[call.name].filter(field => args?.[field] != null) : [];
      if (writeFields.length) {
        const { files } = await validateFiles(writeFields.map(field => args[field]), true);
        const canonical = Object.fromEntries(writeFields.map((field, index) => [field, files[index]]));
        message.params = { ...message.params, arguments: { ...message.params.arguments, ...canonical } };
        line = JSON.stringify(message);
      }
      if (disposed || childEnded || controller.signal.aborted) {
        leases.delete(message.id); await post('lease/end', { clientId, leaseId }).catch(() => {}); return;
      }
      // Keep cancellation live through local-page resolution, until dispatch.
      waiting.delete(message.id);
      child.stdin.write(line + '\n');
    }).catch(error => {
      waiting.delete(message.id);
      const leaseId = leases.get(message.id);
      if (leaseId) { leases.delete(message.id); void post('lease/end', { clientId, leaseId }).catch(() => {}); }
      if (!disposed) writeError(message.id, error);
    });
  });
  output.on('line', line => {
    outputTail = outputTail.then(() => {
      let message; try { message = JSON.parse(line); } catch { return; }
      const terminal = !message.method;
      const cancelled = terminal && draining.delete(message.id);
      const leaseId = terminal ? leases.get(message.id) : undefined;
      if (leaseId) {
        leases.delete(message.id);
        // The upstream response completes the call. Cleanup must not hold
        // its result or prevent client/close from releasing remaining leases.
        void post('lease/end', { clientId, leaseId }).catch(() => {});
      }
      if (!disposed) {
        if (terminal) pendingRequests.delete(message.id);
        if (!cancelled) stdout.write(line + '\n');
      }
    });
  });
  input.once('close', () => { void stop(); });
  child.once('error', error => { childFailure = error; });
  // `exit` can precede drained stdout and the lease-end RPC. Preserve the
  // final upstream response, then settle only requests that never received one.
  child.once('close', (code, signal) => {
    childEnded = true;
    childFailure ??= new Error(`native browser MCP process closed (${signal ? `signal ${signal}` : `exit ${code}`})`);
    void outputTail.then(async () => {
      if (!disposed) for (const id of [...pendingRequests]) if (!draining.has(id)) writeError(id, childFailure);
      await stop();
    });
  });
  child.stdin.on('error', error => { childFailure ??= error; child.kill(); });
  return { stop, child };
}
