import { SLASH_KEYS } from "../slash.js";
import { terminalCommands } from "./work-commands.js";
import { displayWidth, wrapLine } from "./columns.js";
import { menuRows } from "./menu-view.js";
import { noPaint, type TuiPaint } from "./theme.js";

function suggestions(text: string): typeof terminalCommands {
  if (!/^\/[^\s]*$/.test(text)) return [];
  const found = terminalCommands.filter(command => command.name.startsWith(text));

  // /mode is also a prefix of /model. Enter must prefer what was actually typed.
  const exact = found.find(command => command.name === text);
  if (exact !== undefined) return [exact, ...found.filter(command => command !== exact)];
  if (found.length > 0) return found;
  const alias = terminalCommands.find(command => command.aliases.includes(text));
  return alias === undefined ? [] : [{ ...alias, name: text }];
}

/** Completion and the popup share the authoritative slash vocabulary. */
export function createCommandMenu() {
  let focused: { text: string; index: number } | undefined;
  let hidden: string | undefined;
  const matches = (text: string) => {
    if (hidden !== text) hidden = undefined;
    if (focused?.text !== text) focused = undefined;
    return hidden === text ? [] : suggestions(text);
  };
  const indexOf = (text: string) => focused?.text === text ? focused.index : 0;

  return {
    matches,
    hide: (text: string) => { hidden = text; },

    show: () => {
      hidden = undefined;
      focused = undefined;
    },

    selected(text: string) { return matches(text)[indexOf(text)]; },

    move(text: string, delta: number) {
      const length = matches(text).length;
      if (length > 0) focused = { text, index: (indexOf(text) + delta + length) % length };
    },

    rows(text: string, columns: number, paint: TuiPaint = noPaint, maxRows = 7): ReadonlyArray<string> {
      const commands = matches(text);
      if (commands.length === 0) return [];

      return menuRows({
        kind: "commands", selected: indexOf(text), columns, maxRows, paint,
        items: commands.map(command => ({ label: command.name, detail: command.menuSummary ?? command.summary })),
      });
    },
  };
}

/** Keep the complete syntax in scrollback, including on a split terminal. */
export function commandHelp(columns: number, paint: TuiPaint = noPaint): string {
  const width = Math.max(1, columns - 3);
  const group = (title: string, entries: ReadonlyArray<readonly [string, string]>) => {
    const gutter = Math.max(...entries.map(([label]) => displayWidth(label))) + 2;
    return [paint("accent", `  ${title}`), ...entries.flatMap(([label, detail]) => {
      if (gutter + displayWidth(detail) <= width) {
        return [`  ${paint("strong", label.padEnd(gutter))}${paint("muted", detail)}`];
      }
      return [
        ...wrapLine(label, width).map(row => `  ${paint("strong", row)}`),
        ...wrapLine(detail, Math.max(1, width - 2)).map(row => `    ${paint("muted", row)}`),
      ];
    })];
  };
  const commands = terminalCommands.map(command => [
    command.arg === undefined ? command.name : `${command.name} ${command.arg}`,
    command.menuSummary ?? command.summary,
  ] as const);

  return [...group("命令", commands), "", ...group("快捷键", SLASH_KEYS.map(([key, , menu]) => [key, menu]))].join("\n");
}
