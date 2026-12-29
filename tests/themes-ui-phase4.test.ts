import { test, expect } from "bun:test";
import { presets, isSafeCssColor, isSafeFontFamily, validTheme } from "../src/web/themes";
test("theme palettes and safe CSS tokens", () => {
  for (const base of ["light", "dark"]) expect(presets.filter((x) => x.base === base)).toHaveLength(4);
  for (const color of ["#abc", "#abc123ff", "rgba(1, 2, 255, .3)", "hsl(360,100%,50%)"])
    expect(isSafeCssColor(color)).toBe(true);
  for (const color of ["#fff;", "url(x)", "rgba(256,0,0,1)", "hsl(0,101%,0%)", "var(--x)", "#abc\n"])
    expect(isSafeCssColor(color)).toBe(false);
  expect(isSafeFontFamily("Mono;url(x)")).toBe(false);
  expect(validTheme({ id: "xx", name: "A", base: "dark", colors: { accent: "red" } })).toBe(false);
});
