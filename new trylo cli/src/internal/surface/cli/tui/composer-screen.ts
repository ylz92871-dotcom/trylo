import { displayWidth } from "./columns.js";
import type { ComposerIo } from "./composer-contract.js";
import { stripAnsi } from "./theme.js";

export type ComposerScreen = ReturnType<typeof createComposerScreen>;

/** Only the rows above the physical caret can move the next clear into scrollback. */
export function createComposerScreen(io: ComposerIo) {
  let previous: readonly string[] = [];
  let cursorRow = 0;
  let columns = io.columns();
  let committed = 0;

  // Count only durable scrollback, never live updates. Once it fills the window,
  // the terminal scrolls naturally. Short sessions get a bottom-aligned editor.
  const commit = (text: string): void => {
    const lines = stripAnsi(text).split("\n");
    for (const line of lines.slice(0, -1)) {
      committed += Math.max(1, Math.ceil(displayWidth(line) / Math.max(1, io.columns())));
    }
    io.write(text);
  };

  const clear = (): void => {
    const width = Math.max(1, io.columns());
    let up = cursorRow;
    if (width < columns) {
      for (const row of previous.slice(0, cursorRow)) {
        up += Math.max(0, Math.ceil(displayWidth(stripAnsi(row)) / width) - 1);
      }
    }
    up = Math.min(up, Math.max(0, (io.rows?.() ?? Infinity) - 1));
    io.write((up > 0 ? "\x1b[" + up + "A" : "") + "\r\x1b[J");
    previous = [];
    cursorRow = 0;
  };

  return {
    clear,
    commit,
    isEmpty: () => committed === 0,
    reset: () => {
      previous = [];
      cursorRow = 0;
    },

    draw(content: ReadonlyArray<string>, row: number, column: number, dockFrom?: number): void {
      const free = (io.rows?.() ?? 0) - committed - content.length - 1;
      const gap = dockFrom === undefined ? 0 : Math.max(0, free);
      const rows = gap > 0
        ? [...content.slice(0, dockFrom), ...Array<string>(gap).fill(""), ...content.slice(dockFrom)]
        : content;
      row += gap;
      const nextWidth = io.columns();
      let at = cursorRow;
      let frame = "";

      // Typing normally changes one row. Keep the wordmark, hints and unchanged text still.
      if (previous.length === rows.length && columns === nextWidth) {
        for (const [index, text] of rows.entries()) {
          if (previous[index] === text) continue;
          frame += move(index - at) + "\r\x1b[2K" + text;
          at = index;
        }
      } else {
        clear();
        frame = rows.join("\n");
        at = rows.length - 1;
      }

      io.write(frame + move(row - at) + "\r\x1b[" + (column + 1) + "G");
      cursorRow = row;
      columns = nextWidth;
      previous = rows;
    },
  };
}

function move(delta: number): string {
  return delta === 0 ? "" : "\x1b[" + Math.abs(delta) + (delta < 0 ? "A" : "B");
}
