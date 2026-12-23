import type { CliContext } from "./context.js";
import { displayWidth, wrapLine } from "./tui/columns.js";
import { singleLine, fitText } from "./tui/text.js";
import { colorDepthOf, colorPaint, stripAnsi, type TuiPaint } from "./tui/theme.js";
import { savedTheme } from "./tui/theme-profile.js";
import type { Workflow } from "./workflow-store.js";

type Tone = Parameters<TuiPaint>[0];
export type DisplayContext = Pick<CliContext, "env" | "terminalSize"> & Partial<Pick<CliContext, "homeDir" | "readFile">>;

export function terminalPaint(ctx: DisplayContext): TuiPaint {
  const depth = colorDepthOf(ctx.env, true);
  return colorPaint(depth, depth === "none" ? undefined : savedTheme(ctx));
}

/** Shared terminal typography. Only descriptions in a list may be shortened. */
export function workflowTerminal(ctx: DisplayContext, paint = terminalPaint(ctx)) {
  const columns = Math.max(1, (ctx.terminalSize?.().columns ?? 80) - 1);
  const indent = columns >= 12 ? "  " : "";
  const width = columns - indent.length;
  const lines: string[] = [];
  const clean = (text: string) => singleLine(stripAnsi(text));

  function line(text: string, tone: Tone = "assistant"): void {
    for (const part of wrapLine(clean(text), width)) {
      lines.push(part === "" ? "" : indent + paint(tone, part));
    }
  }

  function title(text: string): void {
    line(`▍ ${text}`, "accent");
    line("");
  }

  function field(label: string, value: string, tone: Tone = "strong"): void {
    const key = clean(label);
    const text = clean(value);
    const offset = Math.max(6, displayWidth(key) + 2);
    if (offset + displayWidth(text) > width) {
      line(key, "muted");
      line(text, tone);
      return;
    }
    lines.push(indent + paint("muted", key) + " ".repeat(offset - displayWidth(key)) + paint(tone, text));
  }

  /** One long name can take its own line without widening every other row. */
  function nameColumn(names: readonly string[]): number {
    return names.reduce((max, name) => {
      const size = displayWidth(clean(name));
      return size > width / 2 ? max : Math.max(max, size);
    }, 0);
  }

  function row(name: string, nameWidth: number, badge: string, summary: string, tone: Tone = "tool"): void {
    const key = clean(name);
    const remaining = width - nameWidth - 4 - displayWidth(badge);
    if (displayWidth(key) > nameWidth || remaining < 8) {
      line(key, "strong");
      line(fitText(`${badge} · ${clean(summary)}`, width), tone);
      return;
    }
    lines.push(indent + paint("strong", key) + " ".repeat(nameWidth - displayWidth(key) + 2)
      + paint(tone, badge) + "  " + paint("muted", fitText(clean(summary), remaining)));
  }

  return { line, title, field, nameColumn, row, text: () => lines.join("\n") + "\n" };
}

export function workflowListText(ctx: DisplayContext, workflows: readonly Workflow[]): string {
  const view = workflowTerminal(ctx);
  view.title(`工作流 · ${workflows.length}`);
  const first = workflows[0];
  if (first === undefined) {
    view.line("暂无文件工作流");
    view.line("在 .trylo/workflows/ 下新建 Markdown 文件即可添加。", "muted");
    view.field("已学习", "trylo workflow learned");
    return view.text();
  }

  const nameWidth = view.nameColumn(workflows.map(item => item.name));
  for (const item of workflows) {
    view.row(item.name, nameWidth, item.source === "project" ? "项目" : "用户", item.description);
  }
  view.line("");
  view.field("查看", `trylo workflow show ${first.name}`);
  return view.text();
}

export function workflowShowText(ctx: DisplayContext, workflow: Workflow): string {
  const view = workflowTerminal(ctx);
  view.title(`${workflow.source === "project" ? "项目" : "用户"}工作流 · ${workflow.name}`);
  for (const line of workflow.prompt.split(/\r?\n/)) view.line(line.replaceAll("\t", "    "));
  view.line("");
  view.field("运行", `trylo workflow run ${workflow.name}`);
  return view.text();
}
