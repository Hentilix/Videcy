import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { presets } from "../src/core/theme-registry";

const source = (path: string) => readFileSync("src/web/" + path, "utf8");
const css = source("styles.css").replace(/\/\*[\s\S]*?\*\//g, "");

test("only explicit curtain classes paint a sweep and disabled controls keep it closed", () => {
  // The sweep has declarations ahead of its nested pseudo-element.
  const sweep = css.match(/([^{}]+)\{[^{}]*&::before\s*\{[^{}]*background:\s*var\(--hover-curtain-bg\)[^{}]*\}/);
  expect(sweep?.[1].trim()).toBe(":where(.btn-curtain, .btn-curtain-danger)");
  expect(sweep?.[0]).toContain("transform: scaleX(0)");
  expect(css.match(/var\(--hover-curtain-bg\)/g)).toHaveLength(1);
  expect(css).toMatch(/&:hover:not\(:disabled\):not\(\.disabled\):not\(\[aria-disabled="true"\]\)\s*\{[^{}]*&::before\s*\{\s*transform: scaleX\(1\)/);
  expect(css).toMatch(/input\[type="file"\]:enabled::file-selector-button:hover\s*\{\s*background: var\(--surface-active\)/);
});

test("scroll-to-bottom stays absolutely positioned and uses neutral ghost feedback without a curtain", () => {
  const button = source("App.tsx").match(/<button\b[^>]*data-action="scroll-to-bottom"[^>]*>/)?.[0];
  expect(button).toContain('className="btn btn-ghost"');
  expect(button).not.toContain("btn-curtain");
  const position = css.match(/\[data-action="scroll-to-bottom"\]\s*\{([^}]+)\}/)?.[1];
  expect(position).toMatch(/position:\s*absolute/);
  expect(position).not.toMatch(/(?:border|background|box-shadow)\s*:/);
  const ghost = css.match(/\.btn-ghost\s*\{([^}]+)\}/)?.[1];
  expect(ghost).toMatch(/background:\s*transparent/);
  expect(ghost).toMatch(/border:\s*(none|0)/);
  expect(ghost).not.toContain("box-shadow");
  expect(css).toMatch(/:where\(\s*\.btn-ghost,[^{}]*\):hover[^{]*\{\s*background:\s*var\(--surface-hover\)/);
});

test("overlays, confirmations, approvals and suggestions suppress even an opted-in button", () => {
  const guard = css.match(/:is\(([^{}]+?)\)\s+:is\(\.btn-curtain, \.btn-curtain-danger\)\s*\{[^{}]*&::before\s*\{\s*content: none;\s*display: none;/);
  const ancestors = guard?.[1].split(",").map(s => s.trim());
  for (const selector of [
    '[role="dialog"]', "[popover]", ".floating-menu", ".composer-menu", ".mention-popover", ".prompt-popover",
    ".inline-confirm", "[data-confirm-delete]", "[data-confirm-stop-terminal]", "[data-tool-approval]",
    ".suggested-prompts", ".quick-reply-suggestions", ".selection-action-bar",
  ]) expect(ancestors).toContain(selector);
});

test("ten action groups, including both Studio saves, exhaust the web opt-ins", () => {
  const allowed: Record<string, number[]> = {};
  for (const file of new Bun.Glob("**/*.{ts,tsx}").scanSync("src/web")) {
    const classes = source(file).match(/\bbtn-curtain(?:-danger)?\b/g) ?? [];
    if (classes.length) allowed[file] = [classes.filter(c => c === "btn-curtain").length, classes.filter(c => c.endsWith("-danger")).length];
  }
  expect(allowed).toEqual({
    "App.tsx": [1, 0], "Composer.tsx": [2, 1], "SideChatPanel.tsx": [1, 1],
    "ArtifactPanel.tsx": [2, 1], "PluginStudio.tsx": [2, 0],
  });
});

test("paper plane, font stack and reduced motion", () => {
  expect(source("icons.tsx")).toContain('send: "M21 3 11 13M21 3l-6.5 18-3.5-8-8-3.5L21 3z"');
  expect(css).toContain('--font-sans: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Segoe UI", system-ui, sans-serif;');
  expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)\s*\{\s*\*, \*::before, \*::after[^{]*\{[^}]*transition: none !important;/);
});

function contrastWithWhite(hex: string, factor = 1) {
  const [r, g, b] = hex.slice(1).match(/../g)!.map(pair => {
    const v = parseInt(pair, 16) * factor / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 1.05 / (0.2126 * r + 0.7152 * g + 0.0722 * b + 0.05);
}

test("white on light, dark, soft-dark, danger and every preset meets WCAG 4.5:1", () => {
  const light = css.match(/:root\[data-theme="light"\] \{([^}]+)\}/)![1];
  const dark = css.match(/:root\[data-theme="soft-dark"\],\s*:root\[data-theme="dark"\] \{([^}]+)\}/)![1];
  expect(light).toContain("--accent-on: #FFFFFF;");
  expect(light).toContain("--hover-curtain-fg: var(--accent-on);");
  expect(light).toContain("--hover-curtain-bg: var(--accent);");
  expect(dark).toContain("--hover-curtain-bg: color-mix(in srgb, var(--accent) 60%, #000000);");
  const defaults = { light: light.match(/--accent: (#[\da-f]+);/i)![1], dark: dark.match(/--accent: (#[\da-f]+);/i)![1] };
  expect(defaults).toEqual({ light: "#0066CC", dark: "#2997FF" });
  expect(light).toContain("--err: #D92D20;");
  expect(css).toMatch(/\.btn-curtain-danger \{[^}]*--hover-curtain-bg: var\(--err\)/);
  expect(css).toMatch(/:is\(\[data-theme="dark"\], \[data-theme="soft-dark"\]\) \.btn-curtain-danger \{\s*--hover-curtain-bg: #D92D20;/);
  expect(contrastWithWhite("#D92D20")).toBeGreaterThanOrEqual(4.5);
  expect(contrastWithWhite(defaults.light)).toBeGreaterThanOrEqual(4.5);
  expect(contrastWithWhite(defaults.dark, 0.6)).toBeGreaterThanOrEqual(4.5);
  expect(presets).toHaveLength(8);
  for (const { id, base, colors } of presets) {
    expect(contrastWithWhite(colors.accent ?? defaults[base], base === "dark" ? 0.6 : 1), id).toBeGreaterThanOrEqual(4.5);
  }
});
