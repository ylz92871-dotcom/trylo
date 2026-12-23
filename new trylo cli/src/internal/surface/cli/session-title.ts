import type { ProviderPort, ProviderRequest } from "../../ports/provider.js";

/**
 * Session-title author: one tool-free provider call that summarizes the
 * session's first prompt into a short, display-ready title.
 *
 * The title is a best-effort side layer, never part of the turn's answer:
 *
 *  - the request is inert (no tools, one system instruction, bounded prompt),
 *    so a title request can never call a tool or mutate the workspace;
 *  - only an explicit normal stop commits the accumulated text — errors,
 *    cancellation, truncation and EOF leave the caller's first-message
 *    fallback in place;
 *  - callers display the first-message fallback immediately and replace it
 *    only when this layer produces a usable title.
 */

export const SESSION_TITLE_MAX_CHARS = 40;
export const SESSION_TITLE_PROMPT_MAX_CHARS = 1000;

export const SESSION_TITLE_INSTRUCTION =
  "You are the trylo session titler. Write a short title for a conversation from the user's first message. " +
  "Rules: reply with the title only; one line; write it in the same language as the message; " +
  "name the task or topic instead of answering the request; start with a verb for action requests; " +
  "at most 20 Chinese characters or 8 English words and never more than 40 characters; " +
  "no quotes, markdown, emoji or trailing punctuation.";

const TITLE_LABEL_PREFIX = /^(?:title|name|标题|会话标题|会话名称)\s*[:：]\s*/iu;
const OPENING_QUOTES = `"'“‘「『《\``;
const CLOSING_QUOTES = `"'”’」』》\``;
const TRAILING_PUNCTUATION = /[\s。.．!！?？:：;；,，、]+$/u;

/** Keeps the title request small no matter how much the first prompt carried. */
export function sessionTitlePromptText(prompt: string): string {
  const normalized = prompt.replace(/\r\n?/g, "\n").trim();
  const chars = Array.from(normalized);
  return chars.length <= SESSION_TITLE_PROMPT_MAX_CHARS
    ? normalized
    : chars.slice(0, SESSION_TITLE_PROMPT_MAX_CHARS).join("");
}

function stripWrappingQuotes(raw: string): string {
  let text = raw.trim();
  while (text.length >= 2 && OPENING_QUOTES.includes(text[0]!) && CLOSING_QUOTES.includes(text[text.length - 1]!)) {
    text = text.slice(1, -1).trim();
  }
  return text;
}

function stripTitleDecoration(raw: string): string {
  let text = raw.trim();
  for (;;) {
    const previous = text;
    text = text.replace(/^#{1,6}\s+/u, "").replace(/^[-*•]\s+/u, "").replace(TITLE_LABEL_PREFIX, "");
    if (text.length > 4 && ((text.startsWith("**") && text.endsWith("**")) || (text.startsWith("__") && text.endsWith("__")))) {
      text = text.slice(2, -2).trim();
    }
    if (text.length > 2 && text.startsWith("`") && text.endsWith("`")) {
      text = text.slice(1, -1).trim();
    }
    text = stripWrappingQuotes(text);
    if (text === previous) return text;
  }
}

/**
 * Turns one raw model reply into the stored title, or `undefined` when the
 * reply carries nothing usable. The parser is deliberately forgiving of
 * common model decoration (labels, markdown, quotes) and strict about shape:
 * one line, bounded length, no trailing punctuation.
 */
export function normalizeGeneratedTitle(raw: string): string | undefined {
  const unfenced = raw.replace(/\r\n?/g, "\n")
    .replace(/^\s*```[A-Za-z0-9_-]*[ \t]*\n?/u, "")
    .replace(/\n?[ \t]*```\s*$/u, "");
  const firstLine = unfenced.split("\n").find(line => line.trim().length > 0);
  if (firstLine === undefined) return undefined;

  let title = stripTitleDecoration(firstLine.trim());
  title = title.replace(/\s+/gu, " ").trim();
  title = title.replace(TRAILING_PUNCTUATION, "").trim();
  title = stripTitleDecoration(title);
  if (title.length === 0) return undefined;

  const chars = Array.from(title);
  if (chars.length > SESSION_TITLE_MAX_CHARS) {
    title = chars.slice(0, SESSION_TITLE_MAX_CHARS).join("").trim();
  }
  return title.length === 0 ? undefined : title;
}

export function buildSessionTitleRequest(model: string, prompt: string): ProviderRequest {
  return {
    attemptId: "session-title",
    model,
    messages: [
      { role: "system", content: SESSION_TITLE_INSTRUCTION },
      { role: "user", content: `First user message:\n${sessionTitlePromptText(prompt)}` },
    ],
    tools: [],
  };
}

export type SessionTitleTask = {
  /** Resolves once the request settled (title delivered, failed, or aborted). Never rejects. */
  readonly settled: Promise<void>;
  /** Aborts an in-flight request; idempotent. */
  readonly abort: () => void;
};

/**
 * Starts the title request without blocking the turn. `onTitle` runs at most
 * once, on a normal non-truncated stop with non-empty normalized text.
 */
export function startSessionTitleGeneration(input: {
  readonly provider: ProviderPort;
  readonly model: string;
  readonly prompt: string;
  readonly onTitle: (title: string) => void;
  readonly signal?: AbortSignal;
}): SessionTitleTask {
  const local = new AbortController();
  const signal = input.signal === undefined ? local.signal : AbortSignal.any([input.signal, local.signal]);
  const request = buildSessionTitleRequest(input.model, input.prompt);

  const settled = (async () => {
    let text = "";
    try {
      if (signal.aborted) return;
      for await (const event of input.provider.stream(request, signal)) {
        if (event.type === "text_delta") {
          text += event.text;
          continue;
        }
        if (event.type === "error" || event.type === "cancel_ack") return;
        if (event.type === "finish") {
          if (event.reason !== "stop" || event.requiresFollowUp) return;
          const title = normalizeGeneratedTitle(text);
          if (title !== undefined && !signal.aborted) input.onTitle(title);
          return;
        }
      }
    } catch {
      // Best-effort side layer: a provider failure leaves the caller's fallback title in place.
    }
  })();

  return { settled, abort: () => local.abort() };
}