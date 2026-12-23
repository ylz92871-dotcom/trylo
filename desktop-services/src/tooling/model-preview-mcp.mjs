import { MODEL_PREVIEW_TOOLS, MODEL_PREVIEW_VERSION } from './model-preview-contract.mjs';
import { serveStdioTools } from './stdio-tools.mjs';

/** Thin stdio client of a scope-bound Service Host gate; never reads files. */
export async function runModelPreviewMcp({ gate, stdin, stdout } = {}) {
  if (!/^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]+$/.test(gate ?? '')) throw new Error('model_preview_invalid_gate');
  return serveStdioTools({
    name: 'trylo-preview', version: MODEL_PREVIEW_VERSION, tools: MODEL_PREVIEW_TOOLS,
    errorPrefix: 'model_preview', stdin, stdout,
    async call(tool, input, signal) {
      const response = await fetch(`${gate}/call`, {
        method: 'POST', body: JSON.stringify({ operation: tool.name.slice('preview_'.length), input }), signal,
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error ?? 'model_preview_failed');
      const { dataUrl, ...metadata } = result;
      const content = [{ type: 'text', text: JSON.stringify(metadata) }];
      if (dataUrl) content.push({ type: 'image', mimeType: result.mimeType, data: dataUrl.slice(dataUrl.indexOf(',') + 1) });
      return content;
    },
  });
}
