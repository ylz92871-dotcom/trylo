import type { GoalRecord } from "../../../domain/goal.js";
import type { GoalCommand } from "../goal-session.js";
import { choose } from "./choose.js";
import type { TuiIo } from "./io.js";
import { goalPhase } from "./work-progress.js";
import { singleLine } from "./text.js";
import { noPaint } from "./theme.js";

export type GoalSelection = { command: GoalCommand; text: string };

async function budget(io: TuiIo, goal?: GoalRecord): Promise<number | undefined | "cancel"> {
  const raw = (await io.readLine("  总 token 预算（留空沿用原设置，/cancel 返回）  › "))?.trim();
  if (raw === undefined || raw === "/cancel") return "cancel";
  if (raw === "") return undefined;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value <= (goal?.tokensUsed ?? 0) || value < (goal?.tokenBudget ?? 0)) {
    io.write("  请填写大于已用量且不低于原预算的正整数。目标未变更。\n");
    return "cancel";
  }
  return value;
}

export async function goalMenu(io: TuiIo, goal: GoalRecord | undefined, arg: string): Promise<GoalSelection | undefined> {
  const paint = io.paint ?? noPaint;
  const open = goal && goal.status !== "complete" && goal.status !== "cancelled";
  if (goal) {
    io.write("  " + paint("accent", "持续目标 · " + goalPhase[goal.status]) + "\n");
    io.write("  " + singleLine(goal.objective) + "\n");
    io.write("  " + paint("muted", "已用 " + goal.tokensUsed + (goal.tokenBudget ? " / " + goal.tokenBudget : "") + " tokens") + "\n");
    if (goal.blockedReason) io.write("  " + paint("warning", singleLine(goal.blockedReason)) + "\n");
    if (goal.usageUncertain) io.write("  用量待核对，不能直接恢复。\n");
  }
  const action = arg ? (open ? "edit" : "create") : await choose(io, { title: "持续目标", items: [
    ...(open ? [
      { id: "resume", label: "继续目标", detail: "沿用预算或填写新的总量" },
      { id: "edit", label: "编辑目标", detail: "保留已用量，保存后暂停" },
      { id: "cancel", label: "取消目标", detail: "结束追踪，保留会话记录" },
    ] : [{ id: "create", label: "设置目标", detail: "填写目标，可指定总 token 预算" }]),
    { id: "back", label: "返回" },
  ] });
  if (action === "cancel") {
    const answer = await choose(io, { title: "确认结束当前目标？", items: [
      { id: "back", label: "保留目标" }, { id: "confirm", label: "确认取消" },
    ] });
    return answer === "confirm" ? { command: { version: 1, action }, text: "" } : undefined;
  }
  if (action !== "create" && action !== "edit" && action !== "resume") return undefined;
  const objective = action === "resume" ? goal?.objective : arg || (await io.readLine("  目标（留空返回）  › "))?.trim();
  if (!objective || objective === "/cancel") return undefined;
  if (objective.length > 2000) {
    io.write("  目标不能超过 2000 个字符。\n");
    return undefined;
  }
  const tokens = await budget(io, open ? goal : undefined);
  if (tokens === "cancel") return undefined;
  const allowance = tokens === undefined ? {} : { tokenBudget: tokens };
  const label = action === "edit" ? "保存修改" : action === "create" ? "开始执行" : "继续执行";
  io.write("  " + singleLine(objective) + "\n");
  const answer = await choose(io, { title: "确认目标", items: [
    { id: "yes", label, detail: tokens === undefined ? "沿用当前设置" : "总预算 " + tokens + " tokens" },
    { id: "back", label: "返回" },
  ] });
  if (answer !== "yes") return undefined;
  const command: GoalCommand = action === "resume" ? { version: 1, action, ...allowance }
    : { version: 1, action, objective, ...allowance };
  return { command, text: action === "resume" ? "继续当前目标。\n" + objective : objective };
}
