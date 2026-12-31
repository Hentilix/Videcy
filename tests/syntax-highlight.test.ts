import { test, expect } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  inferLanguageFromFilename,
  renderHighlightedCode,
  tokenizeCode,
} from "../src/web/syntaxHighlight";
import { CodeBlock } from "../src/web/Markdown";

test("tokenizeCode highlights TypeScript keywords, strings, comments, types, and functions", () => {
  const tokens = tokenizeCode('export default function run(x: MyType) { return "ok"; } // note', "ts");
  expect(tokens.some((t) => t.kind === "keyword" && t.text === "export")).toBe(true);
  expect(tokens.some((t) => t.kind === "fn" && t.text === "run")).toBe(true);
  expect(tokens.some((t) => t.kind === "type" && t.text === "MyType")).toBe(true);
  expect(tokens.some((t) => t.kind === "string" && t.text === '"ok"')).toBe(true);
  expect(tokens.some((t) => t.kind === "comment" && t.text === "// note")).toBe(true);
});

test("tokenizeCode highlights JSON keys, strings, booleans, and numbers", () => {
  const tokens = tokenizeCode('{"enabled": true, "count": 42, "name": "demo"}', "json");
  expect(tokens.some((t) => t.kind === "prop" && t.text === '"enabled"')).toBe(true);
  expect(tokens.some((t) => t.kind === "keyword" && t.text === "true")).toBe(true);
  expect(tokens.some((t) => t.kind === "number" && t.text === "42")).toBe(true);
  expect(tokens.some((t) => t.kind === "string" && t.text === '"demo"')).toBe(true);
});

test("CodeBlock renders syntax-highlighted markup by default and escapes HTML", () => {
  const html = renderToStaticMarkup(
    createElement(CodeBlock, {
      language: "ts",
      text: 'const tag = "<script>alert(1)</script>";',
    }),
  );
  expect(html).toContain('class="tok-keyword"');
  expect(html).toContain('class="tok-string"');
  expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  expect(html).not.toContain("<script>");
});

test("inferLanguageFromFilename maps plugin extensions", () => {
  expect(inferLanguageFromFilename("agent-presets.ts")).toBe("ts");
  expect(inferLanguageFromFilename("config.json")).toBe("json");
  expect(inferLanguageFromFilename("tool.py")).toBe("python");
  expect(renderHighlightedCode("plain", "text")).toBeTruthy();
});
