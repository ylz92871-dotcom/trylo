import type { CliFileMutation } from "../../../protocol/cli-stream.js";
import { memberPhase as MEMBER } from "../terminal-event-text.js";
import { choose } from "./choose.js";
import { toneOfDiffRow } from "./diff-view.js";
import type { TuiIo } from "./io.js";
import { writePanel } from "./panel-text.js";
import type { TaskActivity, TaskMember, TaskTodo } from "./task-activity.js";
import { durationText, fitText, singleLine } from "./text.js";
import type { TuiPaint } from "./theme.js";
import { actionLabel } from "./tool-view.js";

type Category = "agents" | "changes" | "todos";
type Write = (tone: Parameters<TuiPaint>[0], text: string) => void;
type Item = { label: string; detail: string; show(write: Write): void };

const REPORT = { progress: "进展", blocked: "受阻", ready: "就绪" };
const TODO = { pending: "待处理", in_progress: "进行中", completed: "已完成" };
const CHANGE = { created: "新建", overwritten: "覆盖", patched: "修改", deleted: "删除", moved: "移动" };
const EMPTY = { agents: "暂无团队成员记录", changes: "暂无文件变更或媒体产物记录", todos: "暂无待办事项" };

function memberStatus(member: TaskMember): string {
  if (member.parked) return "已暂存";
  if (member.historical && member.kind !== "end") return "上次" + MEMBER[member.status];
  return MEMBER[member.status];
}

function memberAction(member: TaskMember): string | undefined {
  const tool = member.activity;
  if (!tool) return undefined;
  const name = tool.tool ? actionLabel(tool.tool) : "工具";
  return tool.kind === "result" ? name + (tool.ok ? "成功" : "未成功") : name;
}

function todoProgress(todos: readonly TaskTodo[]): string {
  const done = todos.filter(item => item.status === "completed").length;
  return `待办 ${done}/${todos.length}`;
}

function focusedMember(members: readonly TaskMember[]): TaskMember | undefined {
  return members.find(item => !item.historical && item.status === "waiting")
    ?? members.find(item => !item.historical && item.status === "running");
}

function teamProgress(members: readonly TaskMember[]): string {
  const active = focusedMember(members);
  const counts = new Map<string, number>();
  if (active) counts.set(memberStatus(active), 0);
  for (const member of members) {
    const status = memberStatus(member);
    counts.set(status, (counts.get(status) ?? 0) + 1);
  }

  const states = [...counts].map(([status, count]) => counts.size === 1 ? status : `${status} ${count}`);
  if (active) {
    const name = active.displayName ?? active.memberId ?? active.agentType;
    const action = active.status === "running" && memberAction(active);
    if (name) states.push(name);
    if (action) states.push(action);
  }
  return [`团队 ${members.length} 人`, ...states].join(" · ");
}

/** A compact, single-row description for both the overview and the live footer. */
export function taskActivityDetails(activity: TaskActivity | undefined, kind: Category): string {
  if (kind === "changes") {
    const { fileCount, mediaCount } = activity?.changes ?? {};
    return [fileCount && `文件变更 ${fileCount} 次`, mediaCount && `媒体 ${mediaCount} 件`].filter(Boolean).join(" · ");
  }
  if (kind === "agents") {
    return activity?.members?.size ? fitText(singleLine(teamProgress([...activity.members.values()])), 76) : "";
  }
  if (!activity?.todos?.length) return "";

  const active = activity.todos.find(item => item.status === "in_progress");
  const label = todoProgress(activity.todos);
  return active ? fitText(singleLine(`${label} · ${active.activeForm || active.content}`), 76) : label;
}

export function taskActivitySummary(activity: TaskActivity): readonly string[] {
  const working = activity.todos?.some(todo => todo.status === "in_progress");
  const teamFirst = activity.members && [...activity.members.values()].some(member =>
    !member.historical && (member.status === "waiting" || (!working && member.status === "running")));
  const categories: Category[] = teamFirst ? ["agents", "todos", "changes"] : ["todos", "agents", "changes"];
  return categories.map(kind => taskActivityDetails(activity, kind)).filter(Boolean);
}

function memberItem(member: TaskMember): Item {
  const name = member.displayName ?? member.memberId ?? member.id;
  const status = memberStatus(member);
  const action = memberAction(member);
  const label = `${status}  ${name}`;
  const report = member.report && `成员报告 · ${REPORT[member.report.state]}  ${member.report.text}`;
  const current = member.error || member.result || report || action || member.prompt;
  const detail = [member.agentType, current].filter(Boolean).join(" · ");

  return { label, detail, show(write) {
    const round = member.round === undefined ? "" : ` · 第 ${member.round} 轮`;
    write("accent", [name, member.agentType].filter(Boolean).join(" · ") + round);
    write(member.status === "failed" ? "danger" : "strong", status);
    if (member.prompt) write("assistant", `分工  ${member.prompt}`);
    if (action) write("tool", `最近工具  ${action}`);
    if (member.delivery) write("muted", member.delivery.state === "answered" ? "已答复本轮消息" : "已开始处理本轮消息");
    if (report) write(member.report?.state === "blocked" ? "warning" : "assistant", report);
    if (member.result) write("assistant", `答复  ${member.result}`);
    if (member.error) write("danger", `错误  ${member.error}`);

    const budget = member.budget;
    if (budget) {
      const limit = budget.tokenLimit === undefined ? "" : ` / ${budget.tokenLimit}`;
      write("muted", `已用 ${budget.tokensUsed}${limit} tokens`);
      if (budget.timeRemainingMs !== undefined) write("muted", `记录时剩余 ${durationText(budget.timeRemainingMs)}`);
    }
    if (member.teamRunId) write("muted", `团队  ${member.teamRunId}`);
    if (member.memberId && member.memberId !== name) write("muted", `成员  ${member.memberId}`);
    if (member.id !== name) write("muted", `执行 ID  ${member.id}`);
    if (member.taskId && member.taskId !== member.id) write("muted", `任务  ${member.taskId}`);
    if (member.resumedFrom) write("muted", `接续自  ${member.resumedFrom}`);
  } };
}

function todoItem(todo: TaskTodo, index: number): Item {
  const label = `${index + 1}  ${TODO[todo.status]}`;
  const active = todo.status === "in_progress" && todo.activeForm;
  return { label, detail: todo.content, show(write) {
    write(todo.status === "completed" ? "success" : "accent", label);
    write("assistant", todo.content);
    if (active && active !== todo.content) write("tool", active);
  } };
}

function mutationItem(file: CliFileMutation, tool: string): Item {
  const label = CHANGE[file.kind];
  const detail = file.from ? `${file.from} → ${file.path}` : file.path;
  return { label, detail, show(write) {
    write("accent", `${label}  ${detail}`);
    write("muted", tool);
    if (file.preview) {
      for (const line of file.preview.split(/\r?\n/)) write(toneOfDiffRow(line), line);
    }
    if (file.truncated) write("warning", "变更预览已截断");
  } };
}

function changeItems(activity: TaskActivity): Item[] {
  const items: Item[] = [];
  for (let batch = activity.changes; batch; batch = batch.previous) {
    const { tool, files, media } = batch;
    for (const file of files) items.push(mutationItem(file, tool));
    for (const artifact of media) {
      const label = artifact.mimeType.startsWith("image/") ? "图片" : "视频";
      items.push({ label, detail: artifact.path, show(write) {
        write("accent", `${label}  ${artifact.path}`);
        write("muted", `${tool} · ${artifact.mimeType} · ${artifact.size} 字节`);
        write("output", `SHA-256  ${artifact.sha256}`);
      } });
    }
  }
  return items;
}

export async function showTaskActivity(io: TuiIo, activity: TaskActivity | undefined, kind: Category): Promise<void> {
  const write: Write = (tone, text) => writePanel(io, text, tone);
  const title = taskActivityDetails(activity, kind);
  if (!activity || !title) return write("muted", EMPTY[kind]);

  const members = kind === "agents" ? [...(activity.members?.values() ?? [])] : [];
  const todos = activity.todos ?? [];
  const items = kind === "todos" ? todos.map(todoItem)
    : kind === "agents" ? members.map(memberItem) : changeItems(activity);
  const focused = focusedMember(members);
  const initial = kind === "todos" ? todos.findIndex(todo => todo.status === "in_progress")
    : focused ? members.indexOf(focused) : 0;
  const selected = await choose(io, {
    title,
    initialId: String(Math.max(initial, 0) + 1),
    items: items.map(({ label, detail }, index) => ({
      id: String(index + 1), label: singleLine(label), detail: singleLine(detail),
    })),
  });
  if (selected !== undefined) items[Number(selected) - 1]?.show(write);
}
