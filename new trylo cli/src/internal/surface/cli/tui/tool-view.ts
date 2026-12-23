import type { CliStreamEvent } from "../../../protocol/cli-stream.js";
import type { JsonObject } from "../../../protocol/envelope.js";
import { displayWidth } from "./columns.js";
import { moreToolLines, quotedOutput } from "./diff-view.js";
import type { TuiLine } from "./state.js";
import type { TaskTodo } from "./task-activity.js";
import { durationText, fitText, singleLine } from "./text.js";

type ToolRequest = Extract<CliStreamEvent, { type: "tool_use" }>;
type ToolResult = Extract<CliStreamEvent, { type: "tool_result" }>;

const ACTIONS = new Map([
  ["read_file", "读取"], ["write_file", "写入"], ["edit_file", "编辑"],
  ["apply_patch", "应用补丁"], ["list_files", "列出目录"], ["find_files", "查找文件"],
  ["search_text", "搜索文本"], ["glob_files", "匹配文件"], ["run_shell", "执行命令"],
  ["view_image", "查看图片"], ["read_pdf", "读取 PDF"], ["read_notebook", "读取笔记本"],
  ["notebook_edit", "编辑笔记本"], ["web_fetch", "获取网页"], ["web_search", "搜索网页"],
  ["ask_user_question", "提问"], ["request_user_input_async", "异步提问"],
  ["answer_user_question", "提交回答"], ["exit_plan_mode", "提交计划"],
  ["todo_write", "更新待办"], ["todo_read", "查看待办"],
  ["create_goal", "创建目标"], ["get_goal", "查看目标"], ["update_goal", "更新目标"],
  ["task_create", "创建任务"], ["task_update", "更新任务"], ["task_list", "查看任务清单"], ["task_get", "查看任务"],
  ["workflow_progress", "查看工作流进度"], ["workflow_record_step", "记录检查点"],
]);

export function actionLabel(name: string): string {
  return ACTIONS.get(name) ?? (name === "?" ? "工具调用" : singleLine(name));
}

function action(name: string, input: JsonObject | undefined): string {
  const label = actionLabel(name);
  if (input === undefined) return label;

  const path = input.path ?? input.file_path;
  const target = path ?? input.command ?? input.program ?? input.url;
  const pattern = name === "search_text" || name === "glob_files" ? input.pattern : undefined;
  const query = name === "find_files" || name === "web_search" ? input.query : undefined;
  const parts = [pattern ?? query, target].filter((part): part is string => typeof part === "string");
  const summary = singleLine(parts.join(" · ")).replace(/\s+/g, " ").trim();

  if (summary.length === 0) return label;

  // Deep paths frequently share every directory except the file name.
  const preview = fitText(summary, 120);
  if (typeof path !== "string" || preview === summary) return `${label} ${preview}`;

  const tail = Array.from(summary).slice(-32).join("");
  return `${label} ${fitText(summary, 120 - displayWidth(tail))}${tail}`;
}

export function toolRequestLine(event: ToolRequest): TuiLine {
  return {
    tone: "tool",
    text: `› ${action(event.name, event.input)}`,
    tool: { kind: "request", id: event.toolCallId },
  };
}

/** Only the still-editable slice can coalesce. Each result can also stand alone. */
export function compactToolRows(lines: ReadonlyArray<TuiLine>): ReadonlyArray<TuiLine> {
  const requests = new Map<string, number>();
  const paired = new Set<number>();
  for (const [index, line] of lines.entries()) {
    const tool = line.tool;
    if (!tool) continue;
    if (tool.kind === "request") requests.set(tool.id, index);
    else {
      const request = requests.get(tool.id);
      if (request !== undefined) paired.add(request);
      requests.delete(tool.id);
    }
  }
  return lines.filter((_, index) => !paired.has(index));
}

/** The journal emits succeeded. Earlier question and plan streams use success. */
export function toolSucceeded(status: string): boolean {
  return status === "succeeded" || status === "success";
}

export function outcomeOf(event: ToolResult): TuiLine {
  if (toolSucceeded(event.status)) return { tone: "success", text: "✓ 完成" };
  if (event.status === "cancelled") return { tone: "system", text: "– 已取消" };
  if (event.status === "unknown") return { tone: "warning", text: "? 结果未知" };

  // A permission refusal is delivered as a failed call with a structured code.
  if (event.status === "denied" || (event.status === "failed" &&
    (event.code === "permission_denied" || event.code === "review_denied"))) {
    return { tone: "warning", text: "× 已拒绝" };
  }
  if (event.status === "failed" || event.status === "error") return { tone: "danger", text: "× 失败" };

  return { tone: "tool", text: `· ${singleLine(event.status) || "状态未知"}` };
}

export function toolResultLines(
  event: ToolResult,
  name: string,
  input: JsonObject | undefined,
  panel: ReadonlyArray<TuiLine>,
  managed = false,
  todos?: readonly TaskTodo[],
): ReadonlyArray<TuiLine> {
  const outcome = outcomeOf(event);
  const target = action(name, input);
  const parts = [`${outcome.text}  ${target}`];
  const elapsed = event.durationMs === undefined ? "" : durationText(event.durationMs);
  if (elapsed) parts.push(elapsed);
  if (event.truncated) parts.push("输出已截断");

  const preview = panel.length ? panel : quotedOutput(event.output);
  const summary = panel.length || !toolSucceeded(event.status) ? "" : summaryOf(name, event, managed, todos);
  const diagnostic = event.code === "isolation_helper_protection_failed" || event.message?.startsWith("isolation_helper_protection_failed:")
    ? "隔离环境启动失败，命令未执行。" + (event.message?.includes("SeSecurityPrivilege") ? "缺少 SeSecurityPrivilege。" : "") + "  /details"
    : event.message;

  return [
    { tone: outcome.tone, text: parts.join("  ·  "), tool: {
      kind: "result", id: event.toolCallId, label: outcome.text, elapsed, target,
      summary: [summary, event.truncated ? "输出已截断" : ""].filter(Boolean).join(" · "),
    } },
    ...failureLines(diagnostic).map((line): TuiLine => ({ ...line, preview: "visible" })),
    ...preview.map((line): TuiLine => ({ ...line, preview: summary ? "folded" : "visible" })),
  ];
}

/** Only replace routine successful reads. Patches, decisions and diagnostics stay visible. */
function summaryOf(name: string, event: ToolResult, managed: boolean, todos?: readonly TaskTodo[]): string {
  if (managed) return "/tasks · /details";
  if (todos) {
    const complete = todos.filter(todo => todo.status === "completed").length;
    const active = todos.find(todo => todo.status === "in_progress");
    return [complete + "/" + todos.length, active?.activeForm || active?.content, "/todos"].filter(Boolean).join(" · ");
  }
  if (name !== "read_file" || !event.output.trim() || event.truncated) return "";
  return event.output.trimEnd().split("\n").length + " 行 · /details";
}

/** Preserve multiline diagnostics up to the preview fold. /details has the rest. */
const MAX_FAILURE_LINES = 4;

function failureLines(message: string | undefined): ReadonlyArray<TuiLine> {
  if (message === undefined) return [];

  const rows = message.replaceAll("\r\n", "\n").split("\n")
    .map(row => row.trimEnd()).filter(row => row.trim().length > 0);
  const shown = rows.slice(0, MAX_FAILURE_LINES);
  const hidden = rows.length - shown.length;

  if (hidden > 0) shown.push(moreToolLines(hidden));
  return shown.map(row => ({ tone: "warning", text: `   ! ${row}` }));
}
