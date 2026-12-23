import type { CliContext } from "../context.js";
import type { ChoiceItem } from "./choice.js";
import { choose } from "./choose.js";
import type { TuiIo } from "./io.js";
import { savedTheme, saveTheme } from "./theme-profile.js";
import { colorDepthOf, colorPaint, type ColorDepth, type TuiPaint } from "./theme.js";
import { presets, resolveTheme, type TerminalTheme } from "./theme-presets.js";

const hint = "输入名称或自定义主色和面板色，例如 #80B8FF #182435";

function item(theme: TerminalTheme, depth: ColorDepth, current: string): ChoiceItem {
  const isCustom = theme.id.startsWith("#");
  const detail = isCustom ? theme.id : [theme.id, theme.accent].filter(Boolean).join("    ");
  return {
    id: theme.id, label: theme.label, preview: colorPaint(depth, theme),
    detail: (theme.id === current ? "✓ 当前    " : "") + detail,
  };
}

function selectTheme(io: TuiIo, current: TerminalTheme, depth: ColorDepth) {
  const choices = current.id.startsWith("#") ? [...presets, current] : presets;
  const help = depth === "truecolor" ? "↑↓ 预览，回车保存" : depth === "none" ? "当前已禁用颜色" : "16 色近似预览";

  return choose(io, {
    title: "终端配色  ·  " + help, initialId: current.id,
    items: choices.map(theme => item(theme, depth, current.id)), searchHint: hint,
    customMatch(query) {
      if (!query.startsWith("#")) return undefined;
      const parsed = resolveTheme(query);
      return parsed ? item(parsed, depth, current.id) : undefined;
    },
  });
}

export type ThemeSession = ReturnType<typeof createThemeSession>;

/** Existing renderers hold this one function for the session, including while a menu borrows the input. */
export function createThemeSession(ctx: CliContext) {
  const depth = colorDepthOf(ctx.env, ctx.stdinIsTty && ctx.stderrIsTty !== false);
  let current = savedTheme(ctx);
  let active = colorPaint(depth, current);
  let notice: string | undefined;
  const paint: TuiPaint = (tone, text) => active(tone, text);

  function feedback(io: TuiIo, message: string, problem = false) {
    if (io.captureView && io.size().rows >= 5 && io.size().columns >= 20) notice = message;
    else io.write(paint(problem ? "warning" : "accent", "  " + message) + "\n");
  }

  return {
    paint,
    label: () => current.label,
    takeNotice() {
      const text = notice;
      notice = undefined;
      return text;
    },
    async open(io: TuiIo, arg: string): Promise<void> {
      const id = arg.trim() || await selectTheme(io, current, depth);
      if (id === undefined) return;

      const theme = resolveTheme(id);
      if (!theme) return feedback(io, "配色无效。输入 /theme 选择，或使用 /theme #80B8FF #182435", true);
      if (!saveTheme(ctx, theme)) return feedback(io, "配色保存失败，请检查 theme.json 写入权限。当前配色未变更。", true);

      current = theme;
      active = colorPaint(depth, theme);
      const name = theme.id.startsWith("#") ? theme.id : theme.label;
      const note = depth === "none" ? "  ·  终端颜色已禁用" : depth === "ansi16" ? "  ·  16 色近似显示" : "";
      feedback(io, "已保存配色  " + name + note);
    },
  };
}
