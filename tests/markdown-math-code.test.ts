import { test, expect } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CodeBlock, Markdown } from "../src/web/Markdown";
import { MessageTrace } from "../src/web/MessageTrace";
import { collectRecentDirectories } from "../src/web/Sidebar";
import { shellCdPrefix, joinRemoteSubdir, parentRemoteCwd } from "../src/web/ArtifactPanel";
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

test("trace summaries keep plain output last, status labels and streaming reasoning", () => {
  for (const [status, label] of [["running","运行中"],["ok","完成"],["error","失败"]] as const) {
    const html = renderToStaticMarkup(createElement(MessageTrace, {
      thinking: "first\nsecond", streaming: true, hasOutputText: true,
      toolCalls: [{ id: "1", name: "read", input: "path", output: "content", status }],
    }));
    expect(html).toContain('class="trace-summary-meta">2 行');
    expect(html).toContain('class="trace-tool-name">read');
    expect(html).toContain('class="trace-status-pill">' + label);
    expect(html).toContain('class="trace-io-label">参数');
    expect(html).toContain('class="trace-io-label">结果');
    expect(html).toEndWith("<pre>content</pre></details>");
    expect(html).not.toContain("<button");
  }
  expect(renderToStaticMarkup(createElement(MessageTrace, {thinking:"partial", streaming:true}))).toContain("推理中…");
  expect(renderToStaticMarkup(createElement(MessageTrace, {thinking:42, toolCalls:[null, {}]} as never))).toBe("");
});

test("code metadata counts lines with one copy action", () => {
  for (const [text, count] of [["",1],["a\nb",2]] as const) {
    const html = renderToStaticMarkup(createElement(CodeBlock, {language:"ts", text}));
    expect(html).toContain('class="code-lang">ts');
    expect(html).toContain('class="code-lines">' + count + " 行");
    expect(html.match(/<button/g)).toHaveLength(1);
    expect(html).toContain(">复制</button>");
  }
});

test("recent directories isolate hosts, keep recency and reserve room for the default", () => {
  const sessions = [2, 4, 3, 6, 5, 1, 7, 8].map(updatedAt => ({
    id: String(updatedAt), title: "", backendId: "local:harness", createdAt: 0, updatedAt,
    cwd: "/local", remoteHostId: "dev", remoteCwd: "~/" + (updatedAt === 8 ? 1 : updatedAt),
  }));
  const mixed = [...sessions, {...sessions[0], remoteHostId:"other", remoteCwd:"~/other", updatedAt:10},
    {...sessions[0], remoteHostId:undefined, remoteCwd:undefined}];
  expect(collectRecentDirectories(mixed,"dev","~/6","~")).toEqual(["~/1","~/7","~/5","~/4","~"]);
  expect(collectRecentDirectories(mixed,"dev","~/6","~/6",2)).toEqual(["~/1","~/7"]);
  expect(collectRecentDirectories(mixed,"dev",undefined,"~/7",2)).toEqual(["~/1","~/7"]);
  expect(collectRecentDirectories(mixed,undefined)).toEqual(["/local"]);
});

test("directory shortcuts safely quote relative paths and respect remote roots", () => {
  expect(shellCdPrefix("a'b/sub dir")).toBe("cd 'a'\\''b/sub dir' && ");
  expect(shellCdPrefix("-")).toBe("cd './-' && ");
  expect(joinRemoteSubdir("~/", "a'b/sub dir")).toBe("~/a'b/sub dir");
  expect(joinRemoteSubdir("/", "deep")).toBe("/deep");
  expect(joinRemoteSubdir("~/../bad", "deep")).toBeNull();
  for (const bad of ["", "..", "a/../b", "/abs", "a\\b", "a\0b", "a\nb", "C:/abs"]) {
    expect(shellCdPrefix(bad)).toBeNull();
    expect(joinRemoteSubdir("~",bad)).toBeNull();
  }
  expect(parentRemoteCwd("~/a/b/")).toBe("~/a");
  expect(parentRemoteCwd("~/a")).toBe("~");
  expect(parentRemoteCwd("/a")).toBe("/");
  for (const root of ["~","/","~/../a","a\\b","a\nb"]) expect(parentRemoteCwd(root)).toBeNull();
});

test("local directory shortcut stays in the workspace even with a competing CDPATH", () => {
  const root = mkdtempSync(join(tmpdir(), "videcy-cdpath-"));
  try {
    const cwd = join(root, "workspace");
    const other = join(root, "other");
    for (const base of [cwd, other]) mkdirSync(join(base, "deep"), { recursive: true });
    const prefix = shellCdPrefix("deep", { platform: "linux", system: { terminalShell: "", windowsShell: "auto" } });
    const result = Bun.spawnSync(["/bin/sh", "-c", prefix + "pwd"], { cwd, env: { CDPATH: other } });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe(join(cwd, "deep") + "\n");
    expect(prefix).toBe("cd './deep' && ");
  } finally {
    rmSync(root, { recursive: true });
  }
});

test("directory shortcuts require a known POSIX shell locally, independent of the SSH shell", () => {
  const system = { terminalShell: "", windowsShell: "auto" } as const;
  expect(shellCdPrefix("deep")).toBe("cd 'deep' && ");
  expect(shellCdPrefix("deep", { system })).toBeNull();
  expect(shellCdPrefix("deep", { platform: "linux" })).toBeNull();
  for (const windowsShell of ["auto", "cmd", "powershell"] as const)
    expect(shellCdPrefix("deep", { platform: "win32", system: { ...system, windowsShell } })).toBeNull();
  expect(shellCdPrefix("deep", { platform: "win32", system: { ...system, windowsShell: "gitbash" } })).toBe("cd './deep' && ");
  for (const terminalShell of ["cmd.exe", "/usr/bin/pwsh", "/custom/shell"])
    expect(shellCdPrefix("deep", { platform: "linux", system: { ...system, terminalShell } })).toBeNull();
  const bash = { platform: "win32", system: { ...system, terminalShell: "C:\\Git\\bin\\bash.exe" } };
  expect(shellCdPrefix("-a'b/sub dir", bash)).toBe("cd './-a'\\''b/sub dir' && ");
  for (const bad of ["", "/abs", "../x", "a\\b", "a\nb"]) expect(shellCdPrefix(bad, bash)).toBeNull();
});
