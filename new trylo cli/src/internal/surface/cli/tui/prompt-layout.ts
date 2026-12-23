import { displayWidth, wrapLine } from "./columns.js";
import { isSlashInput } from "../slash.js";
import type { createCommandMenu } from "./composer-commands.js";
import { renderComposer, type ComposerView, type ComposedRows } from "./composer-view.js";
import type { TuiSize } from "./io.js";
import { fittingFields, statusFields, type StatusSource } from "./status-bar.js";
import { fitText, singleLine } from "./text.js";
import { stripAnsi, type TuiPaint } from "./theme.js";

import { progressLine } from "./work-progress.js";

export type PromptContext = {
  readonly kind: "home" | "conversation" | "capture";
  readonly state: StatusSource;
  readonly tick?: number;
  readonly rail?: boolean;
  readonly notice?: string | undefined;
};

/** The welcome screen lives in the editable area, never in the transcript. */
const WORDMARK = [
  "  ██                    ██",
  "▀▀██▀▀  ██▀▀▀▄  ██  ██  ██  ▄█▀▀█▄",
  "  ▀█▄▄  ██      ▀█▄▄██  ██  ▀█▄▄█▀",
  "                 ▄▄▄█▀",
];

function wordmark(width: number, rows: number, paint: TuiPaint): string[] {
  if (rows < 2) return [];
  if (width < 40 || rows < 6) return [center(paint("accent", "Trylo"), width), ""];

  const pad = " ".repeat(Math.floor((width - 34) / 2));
  return [
    ...WORDMARK.map(row => pad + paint("strong", row.slice(0, 24)) + paint("accent", row.slice(24))),
    "", "",
  ];
}

function center(text: string, columns: number): string {
  return " ".repeat(Math.max(0, Math.floor((columns - displayWidth(stripAnsi(text))) / 2))) + text;
}

function welcome(content: ComposedRows, size: TuiSize, paint: TuiPaint): ComposedRows {
  const height = Math.max(1, size.rows - 1);
  const brand = wordmark(size.columns - 1, height - content.rows.length, paint);
  const space = Math.max(0, height - content.rows.length - brand.length);
  const top = Math.floor(space * 0.46);

  return {
    rows: [...Array<string>(top).fill(""), ...brand, ...content.rows, ...Array<string>(space - top).fill("")],
    cursorRow: top + brand.length + content.cursorRow,
    cursorColumn: content.cursorColumn,
  };
}

function geometry(columns: number, home: boolean) {
  const outer = columns >= 48 ? 2 : columns >= 24 ? 1 : 0;
  const width = Math.max(1, Math.min(columns - 2 * outer - 1, home ? 78 : 120));
  const margin = home ? Math.max(0, Math.floor((columns - width) / 2)) : outer;
  return { width, pad: " ".repeat(margin) };
}

/** A selector opened from home keeps the same centred geometry as the editor. */
export function choiceLayout(
  model: { readonly welcome?: boolean; preview?(): TuiPaint | undefined; rows(columns: number, paint: TuiPaint, limit: number): readonly string[] },
  size: TuiSize,
  paint: TuiPaint,
  empty = false,
): ComposedRows {
  const home = empty || model.welcome === true;
  paint = model.preview?.() ?? paint;
  const { width, pad } = geometry(size.columns, home);
  const menu = model.rows(width + 1, paint, Math.max(1, size.rows - 1));
  const rows = menu.map(row => pad + row);
  const content = { rows, cursorRow: rows.length - 1, cursorColumn: Math.max(0, pad.length - 1) };

  return home ? welcome(content, size, paint) : content;
}

function pair(left: string, right: string, width: number): string {
  const gap = width - displayWidth(stripAnsi(left)) - displayWidth(stripAnsi(right));
  return left + " ".repeat(Math.max(0, gap)) + right;
}

function infoLine(context: PromptContext, width: number, paint: TuiPaint): string {
  const status = statusFields(context.state, context.tick);
  const mode = status.mode;
  const phase = fitText(status.phase, Math.max(8, Math.floor(width * 0.48)));
  const available = width - displayWidth(phase) - 2;
  if (available < 4) return paint("panelAccent", fitText(status.phase, width));

  const showMode = mode && displayWidth(mode) + 10 <= available;
  const badge = showMode ? mode + "   " : "";
  const room = available - displayWidth(badge);
  const model = fitText(status.model, room);
  const source = status.provider === "fixture" ? "fixture · 离线演示" : status.provider;
  const provider = displayWidth(model + "  " + source) <= room ? "  " + source : "";
  const left = paint("panelAccent", badge) + paint("panel", model) + paint("panelMuted", provider);
  const more = fittingFields(status.metrics, available - displayWidth(stripAnsi(left)) - 2);
  const right = (more ? more + "   " : "") + phase;
  const pad = width - displayWidth(stripAnsi(left)) - displayWidth(right);
  return left + paint("panelMuted", " ".repeat(Math.max(0, pad)) + right);
}

function hints(context: PromptContext, width: number, paint: TuiPaint): string {
  const { project } = statusFields(context.state);
  const running = context.kind === "capture";
  const primary = running ? "Enter 追加" : "Enter 发送";
  const left = fitText(project, Math.max(0, Math.min(width - displayWidth(primary) - 2, Math.floor(width / 3))));
  const available = width - displayWidth(left) - 2;
  const keys = running
    ? ["Ctrl+C 停止", "本轮未收到的消息将进入下一轮"]
    : ["/ 命令", "@ 文件", "\\ + Enter 换行"];
  const options = fittingFields(keys, available - displayWidth(primary) - 3, "   ");
  const right = paint("muted", options ? options + "   " : "") + paint("assistant", fitText(primary, available));

  return pair(paint("muted", left), right, width);
}

function placeholder(context: PromptContext): string {
  if (context.kind === "capture") return "追加要求，或补充上下文";
  if (context.state.waiting?.kind === "question") return "输入你的回答";
  return context.kind === "home" ? "输入任务，例如「帮我梳理这个项目的结构」" : "继续对话…";
}

export function promptLayout(
  view: ComposerView, context: PromptContext, size: TuiSize, paint: TuiPaint,
  menu?: ReturnType<typeof createCommandMenu>,
): ComposedRows {
  const home = context.kind === "home";
  const { width, pad } = geometry(size.columns, home);
  const height = Math.max(1, size.rows - 1);
  if (width < 12 || height < 3) return compactInput(view, width, height);

  const inner = width - 5;
  const commands = !view.footer && menu && height >= 5
    ? menu.rows(view.text, width + 1, paint, height - 4) : [];
  const shortcuts = commands.length === 0 && height >= 4;
  const progress = !home && !commands.length && height >= 7 && !context.rail
    ? progressLine(context.state, width - 2, paint) : "";
  const below = (commands.length || Number(shortcuts)) + Number(Boolean(progress));
  const airy = height - below >= 5;
  const limit = Math.max(1, height - below - (airy ? 3 : 1));
  const draft = compactInput({ ...view, prompt: "", footer: undefined }, inner, limit);
  const rows: string[] = [];

  const line = (cells: string): string => pad + paint("accent", "┃") + paint("panel", "  ")
    + cells + paint("panel", " ".repeat(Math.max(0, inner - displayWidth(stripAnsi(cells))) + 2));

  if (progress) rows.push(pad + " " + progress);
  if (airy) rows.push(line(""));
  const cursorRow = rows.length + draft.cursorRow;
  for (const row of draft.rows) {
    rows.push(line(!view.text ? paint("panelMuted", fitText(" " + placeholder(context), inner)) : paint("panel", row)));
  }
  if (airy) rows.push(line(""));
  rows.push(line(infoLine(context, inner, paint)));

  if (airy && height - rows.length > below + 1) rows.push(line(""));
  if (commands.length) rows.push(...commands.map(row => pad + row));
  else if (shortcuts) {
    const footer = context.notice && !view.text ? paint("accent", fitText(context.notice, width - 2))
      : view.footer === undefined ? hints(context, width - 2, paint)
      : paint("accent", fitText("历史  " + singleLine(view.footer), width - 2));
    rows.push(pad + " " + footer);
  }

  if (home && shortcuts && view.footer === undefined && height >= rows.length + 10 && width >= 40) {
    const actions = fittingFields(["/workflow 工作流", "/tasks 任务", "/models 模型", "/resume 会话", "/settings 设置"], width, "   ");
    rows.push("", "", center(paint("muted", actions), size.columns - 1));
  }

  const content = { rows, cursorRow, cursorColumn: pad.length + 3 + draft.cursorColumn };
  return home ? welcome(content, size, paint) : content;
}

function compactInput(view: ComposerView, width: number, height: number): ComposedRows {
  const result = renderComposer(view, width);
  const start = Math.max(0, result.cursorRow - height + 1);
  return {
    rows: result.rows.slice(start, start + height),
    cursorRow: result.cursorRow - start,
    cursorColumn: result.cursorColumn,
  };
}

/** Commit just the submitted draft (including paste references), without the editing UI. */
export function submittedRows(text: string, columns: number, paint: TuiPaint): string {
  if (!text.trim() || isSlashInput(text.trim())) return "";
  const { pad, width } = geometry(columns, false);
  const draft = text.split("\n").flatMap(row => wrapLine(singleLine(row), Math.max(1, width - 5)));
  const rows = width >= 36 ? ["", ...draft, ""] : draft;

  return rows.map(row => pad + paint("accent", "┃") + paint("panel", "  " + row
    + " ".repeat(Math.max(0, width - displayWidth(row) - 3)))).join("\n") + "\n\n";
}
