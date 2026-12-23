import { type ToolResultEntry } from "./state.js";
import type { TuiIo } from "./io.js";
import { choose } from "./choose.js";
import { writePanel } from "./panel-text.js";
import { singleLine } from "./text.js";
import { outcomeOf } from "./tool-view.js";

/** /details last, call ids and recency shortcuts keep their direct lookup. */
export async function showToolResult(io: TuiIo, results: readonly ToolResultEntry[], arg: string): Promise<void> {
  let ref = arg;
  if (!arg.trim() && io.choose && results.length > 1) {
    const selection = await choose(io, {
      title: "工具记录 · 最近的调用在前",
      items: results.slice().reverse().map((entry, index) => ({
        id: String(index + 1), label: singleLine(entry.target ?? entry.name),
        detail: singleLine([entry.outcome ?? entry.status, entry.elapsed, entry.toolCallId].filter(Boolean).join(" · ")),
      })),
    });
    if (!selection) return;
    ref = selection;
  }
  const entry = findToolResult(results, ref);
  if (!io.choose) {
    const text = entry ? formatToolResultDetails(entry) : "no matching tool result; /details last shows the newest\n";
    io.write(text.split("\n").map(singleLine).join("\n"));
    return;
  }
  if (!entry) return writePanel(io, "未找到工具结果。输入 /details 查看已有记录。", "muted");
  const status = outcomeOf({ type: "tool_result", toolCallId: entry.toolCallId, status: entry.status,
    output: entry.output, truncated: entry.truncated });
  writePanel(io, (entry.outcome ?? status.text) + "  " + (entry.target ?? entry.name), status.tone);
  writePanel(io, [entry.name, entry.toolCallId, entry.elapsed, entry.truncated && "输出已截断"].filter(Boolean).join("  ·  "), "muted");
  if (entry.message) writePanel(io, entry.message, "warning");
  if (entry.output) writePanel(io, entry.output);
  else if (!entry.message) writePanel(io, "无输出", "muted");
}

export function findToolResult(results: ReadonlyArray<ToolResultEntry>, arg: string): ToolResultEntry | undefined {
  const trimmed = arg.trim();
  if (trimmed.length === 0 || trimmed.toLowerCase() === "last") {
    return results.at(-1);
  }

  const index = Number(trimmed);
  if (!Number.isNaN(index) && index >= 1) {
    return results.at(-index);
  }

  return results.find((entry) => entry.toolCallId === trimmed);
}

export function formatToolResultDetails(entry: ToolResultEntry): string {
  const lines = [
    `tool: ${entry.name}`,
    `call id: ${entry.toolCallId}`,
    `status: ${entry.status}`,
  ];

  if (entry.message !== undefined && entry.message.trim().length > 0) {
    lines.push(...labelled("message", entry.message));
  }

  if (entry.output.length === 0) {
    lines.push("output: (empty)");
  } else {
    const count = entry.output.split("\n").length;
    lines.push(`output (${count} lines${entry.truncated ? " (truncated)" : ""}):`);
    lines.push(entry.output);
  }

  return `${lines.join("\n")}\n`;
}

/**
 * A labelled block whose continuation rows align under the label: a tool
 * failure's message is often a command's whole stderr, and a second row
 * starting at column zero would read as another field.
 */
export function labelled(label: string, text: string): ReadonlyArray<string> {
  const rows = text.replaceAll("\r\n", "\n").replace(/\s+$/, "").split("\n");
  const pad = " ".repeat(label.length + 2);
  return rows.map((row, index) => (index === 0 ? `${label}: ${row}` : `${pad}${row}`));
}
