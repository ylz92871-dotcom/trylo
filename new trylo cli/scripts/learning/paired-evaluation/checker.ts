import { isDeepStrictEqual } from "node:util";
import type { Rule, Task } from "./fixtures/tasks.js";

export type Terminal = "completed" | "not_started" | "timeout" | "failed" | "no_result" | "cancelled" | "unknown";

export function manifest(items: readonly unknown[], rule: Rule = "normalize") {
  const normalized: string[] = [], rejected: unknown[] = [];
  const accepted = rule === "caseSensitive" ? /^[A-Za-z][A-Za-z0-9_]{2,11}$/ : /^[a-z][a-z0-9_]{2,11}$/;
  for (const value of items) {
    const text = typeof value === "string" ? value.trim() : "";
    const key = rule === "caseSensitive" ? text : text.toLowerCase();
    if (!accepted.test(key)) rejected.push(value);
    else if (rule === "retainDuplicates" || !normalized.includes(key)) normalized.push(key);
  }
  return { normalized, rejected };
}

export function oracle({ rule, items }: Task) {
  if (rule === "count") {
    const strings = items.filter(item => typeof item === "string").length;
    return { strings, others: items.length - strings };
  }
  if (rule !== "posted") return manifest(items, rule);

  const sums = new Map<string, number>();
  for (const row of items) {
    if (!row || typeof row !== "object" || !("state" in row) || row.state !== "posted") continue;
    if (!("sku" in row && typeof row.sku === "string" && "qty" in row && typeof row.qty === "number")) {
      throw new Error("bad posted fixture");
    }
    const key = row.sku.trim().toLowerCase();
    sums.set(key, (sums.get(key) ?? 0) + row.qty);
  }
  return { totals: [...sums.keys()].sort().map(sku => ({ sku, quantity: sums.get(sku) })) };
}

// Only report positions. No literal, prompt or hidden model text leaves the checker.
function trimmedRejections(expected: unknown, parsed: unknown) {
  if (!expected || typeof expected !== "object" || !("rejected" in expected) || !Array.isArray(expected.rejected)
    || !parsed || typeof parsed !== "object" || !("rejected" in parsed) || !Array.isArray(parsed.rejected)) return [];
  const received: unknown[] = parsed.rejected;
  const indices = expected.rejected.flatMap((value: unknown, index) =>
    typeof value === "string" && value !== value.trim() && value.trim() === received[index] ? [index] : []);
  return isDeepStrictEqual({ ...parsed, rejected: expected.rejected }, expected) &&
    received.length === expected.rejected.length && expected.rejected.every((value: unknown, index) =>
      indices.includes(index) || isDeepStrictEqual(value, received[index])) ? indices : [];
}

// Only the complete final answer can pass. A single fenced payload is diagnostic.
export function check(expected: unknown, final: string | null, terminal: Terminal) {
  if (!final?.trim()) return { content: null, format: null, pass: false, error: terminal === "completed" ? "no_result" : terminal };
  const fence = /^\s*\x60{3}(?:json)?\s*([\s\S]*?)\s*\x60{3}\s*$/i.exec(final);
  let parsed: unknown;
  try {
    parsed = JSON.parse(fence?.[1] ?? final);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return { content: false, format: false, pass: false, error: "invalid_json" };
  }

  const content = isDeepStrictEqual(parsed, expected);
  const format = !fence;
  const error = terminal !== "completed" ? terminal : !content ? "content" : !format ? "format" : null;
  const trimmed = content ? [] : trimmedRejections(expected, parsed);
  return { content, format, pass: error === null, error, ...(trimmed.length ? { trimmed } : {}) };
}
