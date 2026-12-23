import { wrapLine } from "./columns.js";
import type { TuiIo } from "./io.js";
import { singleLine } from "./text.js";
import { noPaint, type TuiPaint } from "./theme.js";

/** Keep full details in scrollback. Only their display copy is sanitized. */
export function writePanel(io: TuiIo, text: string, tone: Parameters<TuiPaint>[0] = "assistant"): void {
  const paint = io.paint ?? noPaint;
  const columns = io.size().columns;
  const indent = columns > 12 ? "  " : "";
  const width = Math.max(1, columns - indent.length - 1);
  const rows = text.split(/\r?\n/).flatMap(line => wrapLine(singleLine(line), width));
  io.write(rows.map(row => indent + paint(tone, row)).join("\n") + "\n");
}
