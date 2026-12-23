import { displayWidth } from "./columns.js";

/** Pasted text, identifiers and file names never own the terminal cursor. */
export function singleLine(text: string): string {
  return text.replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
}

/** Clip on terminal columns; every panel uses the same CJK width contract. */
export function fitText(text: string, columns: number): string {
  const width = Math.max(0, columns);
  if (displayWidth(text) <= width) return text;

  if (width === 0) return "";

  let result = "";
  let used = 0;

  for (const character of text) {
    const size = displayWidth(character);
    if (used + size > width - 1) break;
    result += character;
    used += size;
  }

  return `${result}…`;
}

export function projectName(path: string): string {
  return singleLine(path.replaceAll("\\", "/").replace(/\/$/, "").split("/").at(-1) || path);
}

export function durationText(ms: number): string {
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}
