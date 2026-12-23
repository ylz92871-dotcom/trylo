import type { ProviderMessage, ProviderPort } from "../../../../../ports/provider.js";

/** One research segment shares a deadline across all its paid calls. The
 * existing Board permits a ten-minute lease; keep a minute for settlement and
 * checkpointing after the provider wait ends. This is not a spending grant. */
export const METHOD_RESEARCH_TIMING = Object.freeze({ timeoutMs: 540000, claimLeaseMs: 600000 });

/** The original operation and grant own capacity. Count the entire outgoing
 * prompt before offering its remaining generation space, including native
 * provider overhead when declared. No lightweight experience-review ceiling
 * applies to centrally commissioned research. */
export function prepareMethodResearchEnvelope(input: { readonly messages: readonly ProviderMessage[];
  readonly provider: ProviderPort; readonly tokens: number; readonly maxPromptChars: number; readonly contextWindow?: number }) {
  const prompt = input.messages.map(message => message.content).join("");
  const overhead = input.provider.continuation?.estimateOverheadTokens?.(input.messages) ?? 0;
  if (!Number.isSafeInteger(overhead) || overhead < 0) {
    return { status: "waiting" as const, publicDetail: "The provider did not supply a valid prompt overhead estimate." };
  }

  const inputTokens = new TextEncoder().encode(prompt).length + 256 + overhead;
  const minimumTokens = inputTokens + 256;
  const contextWindow = input.contextWindow;

  if (contextWindow !== undefined && (!Number.isSafeInteger(contextWindow) || contextWindow < 1)) {
    return { status: "waiting" as const, publicDetail: "The provider context window is invalid." };
  }

  const maxTokens = Math.min(input.tokens, contextWindow ?? input.tokens);
  if (prompt.length <= input.maxPromptChars && Number.isSafeInteger(maxTokens) && maxTokens >= minimumTokens) {
    return { status: "ready" as const, maxTokens, maxOutputTokens: maxTokens - inputTokens };
  }

  const detail = `Method research prompt requires ${prompt.length} characters; operation allows ${input.maxPromptChars}. `
    + `Total tokens: estimated minimum total ${minimumTokens}, operation allows ${input.tokens}`
    + (contextWindow === undefined ? "." : `, provider context allows ${contextWindow}.`);
  // Only a different source packet or model can make progress when the
  // provider window itself is too small. An operation-local quote can be revised now.
  return { status: contextWindow !== undefined && contextWindow < minimumTokens ? "waiting" as const : "unavailable" as const,
    publicDetail: detail };
}
