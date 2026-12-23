import { SLASH_COMMANDS } from "../slash.js";

/** These commands require the interactive host. Piped REPL syntax and help stay unchanged. */
const work = [
  ["/workflow", "选择、预览与运行工作流", "[名称]", "/workflows"],
  ["/tasks", "任务总览与检查点", "", "/progress"],
  ["/theme", "预览配色或自定义主色与面板色", "[名称或 #主色 [#面板色]]"],
  ["/goal", "设置、继续或取消目标", "[目标]"],
  ["/continue", "继续未完成的工作流或目标"],
  ["/agents", "查看团队成员与子任务", "", "/team"],
  ["/todos", "查看待办与完成情况", "", "/todo"],
  ["/changes", "查看文件改动与生成结果", "", "/files"],
] as const;

export type WorkCommand = typeof work[number][0];

type MenuCommand = {
  readonly name: string;
  readonly summary: string;
  readonly aliases: readonly string[];
  readonly arg?: string;
  readonly menuSummary?: string;
};

const extra = work.map(([name, summary, arg, alias]) => ({
  name, summary, ...(arg ? { arg } : {}), aliases: alias ? [String(alias)] : [],
}));

export const terminalCommands: readonly MenuCommand[] = [
  ...SLASH_COMMANDS.slice(0, 3), ...extra, ...SLASH_COMMANDS.slice(3),
];

export function parseWorkCommand(input: string) {
  const token = input.split(/\s/, 1)[0] ?? "";
  const command = extra.find(item => item.name === token || item.aliases.includes(token));
  return command && { name: command.name, arg: input.slice(token.length).trim() };
}
