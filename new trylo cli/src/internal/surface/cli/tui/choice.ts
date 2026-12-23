import type { KeyEvent } from "./keys.js";
import { menuRows } from "./menu-view.js";
import { singleLine } from "./text.js";
import { noPaint, type TuiPaint } from "./theme.js";

export type ChoiceItem = { readonly id: string; readonly label: string; readonly detail?: string; readonly preview?: TuiPaint };

export type ChoiceRequest = {
  readonly title: string;
  readonly items: ReadonlyArray<ChoiceItem>;
  readonly initialId?: string;
  readonly welcome?: boolean;
  readonly searchHint?: string;
  readonly customMatch?: (query: string) => ChoiceItem | undefined;
};

export type ChoiceStep = { readonly kind: "continue" } | { readonly kind: "done"; readonly id: string | undefined };

/** Session titles and search pastes can use different line endings. */
function menuText(value: string): string {
  return singleLine(value.replaceAll("\r\n", "\n"));
}

/** A modal selector shares the composer's key owner instead of adding a reader. */
export function createChoice(request: ChoiceRequest) {
  let query = "";
  let selected = Math.max(0, request.items.findIndex(item => item.id === request.initialId));
  const choices = request.items.map(item => ({
    ...item,
    label: menuText(request.welcome ? `[${item.id}]  ${item.label}` : item.label),
    ...(item.detail === undefined ? {} : { detail: menuText(item.detail) }),
  }));
  const items = () => {
    if (query.length === 0) return choices;
    const custom = request.customMatch?.(query);
    if (custom) return [custom];
    const needle = query.toLowerCase();
    if (request.customMatch && needle.startsWith("#")) return [];
    return choices.filter(item => `${item.label} ${item.detail ?? ""}`.toLowerCase().includes(needle));
  };

  return {
    welcome: request.welcome === true,
    preview: () => items()[selected]?.preview,

    rows(columns: number, paint: TuiPaint = noPaint, maxRows = 11): ReadonlyArray<string> {
      return menuRows({
        items: items(), selected, columns, maxRows, paint: items()[selected]?.preview ?? paint,
        kind: request.welcome ? "welcome" : "search",
        ...(request.searchHint ? { searchHint: request.searchHint } : {}),
        title: request.title, query,
      });
    },

    key(event: KeyEvent): ChoiceStep {
      if (event.kind === "escape" || (event.kind === "ctrl" && ["c", "d"].includes(event.name))) return { kind: "done", id: undefined };

      const filtered = items();

      if (event.kind === "enter") {
        const choice = filtered[selected];
        return choice === undefined ? { kind: "continue" } : { kind: "done", id: choice.id };
      }

      if (event.kind === "up") selected = (selected - 1 + filtered.length) % Math.max(1, filtered.length);

      if (event.kind === "down" || event.kind === "tab") selected = (selected + 1) % Math.max(1, filtered.length);

      if (event.kind === "char" || event.kind === "paste") {
        if (request.welcome) {
          const index = choices.findIndex(item => item.id === event.text.trim().toLowerCase());
          if (index >= 0) selected = index;
          return { kind: "continue" };
        }
        query += menuText(event.text);
        selected = 0;
      }

      if (event.kind === "backspace") {
        query = Array.from(query).slice(0, -1).join("");
        selected = 0;
      }

      return { kind: "continue" };
    },
  };
}
