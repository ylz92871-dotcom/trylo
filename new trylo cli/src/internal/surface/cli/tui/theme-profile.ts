import type { CliContext } from "../context.js";
import { tryloHome } from "../session-paths.js";
import { brand, resolveTheme, type TerminalTheme } from "./theme-presets.js";

/** A personal display preference, independent of project and provider configuration. */
type Profile = Pick<CliContext, "env"> & Partial<Pick<CliContext, "homeDir" | "readFile">>;

function themePath(ctx: Profile): string {
  return tryloHome(ctx.homeDir ?? "", ctx.env) + "/theme.json";
}

export function savedTheme(ctx: Profile): TerminalTheme {
  if (!ctx.homeDir && !ctx.env.TRYLO_HOME) return brand;

  try {
    const raw = ctx.readFile?.(themePath(ctx));
    if (!raw) return brand;
    const data: unknown = JSON.parse(raw);
    if (typeof data === "object" && data && "theme" in data && typeof data.theme === "string") {
      return resolveTheme(data.theme) ?? brand;
    }
  } catch {
    // A malformed preference must not prevent starting or resuming a session.
  }
  return brand;
}

export function saveTheme(ctx: CliContext, theme: TerminalTheme): boolean {
  try {
    return ctx.writeFile(themePath(ctx), JSON.stringify({ theme: theme.id }, null, 2) + "\n");
  } catch {
    return false;
  }
}
