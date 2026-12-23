/**
 * The REPL's slash command table.
 *
 * One table, three jobs: what `/help` prints, which tokens are commands at all,
 * and — the part that matters — which inputs are *not* prompts. An unrecognised
 * slash token is reported as unknown and dropped; it is never forwarded to the
 * model as if it were something the user said. That is the whole reason the
 * table exists rather than a chain of `if` bodies: with a chain, a typo silently
 * becomes a prompt, and the only way to notice is to read the transcript.
 *
 * Table-driven, not reflection-driven: aider discovers `cmd_*` methods by
 * inspection, which is neat until a method you did not mean to expose becomes a
 * command. Here a command is a command because it appears in this array.
 */

export type SlashKind =
  | "help"
  | "new"
  | "resume"
  | "model"
  | "connect"
  | "settings"
  | "compact"
  | "status"
  | "usage"
  | "doctor"
  | "mode"
  | "allow"
  | "deny"
  | "revoke"
  | "grants"
  | "details"
  | "diff"
  | "review"
  | "rollback"
  | "exit";

export type SlashCommand = {
  /** With its leading slash, as the user types it. */
  readonly name: string;
  readonly aliases: ReadonlyArray<string>;
  readonly arg?: string;
  readonly summary: string;
  /** Localised keyboard-menu wording where the line REPL has a different summary. */
  readonly menuSummary?: string;
  readonly kind: SlashKind;
};

export const SLASH_COMMANDS: ReadonlyArray<SlashCommand> = [
  { name: "/help", aliases: ["/?"], summary: "查看命令与快捷键", kind: "help" },
  { name: "/new", aliases: [], summary: "开始新会话", kind: "new" },
  { name: "/resume", aliases: [], arg: "[session-id]", summary: "选择并恢复会话", kind: "resume" },
  { name: "/model", aliases: ["/models"], arg: "[model-id]", summary: "更换模型（开启新会话）", kind: "model" },
  { name: "/connect", aliases: [], arg: "[edit <id>]", summary: "添加或编辑模型连接", kind: "connect" },
  { name: "/settings", aliases: [], summary: "查看当前连接与配置，修改设置", kind: "settings" },
  { name: "/compact", aliases: [], summary: "summarise the history and keep going", menuSummary: "压缩上下文，继续当前会话", kind: "compact" },
  { name: "/status", aliases: [], summary: "session id, provider, model, budget", menuSummary: "查看会话、服务、模型与预算", kind: "status" },
  { name: "/usage", aliases: ["/cost"], summary: "tokens and time the last turn took", menuSummary: "查看上一轮的用量和耗时", kind: "usage" },
  { name: "/doctor", aliases: [], summary: "check config, provider and credentials", menuSummary: "检查配置、服务与凭据", kind: "doctor" },
  { name: "/mode", aliases: [], arg: "[read-only|confirm|auto-edit]", summary: "选择操作权限", kind: "mode" },
  { name: "/allow", aliases: [], arg: "<tool>", summary: "approve a whole tool for this session", menuSummary: "本次会话始终允许该工具", kind: "allow" },
  { name: "/deny", aliases: [], arg: "<tool>", summary: "deny a whole tool for this session", menuSummary: "本次会话禁用该工具", kind: "deny" },
  { name: "/revoke", aliases: [], arg: "<tool>", summary: "forget a tool's allow/deny and its calls", menuSummary: "撤销工具及其调用的授权或禁用", kind: "revoke" },
  { name: "/grants", aliases: [], arg: "[revoke <pattern>]", summary: "show permissions, or revoke one grant", menuSummary: "查看权限或撤销一项授权", kind: "grants" },
  { name: "/details", aliases: [], arg: "[last|<n>|call-id]", summary: "show a tool result in full", menuSummary: "展开完整工具结果", kind: "details" },
  { name: "/diff", aliases: [], summary: "show the workspace diff, untracked files included", menuSummary: "查看工作区改动，含未跟踪文件", kind: "diff" },
  { name: "/review", aliases: [], arg: "[<n>|<turn-id>]", summary: "review one turn: tools, files, checkpoints, problems", menuSummary: "回顾一轮的工具、文件、检查点和问题", kind: "review" },
  { name: "/rollback", aliases: [], arg: "<n>", summary: "preview returning to the nth user message", menuSummary: "预览回退到第 n 条用户消息", kind: "rollback" },
  { name: "/exit", aliases: ["/quit"], summary: "leave the REPL", menuSummary: "退出 Trylo", kind: "exit" },
];

export function isSlashInput(input: string): boolean {
  return input.startsWith("/");
}

/**
 * Tab completion for command names.
 *
 * A person who cannot remember whether it is `/usage` or `/cost` has two
 * options without this: guess, or open `/help`. Both cost more than a Tab.
 * Only the token being typed is completed — a partial word in the middle of
 * a line is left alone, because replacing it would rewrite what they said.
 *
 * Shaped for `readline`'s completer contract: `[completions, originalLine]`.
 */
export function slashCompleter(line: string): [ReadonlyArray<string>, string] {
  const token = line.trimStart();
  if (!token.startsWith("/")) {
    return [[], line];
  }

  const names = SLASH_COMMANDS.map((command) => command.name).filter((name) =>
    name.startsWith(token),
  );

  // One hit and the shell would replace the whole line, so it is returned
  // alone; several and the shell shows the list instead.
  return [names, line];
}

/** Matches on the primary name and on aliases. `/resume` and `/resume x` both hit. */
export function findSlashCommand(token: string): SlashCommand | undefined {
  return SLASH_COMMANDS.find(
    (command) => command.name === token || command.aliases.includes(token),
  );
}

export type SlashInvocation = {
  readonly command: SlashCommand;
  /** Everything after the command token, trimmed. Empty when none was given. */
  readonly arg: string;
};

export type SlashParse =
  | { readonly kind: "not_a_command" }
  | { readonly kind: "known"; readonly invocation: SlashInvocation }
  | { readonly kind: "unknown"; readonly token: string };

/**
 * Classify one REPL line.
 *
 * `not_a_command` is a prompt. `unknown` is a slash token this build does not
 * know, which the caller must report rather than send. The distinction is the
 * contract the table exists to hold.
 */
export function parseSlash(input: string): SlashParse {
  if (!isSlashInput(input)) {
    return { kind: "not_a_command" };
  }

  const trimmed = input.trim();
  const firstSpace = /[\t ]/.exec(trimmed)?.index ?? trimmed.length;
  const token = trimmed.slice(0, firstSpace);
  const command = findSlashCommand(token);
  if (command === undefined) {
    return { kind: "unknown", token };
  }

  return { kind: "known", invocation: { command, arg: trimmed.slice(firstSpace).trim() } };
}

/**
 * The keys worth knowing, printed under the command list.
 *
 * Keep shortcuts in one table for both the line REPL and the TUI.
 */
export const SLASH_KEYS: ReadonlyArray<readonly [key: string, description: string, menu: string]> = [
  ["\\ + enter", "continue on the next line", "换行"],
  ["up / down", "walk back through what you typed", "浏览历史输入"],
  ["tab", "complete a command name", "补全命令"],
  ["ctrl-r", "search input history", "搜索历史输入"],
  ["ctrl-g", "edit the draft in your editor", "用外部编辑器修改草稿"],
  ["ctrl-c", "stop this turn; twice to leave", "中断本轮，连按两次退出"],
];

/** The widest key plus a gutter, so every description starts on one column. */
function keyLines(): ReadonlyArray<string> {
  const wide = Math.max(...SLASH_KEYS.map(([key]) => key.length)) + 2;
  return SLASH_KEYS.map(([key, what]) => `  ${key.padEnd(wide)}${what}`);
}

export function slashHelpText(): string {
  const rows = SLASH_COMMANDS.map((command) => {
    const arg = command.arg === undefined ? "" : ` ${command.arg}`;
    return { left: `  ${command.name}${arg}`, summary: command.summary };
  });
  // Padded to the widest command, not to a guessed width: `/resume` takes an
  // argument and is longer than the rest, and a fixed column pushes its
  // summary hard against the name.
  const wide = Math.max(...rows.map((row) => row.left.length));
  const lines = rows.map((row) => `${row.left.padEnd(wide)}  ${row.summary}`);

  return ["commands:", ...lines, "", "keys:", ...keyLines()].join("\n");
}
