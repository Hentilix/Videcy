import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import multiOpinion from "../plugins/multi-opinion";
import { VidecyKernel } from "../src/core/kernel";
import { MessageMetrics, MessageTrace } from "../src/web/MessageTrace";
import { Markdown, parseInlineNodes, parseMarkdownBlocks, sanitizeLinkUrl } from "../src/web/Markdown";

const render = (text: string) => renderToStaticMarkup(createElement(Markdown, {text}));

test("Markdown renders semantic blocks, inline nodes, safe links and literal single lines", () => {
  const text = "# H1\n## H2\n### H3\n\n**strong** *em* `x`\n- a\n- b\n1. c\n2. d\n> quote";
  expect(parseMarkdownBlocks(text)).toHaveLength(7);
  expect(render(text)).toContain("<h1>H1</h1><h2>H2</h2><h3>H3</h3>");
  expect(render(text)).toContain("<p><strong>strong</strong> <em>em</em> <code>x</code></p>");
  expect(render(text)).toContain("<ul><li>a</li><li>b</li></ul><ol><li>c</li><li>d</li></ol>");
  expect(render(text)).toContain("<blockquote>quote</blockquote>");
  expect(render("plain")).toBe("<p>plain</p>");
  expect(parseInlineNodes("a **b**")).toHaveLength(2);
  expect(render("[site](https://example.org/a)")).toContain('href="https://example.org/a" target="_blank" rel="noopener noreferrer"');
  expect(sanitizeLinkUrl("http://example.org/")).toBe("http://example.org/");
});

test("raw HTML stays text and unsafe link protocols never create anchors", () => {
  const html = render("<script>alert(1)</script>\n<img src=x onerror=alert(1)>");
  expect(html).toContain("&lt;script&gt;");
  expect(html).toContain("&lt;img");
  expect(html).not.toMatch(/<(script|img)/);
  for (const raw of ["javascript:alert(1)", "data:text/html,<script>", "vbscript:msgbox", "//evil.com",
    "  JavaScript:alert(1)", "java\tscript:alert(1)", "/local", "file:///tmp/x"]) {
    expect(sanitizeLinkUrl(raw)).toBeNull();
    expect(render("[x]("+raw+")")).not.toMatch(/<a |href=|<script/);
  }
});

test("diff and patch headers, hunks and changes stay distinct even during streaming", () => {
  for (const language of ["diff", "patch"]) {
    const body = "```"+language+"\n--- a\n+++ b\n@@ -1 +1 @@\n-old\n+new";
    for (const input of [body,body+"\n```"]) {
      const html = render(input);
      expect(html).toContain("<pre><code>");
      for (const [name,text] of [["old","--- a"],["new","+++ b"],["hunk","@@ -1 +1 @@"],["del","-old"],["add","+new"]]) {
        expect(html).toContain(`class="diff-${name}">${text}</span>`);
      }
    }
  }
  expect(render("```js\n<script>")).toContain("<pre><code>&lt;script&gt;</code></pre>");
});

test("legacy trace fields are validated independently before rendering", () => {
  for (const raw of ['{"thinking":{"bad":true}}', '{"toolCalls":{}}', '{"toolCalls":[null,1,{},false]}']) {
    expect(renderToStaticMarkup(createElement(MessageTrace, JSON.parse(raw)))).toBe("");
  }
  expect(renderToStaticMarkup(createElement(MessageMetrics, JSON.parse('{"usage":0}')))).toBe("");
  const invalid = JSON.parse('{"durationMs":{}, "usage":{"inputTokens":-1,"costUsd":"unknown"}}');
  expect(renderToStaticMarkup(createElement(MessageMetrics, invalid))).toBe("");
});

test("pipe tables align headers and cells, keeping default styles absent", () => {
  const text = "| **名称** | 左 | 中 | 右 |\n| --- | :--- | :---: | ---: |\n| *值* | a | b | 42 |";
  expect(parseMarkdownBlocks(text)).toEqual([{
    type: "table", headers: ["**名称**", "左", "中", "右"], alignments: [null, "left", "center", "right"],
    rows: [["*值*", "a", "b", "42"]],
  }]);
  expect(render(text)).toBe(
    '<div class="md-table-wrap"><table class="md-table"><thead><tr><th><strong>名称</strong></th>' +
    '<th style="text-align:left">左</th><th style="text-align:center">中</th><th style="text-align:right">右</th>' +
    '</tr></thead><tbody><tr><td><em>值</em></td><td style="text-align:left">a</td>' +
    '<td style="text-align:center">b</td><td style="text-align:right">42</td></tr></tbody></table></div>');
});

test("tables accept missing edge pipes, single dashes and no body", () => {
  const text = "A | B\r\n-|-:";
  expect(parseMarkdownBlocks(text)).toEqual([{
    type: "table", headers: ["A", "B"], alignments: [null, "right"], rows: [],
  }]);
  expect(render(text)).toContain("</thead></table>");
  expect(render("| X |\n| - |\n| a \\|")).toContain("<td>a |</td>");
});

test("escaped and code pipes stay literal, unmatched or empty backticks do not swallow columns", () => {
  const text = [
    "A \\| B | `x | y`", "--- | ---",
    "a \\| b | tail \\|", "`a | b` | `a \\| b`", "`a | b", "`` | z",
  ].join("\n");
  expect(parseMarkdownBlocks(text)).toEqual([{
    type: "table", headers: ["A | B", "`x | y`"], alignments: [null, null],
    rows: [["a | b", "tail |"], ["`a | b`", "`a | b`"], ["`a", "b"], ["``", "z"]],
  }]);
  expect(render(text)).toContain("<td><code>a | b</code></td><td><code>a | b</code></td>");
});

test("table rows pad missing cells and discard extras, preserving empty cells", () => {
  const text = "A | B | C\n---|---|---\n1 | 2\n| 3 || 5 | 6 |";
  expect(render(text)).toContain("<tr><td>1</td><td>2</td><td></td></tr><tr><td>3</td><td></td><td>5</td></tr>");
});

test("table padding stops at 10,000 body cells and oversized tables fall back as a whole", () => {
  const header = "|".repeat(401) + "\n" + "-|".repeat(400);
  const atLimit = header + "\n||".repeat(25);
  const block = parseMarkdownBlocks(atLimit)[0]!;
  expect(block.type).toBe("table");
  if (block.type === "table") {
    expect(block.rows).toHaveLength(25);
    expect(block.rows[24]).toHaveLength(400);
  }
  for (const text of [atLimit + "\n||", header + "\n||".repeat(400),
    "|".repeat(10_002) + "\n" + "-|".repeat(10_001)]) {
    const blocks = parseMarkdownBlocks(text);
    expect(blocks.map(b => b.type)).toEqual(["p"]);
    expect(blocks[0]).toEqual({type: "p", text});
    expect(render(text)).toBe("<p>" + text + "</p>");
  }
  const overflow = atLimit + "\n||\n<script> | B\n-|-";
  expect(render(overflow + "\n# Next\nA | B\n-|-")).toContain(
    "&lt;script&gt; | B\n-|-</p><h1>Next</h1><div class=\"md-table-wrap\">");
});

test("partial, pipe-free and invalid table candidates remain paragraphs", () => {
  for (const text of ["a | b", "| A | B |\n| 1 | 2 |", "| A | B |\n| --- |", "| : | :: |",
    "|\n| - |", "A \\| B\n| - |", "`a | b`\n| - |", "| A |\n---",
    ...["", ":", "::", "-:-", "--x"].map(cell => "A | B\n| - | " + cell + " |")]) {
    expect(parseMarkdownBlocks(text)).toEqual([{type: "p", text}]);
  }
});

test("tables respect streaming fences and neighboring block boundaries even with pipes", () => {
  const table = "A | B\n---|---\n1 | 2";
  expect(parseMarkdownBlocks("```md\n" + table)).toEqual([{type: "code", language: "md", text: table}]);
  expect(render("```md\n" + table)).toContain("<pre><code>" + table + "</code></pre>");
  for (const [line, type] of [
    ["# A | B", "h1"], ["- A | B", "ul"], ["1. A | B", "ol"], ["> A | B", "blockquote"],
    ["```md|x", "code"],
  ] as const) {
    expect(parseMarkdownBlocks(table + "\n" + line).map(b => b.type)).toEqual(["table", type]);
    expect(parseMarkdownBlocks(line + "\n---|---")[0]!.type).toBe(type);
  }
  for (const tail of ["\nA | B", "plain", "a \\| b", "`a | b`", "|"]) {
    expect(parseMarkdownBlocks(table + "\n" + tail).map(b => b.type)).toEqual(["table", "p"]);
  }
});

test("table headers and body escape HTML, reject unsafe links and keep safe ones", () => {
  const row = "<script>alert(1)</script> | <img src=x onerror=alert(1)> | [x](javascript:alert(1)) | [y](data:text/html,<b>1</b>) | [ok](https://example.org/)";
  const html = render([row, "-|-|-|-|-", row].join("\n"));
  for (const tag of ["th", "td"]) {
    expect(html).toContain(`<${tag}>&lt;script&gt;alert(1)&lt;/script&gt;</${tag}><${tag}>&lt;img src=x onerror=alert(1)&gt;</${tag}>`);
    expect(html).toContain(`<${tag}>x</${tag}><${tag}>y</${tag}><${tag}><a href="https://example.org/" target="_blank" rel="noopener noreferrer">ok</a>`);
  }
  expect(html).not.toMatch(/<script|<img|javascript:|data:/i);
});

test("multi-opinion compare and council reports round-trip backend and role pipes", async () => {
  const kernel = new VidecyKernel();
  try {
    const provider = await kernel.mountPlugin({name: "test:tables", setup(ctx) {
      for (const id of ["test:a|1", "test:b"]) {
        ctx.registerBackend({id, name: id, kind: "local", description: id, available: () => true,
          async run(_, emit) { emit({type: "usage", inputTokens: 2, outputTokens: 3}); },
        });
      }
    }});
    expect(provider.status).toBe("loaded");
    const plugin = await kernel.mountPlugin(multiOpinion, undefined, {
      config: {members: [{name: "架构|安全", backendId: "test:a|1"}]},
    });
    expect(plugin.status).toBe("loaded");
    const context = {sessionId: "tables", cwd: process.cwd(), kernel};
    const result = ["ok", expect.stringMatching(/^\d+ ms$/), "5"];
    for (const {name, args, headers, rows} of [
      {name: "compare", args: "test:a|1,test:b check", headers: ["后端", "状态", "耗时", "Token"],
        rows: [["test:a|1", ...result], ["test:b", ...result]]},
      {name: "council", args: "check", headers: ["角色", "后端", "状态", "耗时", "Token"],
        rows: [["架构|安全", "test:a|1", ...result]]},
    ]) {
      const command = kernel.listCommands().find(c => c.name === name)!;
      const report = await command.run(args, context);
      expect(parseMarkdownBlocks(report).filter(b => b.type === "table")).toEqual([{
        type: "table", headers, alignments: headers.map(() => null), rows,
      }]);
      const html = render(report);
      expect(html).toContain("<td>test:a|1</td><td>ok</td>");
      if (name === "council") expect(html).toContain("<td>架构|安全</td>");
    }
  } finally {
    await kernel.disposeAll();
  }
});
