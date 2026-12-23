import readline from 'node:readline';

/** Shared MCP framing. The adapter owns scope, arguments and side effects. */
export function serveStdioTools({ name, version, tools, errorPrefix, call, stdin = process.stdin, stdout = process.stdout }) {
  const input = readline.createInterface({ input: stdin, crlfDelay: Infinity });
  const running = new Map();
  let closed = false;
  function write(message) {
    if (!closed) stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  }

  async function handle(message) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) return;
    const { id, method, params } = message;
    if (method === 'notifications/cancelled') return running.get(params?.requestId)?.abort();
    if (id === undefined) return;
    if (method === 'initialize') return write({ id, result: {
      protocolVersion: params?.protocolVersion ?? '2024-11-05',
      capabilities: { tools: {} }, serverInfo: { name, version },
    } });
    if (method === 'ping') return write({ id, result: {} });
    if (method === 'tools/list') return write({ id, result: { tools } });
    if (method !== 'tools/call') return write({ id, error: { code: -32601, message: 'Method not found' } });
    if (running.has(id)) return write({ id, error: { code: -32600, message: 'Duplicate active request id' } });

    const controller = new AbortController();
    running.set(id, controller);
    try {
      const tool = tools.find(item => item.name === params?.name);
      if (!tool) throw new Error(`${errorPrefix}_unknown_tool`);
      const reply = await call(tool, params.arguments ?? {}, controller.signal);
      const content = Array.isArray(reply) ? reply : reply.content;
      const structuredContent = Array.isArray(reply) ? undefined : reply.structuredContent;
      write({ id, result: { content, structuredContent, isError: false } });
    } catch (error) {
      const text = controller.signal.aborted ? `${errorPrefix}_cancelled` : String(error.message ?? error);
      write({ id, result: { content: [{ type: 'text', text }], isError: true } });
    } finally {
      running.delete(id);
    }
  }
  input.on('line', line => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    void handle(message);
  });
  function stop() {
    if (closed) return;
    closed = true;
    for (const controller of running.values()) controller.abort();
    running.clear();
    input.close();
  }
  input.once('close', stop);
  return { stop };
}
