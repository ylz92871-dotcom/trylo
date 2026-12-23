import { decision, type InteractivePermissionIo, type PermissionAction, type PermissionDecision } from "../permission.js";
import type { Painter } from "./painter.js";
import type { TuiIo } from "./io.js";
import { choose } from "./choose.js";
import { wrapLine } from "./frame.js";
import { singleLine } from "./text.js";
import { noPaint } from "./theme.js";
import { actionLabel } from "./tool-view.js";

/**
 * Structured approval UI for the TUI.
 *
 * The panel owns the terminal while a decision is waiting: it pauses the live
 * turn painter so the prompt is not erased by a stray repaint, prints the full
 * call, and reads one of the canonical choices. Cancelling the panel (EOF or an
 * explicit cancel) resolves the Promise with a `cancelled` decision so the
 * pending call can never dangle.
 */

const VALID_CHOICES = new Set(["y", "yes", "s", "session", "n", "no", "d", "c", "cancel"]);

export type ApprovalCallbacks = Pick<InteractivePermissionIo, "requestApproval" | "onApproval">;

export function tuiApprovalCallbacks(
  io: TuiIo,
  painterRef: { readonly current?: Painter | undefined },
): ApprovalCallbacks {
  const pending = new Set<PermissionAction>();
  return {
    requestApproval: (action) => readApprovalDecision(io, action),

    onApproval: (event) => {
      if (event.kind === "waiting") {
        pending.add(event.action);
        painterRef.current?.pause();
        return;
      }
      if (pending.delete(event.action) && pending.size === 0) painterRef.current?.resume();
    },
  };
}

async function readApprovalDecision(io: TuiIo, action: PermissionAction): Promise<PermissionDecision> {
  writeApprovalPreview(io, action);

  if (io.choose !== undefined) {
    const answer = await choose(io, { title: "等待授权 · 此操作尚未执行", items: [
      { id: "y", label: "允许一次" },
      { id: "s", label: "记住此次调用", detail: "仅记住当前参数的授权" },
      { id: "n", label: "拒绝一次" },
      { id: "d", label: "禁用此工具", detail: "本会话后续调用也会拒绝" },
      { id: "c", label: "取消", detail: "不执行此操作" },
    ] });
    if (answer === "y" || answer === "s") return decision("approved", answer === "y" ? "once" : "session");

    if (answer === "n" || answer === "d") return decision("denied", answer === "n" ? "once" : "session", "user_denied");

    return decision("cancelled", "once", "user_cancelled");
  }

  // Wrapped on purpose: a choice line folded by the terminal itself breaks
  // mid-token and reads as noise, so the panel folds it where there is room.
  for (const line of choiceLines(io.size().columns)) {
    io.write(`${line}\n`);
  }

  for (;;) {
    const answer = await io.readLine("approval choice: ");
    if (answer === undefined) {
      io.write("\n");
      return decision("cancelled", "once", "input_closed");
    }

    const normalized = answer.trim().toLowerCase();
    if (!VALID_CHOICES.has(normalized)) {
      io.write("choose y/s/n/d/c; the command has not run\n");
      continue;
    }

    if (normalized === "y" || normalized === "yes") {
      return decision("approved", "once");
    }

    if (normalized === "s" || normalized === "session") {
      return decision("approved", "session");
    }

    if (normalized === "n" || normalized === "no") {
      return decision("denied", "once", "user_denied");
    }

    if (normalized === "d") {
      return decision("denied", "session", "user_denied");
    }

    return decision("cancelled", "once", "user_cancelled");
  }
}

/** Approval must show the complete call. A short preview belongs only in the activity log. */
function writeApprovalPreview(io: TuiIo, action: PermissionAction): void {
  const paint = io.paint ?? noPaint;
  const width = Math.max(1, io.size().columns - 5);
  const write = (text: string, tone: "strong" | "muted" | "assistant") => {
    for (const row of wrapLine(singleLine(text), width)) io.write("  " + paint(tone, row) + "\n");
  };
  const args = action.arguments;
  const pathKey = typeof args.path === "string" ? "path" : typeof args.file_path === "string" ? "file_path" : undefined;
  const path = pathKey === undefined ? "" : "  " + String(args[pathKey]);
  write(actionLabel(action.name) + path, "strong");
  write(singleLine(action.name) + "  ·  " + action.toolCallId, "muted");
  for (const [key, value] of Object.entries(args)) {
    if (key === pathKey) continue;
    const text = typeof value === "string" ? value : JSON.stringify(value) ?? "?";
    write("  " + key, "muted");
    for (const line of text.replaceAll("\r\n", "\n").split("\n")) write("  │  " + line, "assistant");
  }
  io.write("\n");
}


/**
 * The five answers, wrapped to the terminal.
 *
 * Every option stays whole: "[s] remember exact call" cut in half is worse
 * than one option moved to the next line.
 */
function choiceLines(columns: number): ReadonlyArray<string> {
  const parts = ["[y] once", "[s] remember exact call", "[n] deny", "[d] disable tool", "[c] cancel"];
  const lines: string[] = [];
  let current = "";

  for (const part of parts) {
    const grown = current.length === 0 ? part.length : current.length + 2 + part.length;
    if (current.length > 0 && grown > columns) {
      lines.push(current);
      current = part;
    } else {
      current = current.length === 0 ? part : `${current}  ${part}`;
    }
  }

  if (current.length > 0) {
    lines.push(current);
  }

  return lines;
}
