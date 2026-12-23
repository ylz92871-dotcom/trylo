import { displayWidth } from "./columns.js";
import { fitText, singleLine } from "./text.js";

/**
 * The composer's view: the pure half of the input editor (WP23.2).
 *
 * Input is the composer state and the terminal width; output is the rows to
 * draw and where the cursor belongs. No IO and no clock — the same state
 * always renders the same rows, which is what makes the editor testable
 * without a terminal. The composer applies the redraw around these rows.
 *
 * Long lines scroll horizontally, the way a classic line editor does: the row
 * the cursor is on shows a window of the text around the cursor, and a row
 * without a cursor shows the head of its text. A row-level window keeps every
 * row inside the terminal without re-breaking the person's own newlines.
 */

export type ComposerView = {
  /** Buffer text and cursor offset, as the composer holds them. */
  readonly text: string;
  readonly cursor: number;
  /** The prompt on the first row; empty for a continuation or panel row. */
  readonly prompt: string;
  /** An extra row drawn under the buffer (history search), when present. */
  readonly footer: string | undefined;
};

export type ComposedRows = {
  readonly rows: ReadonlyArray<string>;
  /** Cursor placement: row index into `rows`, then columns from the left. */
  readonly cursorRow: number;
  readonly cursorColumn: number;
};

export function renderComposer(view: ComposerView, columns: number): ComposedRows {
  const width = Math.max(columns, 1);
  const lines = view.text.split("\n");
  const before = view.text.slice(0, view.cursor).split("\n");
  const cursorRow = before.length - 1;
  const cursor = displayWidth(singleLine(before[cursorRow] ?? ""));
  let cursorColumn = 0;
  const rows = lines.map((raw, index) => {
    const prefix = fitText(index === 0 ? view.prompt : "… ", width - 1);
    const prefixWidth = displayWidth(prefix);
    const room = width - prefixWidth;
    const line = singleLine(raw);
    if (index !== cursorRow) return prefix + fitText(line, room);

    const window = cursorWindow(line, cursor, room);
    cursorColumn = prefixWidth + window.column;
    return prefix + window.text;
  });

  if (view.footer !== undefined) rows.push(fitText(singleLine(view.footer), width));
  return { rows, cursorRow, cursorColumn };
}

/** A wide glyph at the left cut must move out as a whole, leaving a cell for the caret. */
function cursorWindow(line: string, cursor: number, room: number) {
  let start = 0;
  let skipped = 0;
  const marker = cursor >= room && room > 2 ? "‹" : "";

  for (const char of line) {
    if (cursor - skipped + marker.length < room) break;
    start += char.length;
    skipped += displayWidth(char);
  }

  const column = Math.max(0, cursor - skipped) + marker.length;
  return { text: marker + fitText(line.slice(start), room - marker.length), column };
}

/**
 * The placeholder a large paste leaves in the buffer (WP23.2 / C81).
 *
 * A 4 000-character paste echoed into the frame pushes the conversation off
 * the screen and makes every redraw re-wrap four thousand columns. Legacy
 * solves it the same way: the buffer holds a one-line reference and the full
 * text is restored when the line is submitted. The threshold is legacy's
 * (800 characters or more than a screenful of lines).
 */
export const PASTE_PLACEHOLDER_CHARS = 800;
export const PASTE_PLACEHOLDER_LINES = 16;

export function pastePlaceholder(id: number, text: string): string | undefined {
  const lines = text.split("\n").length;
  if (text.length <= PASTE_PLACEHOLDER_CHARS && lines <= PASTE_PLACEHOLDER_LINES) {
    return undefined;
  }
  return `[Pasted text #${id} +${lines} lines]`;
}

/** The number in `[Pasted text #N …]`, or undefined for other text. */
export function pastePlaceholderId(token: string): number | undefined {
  const match = /^\[Pasted text #(\d+) \+\d+ lines\]$/.exec(token);
  return match === null ? undefined : Number(match[1]);
}
