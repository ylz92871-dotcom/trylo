import type { CliStreamEvent } from "../../protocol/cli-stream.js";
import { singleLine } from "./tui/text.js";
import { stripAnsi } from "./tui/theme.js";

export const memberPhase = {
  running: "运行中", waiting: "等待中", done: "已完成", failed: "失败", cancelled: "已取消",
} as const;

function plain(text: string): string {
  return singleLine(stripAnsi(text)).trim();
}

const approvalNotices = new Map([
  ["permission_user_denied", "你已拒绝这次操作，工具未执行。"],
  ["permission_policy_denied", "当前权限策略不允许这次操作，工具未执行。"],
  ["permission_remembered_denial", "当前会话已停用此工具。"],
  ["permission_input_closed", "审批输入已关闭，操作未执行。"],
]);

/** The same warning may include its own code in the provider's message. */
export function terminalWarning(event: Extract<CliStreamEvent, { type: "warning" }>): string {
  if (event.code === "permission_user_cancelled") return "已取消授权，本轮停止，操作未执行。";

  const code = plain(event.code);
  const message = approvalNotices.get(event.code) ?? plain(event.message);
  if (code === "model_fallback") {
    const models = /^Primary model (.+) failed transiently; retrying once on (.+)\.$/.exec(message);
    if (models) return `主模型 ${models[1]} 暂时不可用，正在切换到 ${models[2]} 重试一次。`;
  }
  let detail = message === code ? "" : message;
  for (const separator of [" - ", ":", "："]) {
    const prefix = code + separator;
    if (detail.startsWith(prefix)) {
      detail = detail.slice(prefix.length).trim();
      break;
    }
  }
  return ["警告", code, detail].filter(Boolean).join(" · ");
}

export function terminalCompact(event: Extract<CliStreamEvent, { type: "compact" }>): string {
  if (event.status === "started") return "正在压缩上下文…";
  if (event.status === "failed") return `上下文压缩失败  ${plain(event.reason)}`.trimEnd();
  return "上下文已压缩" + (event.tokensBefore !== undefined && event.tokensAfter !== undefined
    ? `  ${event.tokensBefore} → ${event.tokensAfter} tokens` : "");
}
