/** The first palette is the original Trylo identity. The outer background belongs to the terminal. */
export type TerminalTheme = {
  readonly id: string;
  readonly label: string;
  readonly accent: string;
  readonly panel: string;
  readonly ansi: number;
  readonly light?: boolean;
};

export const brand: TerminalTheme = { id: "default", label: "品牌金", accent: "#DCC97E", panel: "#222327", ansi: 33 };

export const presets: readonly TerminalTheme[] = [
  brand,
  { id: "blue", label: "海湾蓝", accent: "#80B8FF", panel: "#182435", ansi: 34 },
  { id: "mint", label: "薄荷绿", accent: "#76DBB3", panel: "#162A28", ansi: 32 },
  { id: "violet", label: "紫藤", accent: "#C4ACFF", panel: "#272239", ansi: 35 },
  { id: "rose", label: "蔷薇粉", accent: "#FF96A6", panel: "#302027", ansi: 31 },
  { id: "paper", label: "浅色纸白", accent: "#2153A0", panel: "#E9EFF7", ansi: 34, light: true },
  { id: "terminal", label: "跟随终端", accent: "", panel: "", ansi: 39 },
];

function rgb(hex: string): number[] {
  return [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
}

export function sgrColor(hex: string, background = false): string {
  return (background ? "48;2;" : "38;2;") + rgb(hex).join(";");
}

function luminance(hex: string): number {
  return rgb(hex).reduce((total, byte, index) => {
    const n = byte / 255;
    const linear = n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
    return total + linear * ([0.2126, 0.7152, 0.0722][index] ?? 0);
  }, 0);
}

export function readableOn(background: string, preferred: string): string {
  const bg = luminance(background);
  const fg = luminance(preferred);
  if ((Math.max(bg, fg) + 0.05) / (Math.min(bg, fg) + 0.05) >= 4.5) return preferred;
  return bg > 0.179 ? "#000000" : "#FFFFFF";
}

/** Approximate a custom RGB accent on a console limited to its system palette. */
function ansiHue(hex: string): number {
  const values = rgb(hex);
  const high = Math.max(...values);
  const low = Math.min(...values);
  if (high - low < 32) return 37;
  const mask = values.reduce((n, value, i) => n + (value > (high + low) / 2 ? 1 << i : 0), 0);
  return 30 + mask;
}

export function resolveTheme(value: string): TerminalTheme | undefined {
  const id = value.trim().toLowerCase();
  const preset = presets.find(item => item.id === id || item.label === id);
  if (preset) return preset;
  const match = /^(#[a-f0-9]{6})(?:[ \t]+(#[a-f0-9]{6}))?$/.exec(id);
  if (!match?.[1]) return undefined;

  const accent = match[1].toUpperCase();
  const panel = match[2]?.toUpperCase();
  return {
    id: panel ? accent + " " + panel : accent, label: "自定义", accent,
    panel: panel ?? brand.panel, ansi: ansiHue(accent),
  };
}
