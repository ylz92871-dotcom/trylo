import path from 'node:path';
import { serveStdioTools } from '../stdio-tools.mjs';
import { DESIGN, validateInput } from './contract.mjs';
import { compute, toolsForRuntime } from './runtime.mjs';

export function runDesignMcp({ python, entry, simulationPython, stdin, stdout }) {
  const runtime = { python, entry, simulationPython };
  if (![python, entry, simulationPython ?? entry].every(file => file && path.isAbsolute(file))) throw new Error('design_runtime_required');
  return serveStdioTools({
    name: DESIGN.serverName, version: DESIGN.version, tools: toolsForRuntime(runtime), errorPrefix: 'design', stdin, stdout,
    async call(tool, input, signal) {
      validateInput(tool.inputSchema, input);
      const value = await compute(runtime, { name: tool.name, input }, signal);
      return { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value };
    },
  });
}
