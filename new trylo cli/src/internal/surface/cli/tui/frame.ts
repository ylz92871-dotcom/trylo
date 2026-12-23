import { wrapLine } from "./columns.js";
import { replyLines } from "./markdown.js";
import { compactToolRows } from "./tool-view.js";
import { timelineRows } from "./event-timeline.js";
import { singleLine } from "./text.js";
import { statusBar } from "./status-bar.js";
import type { TuiLine, TuiState } from "./state.js";
import { noPaint, type TuiPaint } from "./theme.js";
export { displayWidth, wrapLine } from "./columns.js";

/** Wrap raw content before applying terminal styles. Only live rows will be repainted. */

export const DEFAULT_WIDTH = 80;
/** Below this a terminal is unreadable; clamp instead of wrapping to slivers. */
const MIN_WIDTH = 10;

/**
 * `paint` is a parameter rather than a property of the state because colour is
 * a fact about the terminal, not about the turn: the same state renders with
 * sequences on a terminal and without them in a pipe or under `NO_COLOR`. It
 * defaults to `noPaint`, so every caller that does not ask for colour gets
 * byte-for-byte the frame this renderer always produced.
 */
export function renderFrame(
  state: TuiState,
  width: number,
  paint: TuiPaint = noPaint,
  tick = 0,
): string {
  const columns = columnsOf(width);
  const body = visibleLines(state, 0, columns).flatMap((line) =>
    paintedLines(line, columns, paint),
  );
  const bar = paint("muted", statusBar(state, columns, tick));
  return [...body, "", bar, ""].join("\n");
}

function visibleLines(state: TuiState, before: number, columns: number): ReadonlyArray<TuiLine> {
  const stable = compactToolRows(state.lines.slice(before));
  return state.pending ? [...stable, ...replyLines(state.pending.text, columns)] : stable;
}

/**
 * Wrap first, then paint: the order is the whole safety argument.
 *
 * `wrapLine` measures columns, and an escape sequence has none of its own — so
 * a line painted *before* wrapping would be measured wider than it looks and
 * wrapped in the wrong place, and a line wrapped after painting could have its
 * closing sequence pushed onto the next row. Painting each already-wrapped row
 * keeps both halves of every sequence on the same row and keeps the column
 * count honest.
 */
function paintedLines(line: TuiLine, columns: number, paint: TuiPaint): ReadonlyArray<string> {
  const text = decorate(line).split("\n").map(singleLine).join("\n");
  return wrapLine(text, columns).map((row, index) => {
    if (line.tool?.kind !== "result") return paint(line.tone, row);
    const split = index === 0 ? line.tool.label.length : 0;
    return paint(line.tone, row.slice(0, split)) + paint("tool", row.slice(split));
  });
}

/**
 * The marker a line carries in its text, not in its colour.
 *
 * The person's own words get `> `, which is what the prompt they typed after
 * already looks like, and it survives a terminal with no colour and a frame
 * copied into a chat window. Nothing else is marked: the model's answer is
 * most of the screen, and prefixing it would prefix everything.
 */
function decorate(line: TuiLine): string {
  return line.tone === "user" ? `> ${line.text}` : line.text;
}

/**
 * One turn's own lines — everything from `before` on — as the live region the
 * shell repaints (WP D3).
 *
 * The status bar is optional because the two paints want different things: a
 * paint *during* a turn carries the bar so iteration and tool progress are
 * visible while the model is still talking, while the paint that settles the
 * turn leaves only content, so the shell's next prompt draws the bar exactly
 * once, as it always did.
 */
export function renderTurnBody(
  state: TuiState,
  before: number,
  width: number,
  withStatus: boolean,
  paint: TuiPaint = noPaint,
  tick = 0,
  layout: "inline" | "conversation" = "inline",
): string {
  const columns = columnsOf(width);
  const lines = visibleLines(state, before, columns);
  const content = lines.flatMap((line, index) => {
    if (layout === "conversation") {
      const activity = timelineRows(line, state, columns, tick, paint);
      if (activity !== undefined) {
        const previous = lines[index - 1];
        const gap = previous && !previous.tool && !previous.preview && !previous.milestone && previous.tone !== "reasoning";
        return gap && activity.length ? ["", ...activity] : activity;
      }
    }
    const rows = paintedLines(line, columns, paint);
    if (layout !== "conversation" || !line.startsReply) return rows;
    const gap = index > 0 ? [""] : [];
    return [...gap, paint("accent", "Trylo"), ...rows];
  });

  if (!withStatus) {
    return content.join("\n");
  }

  return [...content, paint("muted", statusBar(state, columns, tick))].join("\n");
}

function columnsOf(width: number): number {
  return width < MIN_WIDTH ? MIN_WIDTH : width;
}
