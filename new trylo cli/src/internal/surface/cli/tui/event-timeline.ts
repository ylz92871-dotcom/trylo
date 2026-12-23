import { displayWidth, wrapLine } from "./columns.js";
import type { TuiLine, TuiState } from "./state.js";
import { spinnerOf } from "./status-bar.js";
import { singleLine } from "./text.js";
import type { TuiPaint } from "./theme.js";

type ToolHeader = NonNullable<TuiLine["tool"]>;
type Tone = Parameters<TuiPaint>[0];

/** Time lives on the right edge. Narrow terminals wrap the label before adding any colour. */
function activity(
  mark: string, tone: Tone, value: string, detail: string, elapsed: string, width: number, paint: TuiPaint,
): string[] {
  const title = singleLine(value);
  const hint = singleLine(detail);
  const indent = displayWidth(mark) + 2;
  const room = Math.max(1, width - indent);
  const line = title + (hint ? "  ·  " + hint : "");
  const aligned = elapsed && displayWidth(line) + elapsed.length + 3 <= room;
  const text = line + (elapsed && !aligned ? "  ·  " + elapsed : "");

  let remaining = title.length;
  return wrapLine(text, room).map((row, index) => {
    const label = index === 0 ? paint(tone, mark) + "  " : " ".repeat(indent);
    const head = row.slice(0, remaining);
    remaining -= head.length;
    const tail = aligned ? " ".repeat(room - displayWidth(row) - elapsed.length) + elapsed : "";
    return label + paint("tool", head) + paint("muted", row.slice(head.length) + tail);
  });
}

function toolHeader(
  line: TuiLine, tool: ToolHeader, state: TuiState, width: number, tick: number, paint: TuiPaint,
): string[] {
  if (tool.kind === "result") {
    const label = line.tone === "success" ? "✓" : tool.label;
    return activity(label, line.tone, tool.target, tool.summary, tool.elapsed, width, paint);
  }

  const pending = state.running && state.toolsInFlight.has(tool.id);
  return activity(pending ? spinnerOf(tick) : "?", pending ? "accent" : "warning", line.text.slice(2),
    pending ? "进行中" : "未收到结果", "", width, paint);
}

function gutter(mark: string, tone: Tone, line: TuiLine, width: number, paint: TuiPaint): string[] {
  const source = line.preview ? line.text.replace(/^   /, "") : line.text;
  const text = source.split("\n").map(singleLine).join("\n");
  return wrapLine(text, width - 3).map((row, index) =>
    paint(tone, index === 0 ? mark : "│") + "  " + paint(line.tone, row));
}

/** Return undefined for regular prose so the Markdown renderer keeps its full width. */
export function timelineRows(
  line: TuiLine, state: TuiState, width: number, tick: number, paint: TuiPaint,
): readonly string[] | undefined {
  if (line.tool) return toolHeader(line, line.tool, state, width, tick, paint);
  if (line.preview === "folded") return [];
  if (line.preview || line.tone === "reasoning") return gutter("│", "muted", line, width, paint);

  if (line.milestone || line.tone === "warning") {
    const mark = line.tone === "danger" ? "×" : line.tone === "warning" ? "!"
      : line.tone === "success" ? "✓" : line.milestone === "agent" ? "↳" : "◇";
    return gutter(mark, line.tone === "tool" ? "accent" : line.tone, line, width, paint);
  }
  return undefined;
}
