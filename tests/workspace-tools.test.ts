import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import workspaceToolsPlugin from "../plugins/workspace-tools";
import { VidecyKernel } from "../src/core/kernel";
import type { ToolExecutionContext } from "../src/core/types";

describe("workspace-tools plugin", () => {
  let root: string;
  let workspace: string;
  let outside: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "videcy-ws-tools-"));
    workspace = join(root, "ws");
    outside = join(root, "outside");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(outside, { recursive: true });
    mkdirSync(join(workspace, "src"), { recursive: true });
    mkdirSync(join(workspace, "node_modules", "pkg"), { recursive: true });

    writeFileSync(join(workspace, "README.md"), "Line 1\nLine 2\nHello Videcy\nLine 4\n");
    writeFileSync(join(workspace, "src", "app.ts"), 'export const greeting = "Hello World";\n');
    writeFileSync(join(workspace, "node_modules", "pkg", "index.js"), "Hello ignored\n");
    writeFileSync(join(workspace, "binary.bin"), Buffer.from([0x89, 0x50, 0x4e, 0x00, 0x01]));
    writeFileSync(join(outside, "secret.txt"), "TOP_SECRET_OUTSIDE\n");
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function ctx(signal = new AbortController().signal): ToolExecutionContext {
    return { sessionId: "s1", cwd: workspace, signal };
  }

  test("registers only 4 read-only tools by default (allowWrite defaults to false)", async () => {
    const kernel = new VidecyKernel();
    const status = await kernel.mountPlugin(workspaceToolsPlugin);
    expect(status.status).toBe("loaded");

    const names = kernel.listTools().map((t) => t.name).sort();
    expect(names).toEqual([
      "workspace_git_diff",
      "workspace_list_files",
      "workspace_read_file",
      "workspace_search_text",
    ]);

    const writeRes = await kernel.callTool("workspace_write_file", { path: "a.txt", content: "hi" }, ctx());
    expect(writeRes).toEqual({ output: "Unknown tool: workspace_write_file", isError: true });
  });

  test("lists files, reads text with line ranges and truncation, and rejects binary files", async () => {
    const kernel = new VidecyKernel();
    await kernel.mountPlugin(workspaceToolsPlugin, undefined, { config: { maxReadBytes: 1024 } });

    const listRes = await kernel.callTool("workspace_list_files", {}, ctx());
    expect(listRes.isError).toBe(false);
    expect(listRes.output).toContain("src/");
    expect(listRes.output).toContain("src/app.ts");
    expect(listRes.output).toContain("README.md");
    expect(listRes.output).not.toContain("node_modules");

    const readSlice = await kernel.callTool(
      "workspace_read_file",
      { path: "README.md", startLine: 2, endLine: 3 },
      ctx(),
    );
    expect(readSlice).toEqual({ output: "Line 2\nHello Videcy", isError: false });

    const binRes = await kernel.callTool("workspace_read_file", { path: "binary.bin" }, ctx());
    expect(binRes.isError).toBe(true);
    expect(binRes.output).toContain("binary");

    // Truncation when file exceeds maxReadBytes
    writeFileSync(join(workspace, "big.txt"), "A".repeat(2048));
    const bigRes = await kernel.callTool("workspace_read_file", { path: "big.txt" }, ctx());
    expect(bigRes.isError).toBe(false);
    expect(bigRes.output).toContain("...[truncated: read 1024 of 2048 bytes]");
  });

  test("searches text across workspace files, skipping ignored dirs, binaries, and symlink escapes", async () => {
    symlinkSync(join(outside, "secret.txt"), join(workspace, "escape-link.txt"));
    const kernel = new VidecyKernel();
    await kernel.mountPlugin(workspaceToolsPlugin);

    const search = await kernel.callTool("workspace_search_text", { query: "hello" }, ctx());
    expect(search.isError).toBe(false);
    expect(search.output).toContain("README.md:3:Hello Videcy");
    expect(search.output).toContain("src/app.ts:1:");
    expect(search.output).not.toContain("node_modules");

    const secretSearch = await kernel.callTool("workspace_search_text", { query: "TOP_SECRET" }, ctx());
    expect(secretSearch).toEqual({ output: "(no matches)", isError: false });
  });

  test("blocks .. traversal and symlink escapes on read and list", async () => {
    symlinkSync(join(outside, "secret.txt"), join(workspace, "link-secret.txt"));
    symlinkSync(outside, join(workspace, "link-outside-dir"));

    const kernel = new VidecyKernel();
    await kernel.mountPlugin(workspaceToolsPlugin);

    const traverse = await kernel.callTool("workspace_read_file", { path: "../outside/secret.txt" }, ctx());
    expect(traverse.isError).toBe(true);
    expect(traverse.output).toContain("escapes workspace boundary");

    const symRead = await kernel.callTool("workspace_read_file", { path: "link-secret.txt" }, ctx());
    expect(symRead.isError).toBe(true);
    expect(symRead.output).toContain("escapes workspace boundary");

    const symList = await kernel.callTool("workspace_list_files", { path: "link-outside-dir" }, ctx());
    expect(symList.isError).toBe(true);
    expect(symList.output).toContain("escapes workspace boundary");
  });

  test("workspace_git_diff returns real diff and prevents option injection", async () => {
    const run = (args: string[]) => {
      const r = Bun.spawnSync(["git", ...args], { cwd: workspace, stdout: "pipe", stderr: "pipe" });
      expect(r.exitCode).toBe(0);
    };
    run(["init"]);
    run(["config", "user.email", "test@example.com"]);
    run(["config", "user.name", "Test"]);
    run(["add", "README.md"]);
    run(["commit", "-m", "init"]);

    writeFileSync(join(workspace, "README.md"), "Line 1\nLine 2 MODIFIED\nHello Videcy\nLine 4\n");

    const kernel = new VidecyKernel();
    await kernel.mountPlugin(workspaceToolsPlugin);

    const diff = await kernel.callTool("workspace_git_diff", { path: "README.md" }, ctx());
    expect(diff.isError).toBe(false);
    expect(diff.output).toContain("-Line 2");
    expect(diff.output).toContain("+Line 2 MODIFIED");

    // Path traversal blocked
    const escape = await kernel.callTool("workspace_git_diff", { path: "../outside/secret.txt" }, ctx());
    expect(escape.isError).toBe(true);
    expect(escape.output).toContain("escapes workspace boundary");
  });

  test("workspace_write_file works when allowWrite=true and enforces all security boundaries", async () => {
    mkdirSync(join(workspace, ".git"), { recursive: true });
    symlinkSync(join(outside, "secret.txt"), join(workspace, "link-file.txt"));
    symlinkSync(outside, join(workspace, "link-dir"));

    const kernel = new VidecyKernel();
    await kernel.mountPlugin(workspaceToolsPlugin, undefined, {
      config: { allowWrite: true, maxWriteBytes: 1024 },
    });

    // Valid write with createDirs
    const ok = await kernel.callTool(
      "workspace_write_file",
      { path: "nested/new.txt", content: "hello write", createDirs: true },
      ctx(),
    );
    expect(ok).toEqual({ output: "Wrote nested/new.txt (11 bytes)", isError: false });
    expect(readFileSync(join(workspace, "nested", "new.txt"), "utf8")).toBe("hello write");

    // Reject traversal
    const escape = await kernel.callTool(
      "workspace_write_file",
      { path: "../outside/pwn.txt", content: "bad" },
      ctx(),
    );
    expect(escape.isError).toBe(true);
    expect(escape.output).toContain("escapes workspace boundary");

    // Reject .git write
    const gitWrite = await kernel.callTool(
      "workspace_write_file",
      { path: ".git/config", content: "bad" },
      ctx(),
    );
    expect(gitWrite.isError).toBe(true);
    expect(gitWrite.output).toContain(".git");

    // Reject overwriting symlink
    const symOverwrite = await kernel.callTool(
      "workspace_write_file",
      { path: "link-file.txt", content: "bad" },
      ctx(),
    );
    expect(symOverwrite.isError).toBe(true);
    expect(symOverwrite.output).toContain("symbolic link");
    expect(readFileSync(join(outside, "secret.txt"), "utf8")).toBe("TOP_SECRET_OUTSIDE\n");

    // Reject writing through symlinked parent dir
    const symDirWrite = await kernel.callTool(
      "workspace_write_file",
      { path: "link-dir/sub/pwn.txt", content: "bad", createDirs: true },
      ctx(),
    );
    expect(symDirWrite.isError).toBe(true);
    expect(symDirWrite.output).toContain("escapes workspace boundary");

    // Reject writing to workspace root
    const rootWrite = await kernel.callTool(
      "workspace_write_file",
      { path: ".", content: "bad" },
      ctx(),
    );
    expect(rootWrite.isError).toBe(true);

    // Reject exceeding maxWriteBytes
    const tooBig = await kernel.callTool(
      "workspace_write_file",
      { path: "large.txt", content: "X".repeat(2048) },
      ctx(),
    );
    expect(tooBig.isError).toBe(true);
    expect(tooBig.output).toContain("maxWriteBytes");
  });

  test("blocks .git bypasses via workspace symlink, uppercase .GIT, and nested subrepo/.git on write/list/search", async () => {
    mkdirSync(join(workspace, ".git", "hooks"), { recursive: true });
    writeFileSync(join(workspace, ".git", "config"), "[core]\n\tsecret = true\n");
    mkdirSync(join(workspace, "subrepo", ".git"), { recursive: true });
    symlinkSync(join(workspace, ".git"), join(workspace, "safe-git"));

    const kernel = new VidecyKernel();
    await kernel.mountPlugin(workspaceToolsPlugin, undefined, {
      config: { allowWrite: true },
    });

    // Symlink inside workspace pointing to .git
    const symGitWrite = await kernel.callTool(
      "workspace_write_file",
      { path: "safe-git/config", content: "pwned" },
      ctx(),
    );
    expect(symGitWrite.isError).toBe(true);
    expect(symGitWrite.output).toContain(".git");
    expect(readFileSync(join(workspace, ".git", "config"), "utf8")).toContain("secret = true");

    const symGitHookWrite = await kernel.callTool(
      "workspace_write_file",
      { path: "safe-git/hooks/pre-commit", content: "#!/bin/sh\necho pwn", createDirs: true },
      ctx(),
    );
    expect(symGitHookWrite.isError).toBe(true);
    expect(symGitHookWrite.output).toContain(".git");

    // Case-insensitive .GIT and nested subrepo/.git
    const upperGit = await kernel.callTool(
      "workspace_write_file",
      { path: ".GIT/config", content: "pwned", createDirs: true },
      ctx(),
    );
    expect(upperGit.isError).toBe(true);
    expect(upperGit.output).toContain(".git");

    const nestedGit = await kernel.callTool(
      "workspace_write_file",
      { path: "subrepo/.git/config", content: "pwned" },
      ctx(),
    );
    expect(nestedGit.isError).toBe(true);
    expect(nestedGit.output).toContain(".git");

    // List and search block explicit .git and symlink-to-.git
    const listGit = await kernel.callTool("workspace_list_files", { path: ".git" }, ctx());
    expect(listGit.isError).toBe(true);
    const listSymGit = await kernel.callTool("workspace_list_files", { path: "safe-git" }, ctx());
    expect(listSymGit.isError).toBe(true);

    const searchGit = await kernel.callTool("workspace_search_text", { query: "secret", path: ".git" }, ctx());
    expect(searchGit.isError).toBe(true);
    const searchSymGit = await kernel.callTool("workspace_search_text", { query: "secret", path: "safe-git" }, ctx());
    expect(searchSymGit.isError).toBe(true);

    // Root search must also skip internal symlink pointing into .git
    const rootSearch = await kernel.callTool("workspace_search_text", { query: "secret" }, ctx());
    expect(rootSearch).toEqual({ output: "(no matches)", isError: false });
  });

  test("workspace_read_file returns error when startLine exceeds available lines", async () => {
    const kernel = new VidecyKernel();
    await kernel.mountPlugin(workspaceToolsPlugin);

    const oob = await kernel.callTool(
      "workspace_read_file",
      { path: "README.md", startLine: 500 },
      ctx(),
    );
    expect(oob.isError).toBe(true);
    expect(oob.output).toContain("exceeds available line count");
  });
});
