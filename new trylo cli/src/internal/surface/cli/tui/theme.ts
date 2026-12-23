import type { TuiTone } from "./state.js";
import { brand, readableOn, sgrColor, type TerminalTheme } from "./theme-presets.js";

/** Palettes only style already measured cells. The terminal keeps its own background. */
export type TuiStyle = { readonly sgr: string };
export const NO_STYLE: TuiStyle = { sgr: "" };

type PaletteTone = TuiTone | "accent" | "muted" | "panel" | "panelMuted" | "panelAccent"
  | "selected" | "success" | "danger";
export type TuiPaint = (tone: PaletteTone, line: string) => string;
export const noPaint: TuiPaint = (_tone, line) => line;

const ANSI: Readonly<Record<PaletteTone, string>> = {
  user: "1", assistant: "", reasoning: "2", quote: "2", system: "2", strong: "1",
  tool: "36", output: "2", added: "32", removed: "31", warning: "33", success: "32", danger: "91",
  accent: "1;33", muted: "90", panel: "40;97", panelMuted: "40;37", panelAccent: "40;93", selected: "43;30",
};

const MUTED = "38;2;157;160;169";
const DARK = {
  ...ANSI,
  muted: MUTED, reasoning: MUTED, system: MUTED, quote: MUTED,
  tool: "38;2;182;191;208", output: "38;2;170;174;182", warning: "38;2;234;181;112",
  success: "38;2;134;202;164", danger: "38;2;251;145;137",
};
const SLATE = "38;2;75;88;110";
const LIGHT = {
  ...ANSI, muted: SLATE, reasoning: SLATE, system: SLATE, quote: SLATE, output: SLATE, tool: "38;2;46;64;91",
  warning: "38;2;151;76;9", success: "38;2;20;109;78", danger: "38;2;182;44;48",
};

function paletteFor(theme: TerminalTheme, depth: ColorDepth): Readonly<Record<PaletteTone, string>> {
  if (theme.id === "terminal") return {
    ...ANSI, accent: "1", muted: "2", panel: "", panelMuted: "2", panelAccent: "1", selected: "7",
    tool: "", warning: "1", success: "1", danger: "1", added: "1", removed: "2",
  };
  if (depth === "ansi16") {
    if (theme.id === "default") return ANSI;
    const hue = theme.ansi;
    return {
      ...ANSI, accent: "1;" + hue, panelAccent: (theme.light ? "47;" : "40;") + hue,
      panel: theme.light ? "47;30" : ANSI.panel, panelMuted: theme.light ? "47;90" : ANSI.panelMuted,
      selected: (hue + 10) + (hue === 34 || hue === 31 || hue === 35 ? ";97" : ";30"),
    };
  }

  const { panel, accent, light } = theme;
  const onPanel = (ink: string) => sgrColor(panel, true) + ";" + sgrColor(readableOn(panel, ink));
  return {
    ...(light ? LIGHT : DARK), accent: sgrColor(accent),
    panel: onPanel(light ? "#192B43" : "#ECEBE7"),
    panelMuted: onPanel(light ? "#4B586E" : "#9DA0A9"),
    panelAccent: onPanel(accent),
    selected: sgrColor(accent, true) + ";" + sgrColor(readableOn(accent, "#20201E")),
  };
}

export function styleForTone(tone: TuiTone): TuiStyle {
  const sgr = ANSI[tone];
  return sgr === "" ? NO_STYLE : { sgr };
}

export function colorPaint(depth: ColorDepth = "ansi16", theme: TerminalTheme = brand): TuiPaint {
  if (depth === "none") return noPaint;
  const palette = paletteFor(theme, depth);

  return (tone, line) => {
    const sgr = palette[tone];
    return sgr.length === 0 || line.length === 0 ? line : "\x1b[" + sgr + "m" + line + "\x1b[0m";
  };
}

/**
 * Whether this terminal should be given colour at all.
 *
 * `NO_COLOR` is the cross-tool convention (no-color.org): set and non-empty
 * means "do not", whatever the terminal claims. `TERM=dumb` is the older
 * signal and still appears on CI and on serial consoles.
 *
 * Piped output is excluded here rather than at the renderer: a frame written
 * to a file or to a parent process is data, and escape sequences in data are
 * noise the reader has to strip. `cmd/trylo/main.ts` already knows whether
 * stdin is a terminal, and it is the only file allowed to look.
 */
export function colorsEnabled(
  env: Readonly<Record<string, string | undefined>>,
  isTty: boolean,
): boolean {
  if (!isTty) {
    return false;
  }

  if (env.TERM === "dumb") {
    return false;
  }

  const off = env.NO_COLOR;

  return off === undefined || off === "";
}

/** Remove every SGR sequence. Used by tests and by anything measuring width. */
export function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/g, "");
}

/** Unknown terminals use their own 16-colour palette. */
export type ColorDepth = "none" | "ansi16" | "truecolor";

export function colorDepthOf(
  env: Readonly<Record<string, string | undefined>>,
  isTty: boolean,
): ColorDepth {
  if (!colorsEnabled(env, isTty)) {
    return "none";
  }
  const ct = env.COLORTERM;
  return ct === "truecolor" || ct === "24bit" || env.WT_SESSION || env.TERM_PROGRAM === "vscode" ? "truecolor" : "ansi16";
}

/**
 * The mark's ramp: the artwork's own bone (`--bone`, #F2EDE1) at the top,
 * deepening into the site's accent gold (`--accent`, #DCC97E) at the bottom.
 *
 * Both stops are tokens the website already defines, which is the only reason
 * they are allowed here. A bone-to-bone ramp was tried first and rendered
 * indistinguishable from the terminal's default grey — the mark is painted
 * precisely so that it stops being grey.
 */
const MARK_TOP = [242, 237, 225] as const;
const MARK_BOTTOM = [220, 201, 126] as const;

/**
 * How the startup mark is painted.
 *
 * On a truecolor terminal this is the brand ramp; on a 16-colour one it is the
 * brightest white the palette has, which at least separates the mark from body
 * text; on a terminal that asked for no colour it is the row itself.
 */
export function markPainterFor(
  depth: ColorDepth,
  rows: number,
): (row: string, at: number) => string {
  if (depth === "none") {
    return (row) => row;
  }

  if (depth === "ansi16") {
    return (row) => (row.length === 0 ? row : `\x1b[97m${row}\x1b[0m`);
  }

  return (row, at) => {
    if (row.length === 0) {
      return row;
    }

    const t = rows <= 1 ? 0 : at / (rows - 1);
    const mix = (from: number, to: number): number => Math.round(from + (to - from) * t);
    const r = mix(MARK_TOP[0], MARK_BOTTOM[0]);
    const g = mix(MARK_TOP[1], MARK_BOTTOM[1]);
    const b = mix(MARK_TOP[2], MARK_BOTTOM[2]);

    return `\x1b[38;2;${r};${g};${b}m${row}\x1b[0m`;
  };
}
