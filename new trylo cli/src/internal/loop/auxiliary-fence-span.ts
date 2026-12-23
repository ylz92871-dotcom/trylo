export const AUXILIARY_FENCE = "```";

/** Count only an open or complete auxiliary block, excluding later answer text. */
export function auxiliaryFenceSpan(text: string, markerLength: number): { readonly close: number; readonly length: number } {
  const close = text.indexOf(AUXILIARY_FENCE, markerLength);
  return { close, length: close === -1 ? text.length : close + AUXILIARY_FENCE.length };
}
