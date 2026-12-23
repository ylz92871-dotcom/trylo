import { displayWidth } from "./columns.js";
import { fitText, singleLine } from "./text.js";
import type { TuiPaint } from "./theme.js";

type MenuRow = { readonly label: string; readonly detail?: string; readonly preview?: TuiPaint };

type MenuView = {
  readonly items: ReadonlyArray<MenuRow>;
  readonly selected: number;
  readonly columns: number;
  readonly maxRows: number;
  readonly paint: TuiPaint;
  readonly kind: "commands" | "welcome" | "search";
  readonly title?: string;
  readonly query?: string;
  readonly searchHint?: string;
};

function pad(value: string, width: number): string {
  const text = fitText(value, width);
  return text + " ".repeat(Math.max(0, width - displayWidth(text)));
}

function footer(view: MenuView, width: number, capacity: number): string {
  const action = view.kind === "commands" ? "使用" : "确认";
  const escape = view.kind === "commands" ? "收起" : view.kind === "welcome" ? "退出" : "返回";
  const count = view.items.length > capacity ? `${view.selected + 1}/${view.items.length}` : "";
  const hints = [
    `  ↑↓ 选择   Enter ${action}   ${view.kind === "commands" ? "Tab 补全   " : ""}Esc ${escape}`,
    `  ↑↓ 选择  Enter ${action}  Esc ${escape}`,
    "  ↑↓  Enter  Esc",
  ];
  const room = width - count.length - 1;
  const keys = hints.find(text => displayWidth(text) < room) ?? "  ↑↓";
  return view.paint("muted", room >= 5 ? pad(keys, room) + count : fitText(keys, width));
}

function itemRow(item: MenuRow, active: boolean, width: number, labelWidth: number, paint: TuiPaint): string {
  const prefix = active ? " › " : "   ";
  const label = item.detail === undefined ? item.label : pad(item.label, labelWidth);
  const left = fitText(prefix + label, width);
  const detail = item.detail === undefined ? "" : `  ${item.detail}`;
  const right = pad(detail, width - displayWidth(left));

  if (active) return paint("selected", left + right);
  const title = item.preview && width >= 12
    ? paint("panel", " ") + item.preview("selected", " ") + paint("panel", left.slice(2))
    : paint("panel", left);
  return title + paint("panelMuted", right);
}

/** Reserve one physical row for the highlighted action before adding menu chrome. */
export function menuRows(view: MenuView): ReadonlyArray<string> {
  const { items, selected, paint, maxRows } = view;
  const width = Math.max(0, view.columns - 1);
  if (width === 0 || maxRows < 1) return [];

  const rows: string[] = [];
  if (view.title !== undefined && maxRows >= 2) {
    rows.push(paint("panelAccent", pad(`   ${singleLine(view.title)}`, width)));
  }
  if (view.kind === "search" && maxRows >= 4) {
    const search = view.query ? `   筛选  ${view.query}` : "   " + (view.searchHint ?? "输入文字筛选");
    rows.push(paint(view.query ? "panel" : "panelMuted", pad(search, width)));
  }

  const hasFooter = maxRows > rows.length + 1;
  const capacity = Math.min(view.kind === "commands" ? 6 : 8, maxRows - rows.length - Number(hasFooter));
  const start = Math.max(0, Math.min(selected - Math.floor(capacity / 2), items.length - capacity));
  const visible = items.slice(start, start + capacity);
  const widest = Math.max(0, ...visible.map(item => displayWidth(item.label)));
  const labelWidth = Math.min(widest, Math.max(9, Math.floor(width * 0.5)));

  if (items.length === 0) rows.push(paint("panelMuted", pad("   " + (view.searchHint ?? "没有匹配项"), width)));
  visible.forEach((item, index) => rows.push(itemRow(item, start + index === selected, width, labelWidth, paint)));
  if (hasFooter) rows.push(footer(view, width, capacity));
  return rows;
}
