import { test, expect } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Markdown } from "../src/web/Markdown";
import { MessageTrace } from "../src/web/MessageTrace";
test("math and code flags keep plain prices and escape markup", () => {
  for (const enabled of [true, false]) {
    const out = renderToStaticMarkup(
      createElement(Markdown, {
        text: "$x^2$ costs $5 <script>\n```ts\na\nb\n```",
        singleDollarMath: enabled,
        wordWrap: enabled,
        showLineNumbers: enabled,
      }),
    );
    expect(out.includes('data-math="inline"')).toBe(enabled);
    expect(out).toContain("$5 &lt;script&gt;");
    expect(out.includes("code-line-no")).toBe(enabled);
    expect(out).toContain('data-word-wrap="' + (enabled ? "on" : "off") + '"');
    const trace = renderToStaticMarkup(
      createElement(MessageTrace, {
        showEditDiffPreview: enabled,
        toolCalls: [
          {
            id: "x",
            name: "workspace_write_file",
            status: "ok",
            input: {},
            output: "Wrote x (3 bytes)\n@@ line 1 @@\n-old\n+new",
          },
        ],
      }),
    );
    expect(trace.includes("diff-add")).toBe(enabled);
    expect(trace.includes("-old")).toBe(enabled);
  }
});
