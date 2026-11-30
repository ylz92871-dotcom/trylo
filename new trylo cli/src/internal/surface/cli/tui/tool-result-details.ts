import { type ToolResultEntry } from "./state.js";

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
