import type { CustomThemeDefinition } from "./types";
export const colorKeys = [
  "surfaceSidebar",
  "surfaceMain",
  "surfaceSubtle",
  "surfaceElevated",
  "surfaceCode",
  "textPrimary",
  "textSecondary",
  "accent",
  "accentHover",
  "borderSubtle",
  "borderStrong",
] as const;
export function isSafeFontFamily(v: unknown): v is string {
  return typeof v === "string" && /^[a-zA-Z0-9 ,"'._-]{0,160}$/.test(v);
}
export function isSafeCssColor(v: unknown): v is string {
  if (typeof v !== "string" || v.length > 80 || /[\x00-\x1f\x7f]/.test(v)) return false;
  if (/^#(?:[\da-f]{3}|[\da-f]{6}|[\da-f]{8})$/i.test(v)) return true;
  const m = /^(rgba?|hsla?)\(([\d.% ,]+)\)$/i.exec(v);
  if (!m) return false;
  const fn = m[1].toLowerCase(),
    parts = m[2].split(",").map((x) => x.trim());
  if (parts.length !== fn.length) return false;
  return parts.every((x, i) => {
    if (i === 3) return /^(?:\d+\.?\d*|\.\d+)$/.test(x) && Number(x) <= 1;
    if (fn.startsWith("rgb")) return /^\d+$/.test(x) && Number(x) <= 255;
    return (i ? /^\d+(?:\.\d+)?%$/ : /^\d+(?:\.\d+)?$/).test(x) && parseFloat(x) <= (i ? 100 : 360);
  });
}
export function validTheme(v: unknown): v is Omit<CustomThemeDefinition, "updatedAt"> {
  if (!v || typeof v !== "object") return false;
  const { id, name, base, colors } = v as CustomThemeDefinition;
  return (
    Object.keys(v).every((k) => ["id", "name", "base", "colors", "updatedAt"].includes(k)) &&
    typeof id === "string" &&
    /^[a-z0-9][a-z0-9_-]{0,47}$/.test(id) &&
    typeof name === "string" &&
    !!name.trim() &&
    name.length <= 60 &&
    !name.includes("\0") &&
    (base === "light" || base === "dark") &&
    !!colors &&
    typeof colors === "object" &&
    !Array.isArray(colors) &&
    Object.entries(colors).every(([k, v]) => colorKeys.some((x) => x === k) && isSafeCssColor(v))
  );
}
function preset(
  id: string,
  name: string,
  base: "light" | "dark",
  main?: string,
  subtle?: string,
  text?: string,
  accent?: string,
) {
  return {
    id,
    name,
    base,
    colors: main
      ? {
          surfaceMain: main,
          surfaceElevated: main,
          surfaceCode: subtle,
          surfaceSidebar: subtle,
          surfaceSubtle: subtle,
          textPrimary: text,
          accent,
          accentHover: accent,
        }
      : {},
  };
}
export const presets = [
  preset("apple-light", "Apple Light", "light"),
  preset("solarized-light", "Solarized Light", "light", "#fdf6e3", "#eee8d5", "#586e75", "#006eaa"),
  preset("paper-light", "Paper", "light", "#faf9f6", "#f1ede6", "#312d28", "#934a29"),
  preset("mint", "Mint", "light", "#f6fffc", "#e5f5ee", "#16382b", "#006b4f"),
  preset("apple-dark", "Apple Dark", "dark"),
  preset("nord", "Nord", "dark", "#2e3440", "#3b4252", "#eceff4", "#88c0d0"),
  preset("dracula", "Dracula", "dark", "#282a36", "#343746", "#f8f8f2", "#bd93f9"),
  preset("midnight", "Midnight", "dark", "#101622", "#182339", "#edf2ff", "#90b5ff"),
];
