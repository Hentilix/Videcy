import { readFileSync, writeFileSync, renameSync, unlinkSync, lstatSync } from "node:fs";
import { lstat, mkdir, readdir, realpath, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { isPathInside, terminateProcessTree } from "../src/core/process";
import type { RuntimeService, ToolExecutionContext, ToolExecutionResult, VidecyPlugin } from "../src/core/types";

const anchor = (line: string, i: number) => i + 1 + ":" + Bun.hash.crc32(line).toString(16).padStart(8, "0").slice(-4);
function diff(before: string, after: string) {
  const a = before.split("\n"),
    b = after.split("\n");
  let i = 0,
    j = 0;
  while (i < a.length && a[i] === b[i]) i++;
  while (j < Math.min(a.length, b.length) - i && a.at(-1 - j) === b.at(-1 - j)) j++;
  if (i === a.length && i === b.length) return "";
  return [
    "",
    "@@ line " + (i + 1) + " @@",
    ...a.slice(i, a.length - j).map((s) => "-" + s),
    ...b.slice(i, b.length - j).map((s) => "+" + s),
  ]
    .join("\n")
    .slice(0, 16000);
}

export interface WorkspaceToolsConfig {
  allowWrite?: boolean;
  maxReadBytes?: number;
  maxWriteBytes?: number;
  maxSearchResults?: number;
}

const IGNORED_DIRS = new Set([
  ".git",
  ".alma-snapshots",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".turbo",
  ".cache",
  "target",
  "__pycache__",
  ".venv",
  "venv",
]);

const MAX_SEARCH_FILE_BYTES = 512 * 1024;
const MAX_DIFF_CHARS = 100_000;
const GIT_TIMEOUT_MS = 5_000;

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

function toPosixRel(root: string, target: string): string {
  const rel = relative(root, target);
  return sep === "/" ? rel : rel.split(sep).join("/");
}

function isGitInternalPath(relPosix: string): boolean {
  if (!relPosix) return false;
  return relPosix.split("/").some((seg) => seg.toLowerCase() === ".git");
}

function hasBinaryNullByte(buf: Uint8Array): boolean {
  const probeLen = Math.min(buf.length, 8192);
  for (let i = 0; i < probeLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

async function resolveWorkspaceRoot(cwd: string): Promise<string> {
  if (typeof cwd !== "string" || !cwd.trim() || cwd.includes("\0")) {
    throw new Error("Invalid workspace directory");
  }
  const abs = resolve(cwd);
  const st = await stat(abs);
  if (!st.isDirectory()) {
    throw new Error("Workspace cwd is not a directory");
  }
  return realpath(abs);
}

async function resolveReadPath(
  realRoot: string,
  rawPath: string,
): Promise<{ target: string; realTarget: string; relPath: string }> {
  if (typeof rawPath !== "string" || !rawPath.trim() || rawPath.includes("\0")) {
    throw new Error("Invalid file path");
  }
  const target = resolve(realRoot, rawPath);
  if (!isPathInside(realRoot, target)) {
    throw new Error("Path escapes workspace boundary");
  }
  const realTarget = await realpath(target);
  if (!isPathInside(realRoot, realTarget)) {
    throw new Error("Symlink escapes workspace boundary");
  }
  return { target, realTarget, relPath: toPosixRel(realRoot, target) };
}

async function nearestExistingAncestor(dirPath: string): Promise<string> {
  let current = dirPath;
  while (true) {
    try {
      await lstat(current);
      return current;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw err;
      const parent = dirname(current);
      if (parent === current) {
        throw new Error("No existing ancestor directory found");
      }
      current = parent;
    }
  }
}

async function readBoundedStream(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  onLimit?: () => void,
): Promise<{ text: string; truncated: boolean }> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (total + value.byteLength > maxBytes) {
        const remaining = maxBytes - total;
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining));
          total += remaining;
        }
        truncated = true;
        onLimit?.();
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } catch {
    // Stream aborted when process terminates
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { text: new TextDecoder("utf-8", { fatal: false }).decode(merged), truncated };
}

async function runGitDiff(
  realRoot: string,
  args: string[],
  signal: AbortSignal,
): Promise<ToolExecutionResult> {
  if (signal.aborted) {
    return { output: "git diff aborted", isError: true };
  }
  const proc = Bun.spawn(["git", "-c", "core.quotepath=false", ...args], {
    cwd: realRoot,
    stdout: "pipe",
    stderr: "pipe",
  });
  let timedOut = false;
  let aborted = false;
  let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
  const killTree = (force: boolean) => {
    try {
      if (!terminateProcessTree(proc.pid, force)) proc.kill(force ? "SIGKILL" : "SIGTERM");
    } catch {
      // Process may have already exited
    }
  };
  const onAbort = () => {
    aborted = true;
    killTree(false);
    forceKillTimer = setTimeout(() => killTree(true), 200);
  };
  signal.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    killTree(false);
    forceKillTimer = setTimeout(() => killTree(true), 200);
  }, GIT_TIMEOUT_MS);

  try {
    const [stdoutRes, stderrRes, exitCode] = await Promise.all([
      readBoundedStream(proc.stdout, MAX_DIFF_CHARS, () => killTree(true)),
      readBoundedStream(proc.stderr, 32_768),
      proc.exited,
    ]);
    if (aborted) return { output: "git diff aborted", isError: true };
    if (timedOut) return { output: `git diff timed out after ${GIT_TIMEOUT_MS}ms`, isError: true };
    if (!stdoutRes.truncated && exitCode !== 0) {
      return { output: stderrRes.text.trim() || `git diff failed (exit ${exitCode})`, isError: true };
    }
    const text = stdoutRes.text;
    if (!text.trim()) {
      return { output: "(no diff)", isError: false };
    }
    const output = stdoutRes.truncated || text.length > MAX_DIFF_CHARS
      ? text.slice(0, MAX_DIFF_CHARS) + "\n...[truncated]"
      : text;
    return { output, isError: false };
  } finally {
    clearTimeout(timer);
    if (forceKillTimer) clearTimeout(forceKillTimer);
    signal.removeEventListener("abort", onAbort);
  }
}

const workspaceToolsPlugin: VidecyPlugin = {
  name: "workspace-tools",
  description: "Provides workspace-bounded file listing, reading, text search, git diff, and optional controlled file writing tools.",
  setup(ctx) {
    const hashEnabled=()=>ctx.getService<RuntimeService>("runtime")?.settings?.getTools().hashlineEdit;
    const cfg = ctx.getConfig<WorkspaceToolsConfig>();
    const allowWrite = cfg.allowWrite === true;
    const maxReadBytesCfg = clampInt(cfg.maxReadBytes, 65_536, 1024, 524_288);
    const maxWriteBytesCfg = clampInt(cfg.maxWriteBytes, 262_144, 1024, 1_048_576);
    const maxSearchResultsCfg = clampInt(cfg.maxSearchResults, 50, 1, 200);

    ctx.registerTool({
      name: "workspace_list_files",
      description: "List files and directories inside the current workspace (read-only, ignores .git/node_modules/dist).",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Optional subdirectory relative to workspace root." },
          maxDepth: { type: "integer", description: "Maximum directory depth (1-8, default 3)." },
          maxEntries: { type: "integer", description: "Maximum entries to return (1-500, default 200)." },
        },
      },
      async execute(args, execCtx: ToolExecutionContext): Promise<ToolExecutionResult> {
        const realRoot = await resolveWorkspaceRoot(execCtx.cwd);
        const rawPath = typeof args.path === "string" && args.path.trim() ? args.path.trim() : ".";
        const { realTarget, relPath } = await resolveReadPath(realRoot, rawPath);
        if (isGitInternalPath(relPath) || isGitInternalPath(toPosixRel(realRoot, realTarget))) {
          return { output: "Access to .git directory is forbidden", isError: true };
        }
        const startStat = await stat(realTarget);
        if (!startStat.isDirectory()) {
          return { output: `Path is not a directory: ${rawPath}`, isError: true };
        }

        const maxDepth = clampInt(args.maxDepth, 3, 1, 8);
        const maxEntries = clampInt(args.maxEntries, 200, 1, 500);
        const lines: string[] = [];
        let truncated = false;
        const visited = new Set<string>([realTarget]);
        const queue: Array<{ dirAbs: string; depth: number }> = [{ dirAbs: realTarget, depth: 1 }];

        while (queue.length > 0 && !truncated) {
          if (execCtx.signal.aborted) {
            return { output: "workspace_list_files aborted", isError: true };
          }
          const { dirAbs, depth } = queue.shift()!;
          let dirents;
          try {
            dirents = await readdir(dirAbs, { withFileTypes: true });
          } catch (err) {
            const code = (err as NodeJS.ErrnoException | undefined)?.code;
            if (dirAbs !== realTarget && (code === "EACCES" || code === "EPERM" || code === "ENOENT" || code === "ELOOP")) {
              continue;
            }
            throw err;
          }

          const items: Array<{ rel: string; real: string; isDir: boolean }> = [];
          for (const dirent of dirents) {
            if (IGNORED_DIRS.has(dirent.name)) continue;
            const entryAbs = join(dirAbs, dirent.name);
            try {
              const realEntry = await realpath(entryAbs);
              if (!isPathInside(realRoot, realEntry)) continue;
              if (isGitInternalPath(toPosixRel(realRoot, realEntry))) continue;
              const st = await stat(realEntry);
              if (st.isDirectory()) {
                items.push({ rel: toPosixRel(realRoot, entryAbs) + "/", real: realEntry, isDir: true });
              } else if (st.isFile()) {
                items.push({ rel: toPosixRel(realRoot, entryAbs), real: realEntry, isDir: false });
              }
            } catch (err) {
              const code = (err as NodeJS.ErrnoException | undefined)?.code;
              if (code === "ENOENT" || code === "ELOOP" || code === "EACCES" || code === "EPERM") continue;
              throw err;
            }
          }

          items.sort((a, b) => {
            if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
            return a.rel.localeCompare(b.rel);
          });

          for (const item of items) {
            if (lines.length >= maxEntries) {
              truncated = true;
              break;
            }
            lines.push(item.rel);
            if (item.isDir && depth < maxDepth && !visited.has(item.real)) {
              visited.add(item.real);
              queue.push({ dirAbs: item.real, depth: depth + 1 });
            }
          }
        }

        if (lines.length === 0) {
          return { output: "(empty directory)", isError: false };
        }
        if (truncated) {
          lines.push(`...[truncated at ${maxEntries} entries]`);
        }
        return { output: lines.join("\n"), isError: false };
      },
    });

    ctx.registerTool({
      name: "workspace_read_file",
      description: "Read a UTF-8 text file inside the current workspace, with optional 1-based line range and byte limit.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "File path relative to workspace root." },
          startLine: { type: "integer", description: "Optional 1-based inclusive start line." },
          endLine: { type: "integer", description: "Optional 1-based inclusive end line." },
          maxBytes: { type: "integer", description: "Optional maximum bytes to read." },
        },
        required: ["path"],
      },
      async execute(args, execCtx: ToolExecutionContext): Promise<ToolExecutionResult> {
        const realRoot = await resolveWorkspaceRoot(execCtx.cwd);
        const rawPath = args.path;
        if (typeof rawPath !== "string" || !rawPath.trim()) {
          return { output: "Parameter `path` must be a non-empty string", isError: true };
        }
        const { realTarget, relPath } = await resolveReadPath(realRoot, rawPath);
        const st = await stat(realTarget);
        if (!st.isFile()) {
          return { output: `Requested path is not a regular file: ${relPath}`, isError: true };
        }

        const maxBytes = clampInt(args.maxBytes, maxReadBytesCfg, 1024, maxReadBytesCfg);
        const buf = new Uint8Array(await Bun.file(realTarget).slice(0, maxBytes).arrayBuffer());
        if (hasBinaryNullByte(buf)) {
          return { output: `Cannot read binary file: ${relPath}`, isError: true };
        }

        let content = new TextDecoder("utf-8", { fatal: false }).decode(buf);
        if(hashEnabled())content=content.split(/\r?\n/).map((s,i)=>anchor(s,i)+"|"+s).join("\n");
        const hasLineRange = args.startLine !== undefined || args.endLine !== undefined;
        if (hasLineRange) {
          const allLines = content.split(/\r?\n/);
          const start =
            typeof args.startLine === "number" && Number.isFinite(args.startLine)
              ? Math.max(1, Math.floor(args.startLine))
              : 1;
          if (start > allLines.length) {
            return {
              output: `startLine (${start}) exceeds available line count (${allLines.length})`,
              isError: true,
            };
          }
          const end = clampInt(args.endLine, allLines.length, start, Math.max(start, allLines.length));
          content = allLines.slice(start - 1, end).join("\n");
        }

        if (st.size > maxBytes) {
          content += `\n...[truncated: read ${maxBytes} of ${st.size} bytes]`;
        }
        return { output: content, isError: false };
      },
    });

    ctx.registerTool({
      name: "workspace_search_text",
      description: "Search for a literal text query across workspace text files (read-only, skips binaries and large files).",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Non-empty text string to search for." },
          path: { type: "string", description: "Optional subdirectory or file relative to workspace root." },
          maxResults: { type: "integer", description: "Maximum number of matching lines to return." },
          caseSensitive: { type: "boolean", description: "Whether search is case-sensitive (default false)." },
        },
        required: ["query"],
      },
      async execute(args, execCtx: ToolExecutionContext): Promise<ToolExecutionResult> {
        const query = args.query;
        if (typeof query !== "string" || !query.length) {
          return { output: "Parameter `query` must be a non-empty string", isError: true };
        }
        const realRoot = await resolveWorkspaceRoot(execCtx.cwd);
        const rawPath = typeof args.path === "string" && args.path.trim() ? args.path.trim() : ".";
        const { realTarget, target, relPath } = await resolveReadPath(realRoot, rawPath);
        if (isGitInternalPath(relPath) || isGitInternalPath(toPosixRel(realRoot, realTarget))) {
          return { output: "Access to .git directory is forbidden", isError: true };
        }
        const maxResults = clampInt(args.maxResults, maxSearchResultsCfg, 1, maxSearchResultsCfg);
        const caseSensitive = args.caseSensitive === true;
        const needle = caseSensitive ? query : query.toLowerCase();

        const matches: string[] = [];
        let truncated = false;

        async function searchFile(absPath: string, realFilePath: string) {
          if (truncated || execCtx.signal.aborted) return;
          let st;
          try {
            st = await stat(realFilePath);
          } catch {
            return;
          }
          if (!st.isFile() || st.size === 0 || st.size > MAX_SEARCH_FILE_BYTES) return;
          const buf = new Uint8Array(await Bun.file(realFilePath).arrayBuffer());
          if (hasBinaryNullByte(buf)) return;
          const text = new TextDecoder("utf-8", { fatal: false }).decode(buf);
          const lines = text.split(/\r?\n/);
          const rel = toPosixRel(realRoot, absPath);
          for (let i = 0; i < lines.length; i++) {
            const line = lines[i]!;
            const hay = caseSensitive ? line : line.toLowerCase();
            if (hay.includes(needle)) {
              const snippet = line.length > 400 ? line.slice(0, 400) + "..." : line;
              matches.push(`${rel}:${i + 1}:${snippet}`);
              if (matches.length >= maxResults) {
                truncated = true;
                return;
              }
            }
          }
        }

        const startStat = await stat(realTarget);
        if (startStat.isFile()) {
          await searchFile(target, realTarget);
        } else if (startStat.isDirectory()) {
          const visited = new Set<string>([realTarget]);
          const stack: string[] = [realTarget];
          while (stack.length > 0 && !truncated) {
            if (execCtx.signal.aborted) {
              return { output: "workspace_search_text aborted", isError: true };
            }
            const dirAbs = stack.pop()!;
            let dirents;
            try {
              dirents = await readdir(dirAbs, { withFileTypes: true });
            } catch {
              continue;
            }
            dirents.sort((a, b) => a.name.localeCompare(b.name));
            for (const dirent of dirents) {
              if (truncated || execCtx.signal.aborted) break;
              if (IGNORED_DIRS.has(dirent.name)) continue;
              const entryAbs = join(dirAbs, dirent.name);
              try {
                const realEntry = await realpath(entryAbs);
                if (!isPathInside(realRoot, realEntry)) continue;
                if (isGitInternalPath(toPosixRel(realRoot, realEntry))) continue;
                const st = await stat(realEntry);
                if (st.isDirectory()) {
                  if (!visited.has(realEntry)) {
                    visited.add(realEntry);
                    stack.push(realEntry);
                  }
                } else if (st.isFile()) {
                  await searchFile(entryAbs, realEntry);
                }
              } catch {
                continue;
              }
            }
          }
        } else {
          return { output: `Unsupported path type: ${rawPath}`, isError: true };
        }

        if (execCtx.signal.aborted) {
          return { output: "workspace_search_text aborted", isError: true };
        }
        if (matches.length === 0) {
          return { output: "(no matches)", isError: false };
        }
        if (truncated) {
          matches.push(`...[truncated at ${maxResults} matches]`);
        }
        return { output: matches.join("\n"), isError: false };
      },
    });

    ctx.registerTool({
      name: "workspace_git_diff",
      description: "Show git diff for the current workspace (optionally staged or filtered to a single path).",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Optional file or directory path relative to workspace root." },
          staged: { type: "boolean", description: "If true, show staged (--cached) diff." },
        },
      },
      async execute(args, execCtx: ToolExecutionContext): Promise<ToolExecutionResult> {
        const realRoot = await resolveWorkspaceRoot(execCtx.cwd);
        const gitArgs = ["diff"];
        if (args.staged === true) {
          gitArgs.push("--cached");
        }
        if (args.path !== undefined) {
          if (typeof args.path !== "string" || !args.path.trim() || args.path.includes("\0")) {
            return { output: "Invalid file path", isError: true };
          }
          const target = resolve(realRoot, args.path.trim());
          if (!isPathInside(realRoot, target)) {
            return { output: "Path escapes workspace boundary", isError: true };
          }
          try {
            await lstat(target);
            const realTarget = await realpath(target);
            if (!isPathInside(realRoot, realTarget)) {
              return { output: "Symlink escapes workspace boundary", isError: true };
            }
          } catch (err) {
            const code = (err as NodeJS.ErrnoException | undefined)?.code;
            if (code !== "ENOENT") {
              return { output: `Invalid diff path: ${String(args.path)}`, isError: true };
            }
          }
          const rel = toPosixRel(realRoot, target);
          if (rel) {
            gitArgs.push("--", rel);
          }
        }
        return runGitDiff(realRoot, gitArgs, execCtx.signal);
      },
    });

    if (allowWrite) {
      ctx.registerTool({
        name: "workspace_hashline_edit",
        description: "Replace lines by exact line:hash anchors from workspace_read_file. All edits must match.",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string" },
            edits: {
              type: "array",
              items: {
                type: "object",
                properties: { anchor: { type: "string" }, content: { type: "string" } },
                required: ["anchor", "content"],
              },
            },
          },
          required: ["path", "edits"],
        },
        async execute(args, execCtx) {
          if (!hashEnabled()) return { isError: true, output: "Hashline editing disabled" };
          if (typeof args.path !== "string" || !args.path || !Array.isArray(args.edits) || !args.edits.length)
            throw Error("Invalid edits");
          const root = await resolveWorkspaceRoot(execCtx.cwd);
          const { realTarget, target, relPath } = await resolveReadPath(root, args.path);
          const st = lstatSync(realTarget);
          if (
            !st.isFile() ||
            lstatSync(target).isSymbolicLink() ||
            isGitInternalPath(relPath) ||
            isGitInternalPath(toPosixRel(root, realTarget)) ||
            st.size > maxWriteBytesCfg
          )
            throw Error("Unsafe file or maxWriteBytes exceeded");
          const before = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(realTarget));
          if (before.includes("\0")) throw Error("Binary file");
          const lines = before.split("\n"),
            seen = new Set<number>();
          for (const edit of args.edits) {
            const i = Number(edit?.anchor?.split(":")[0]) - 1;
            if (
              typeof edit?.content !== "string" ||
              seen.has(i) ||
              lines[i] === undefined ||
              anchor(lines[i].replace(/\r$/, ""), i) !== edit.anchor
            )
              return { isError: true, output: "Stale or invalid hashline anchor" };
            seen.add(i);
            lines[i] = edit.content + (lines[i].endsWith("\r") ? "\r" : "");
          }
          const after = lines.join("\n");
          if (Buffer.byteLength(after) > maxWriteBytesCfg) throw Error("maxWriteBytes exceeded");
          execCtx.signal.throwIfAborted();
          const temp = realTarget + "." + crypto.randomUUID();
          writeFileSync(temp, after, { flag: "wx", mode: st.mode });
          try {
            if (readFileSync(realTarget, "utf8") !== before) throw Error("File changed during edit");
            renameSync(temp, realTarget);
          } catch (error) {
            unlinkSync(temp);
            throw error;
          }
          return { output: "Edited " + relPath + diff(before, after), isError: false };
        },
      });
      ctx.registerTool({
        name: "workspace_write_file",
        description: "Write UTF-8 text content to a file inside the current workspace (enabled only when allowWrite=true).",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: "Target file path relative to workspace root." },
            content: { type: "string", description: "UTF-8 file content to write." },
            createDirs: { type: "boolean", description: "Create missing parent directories if true." },
          },
          required: ["path", "content"],
        },
        async execute(args, execCtx: ToolExecutionContext): Promise<ToolExecutionResult> {
          const rawPath = args.path;
          const content = args.content;
          if (typeof rawPath !== "string" || !rawPath.trim() || rawPath.includes("\0")) {
            return { output: "Invalid file path", isError: true };
          }
          if (typeof content !== "string") {
            return { output: "Parameter `content` must be a string", isError: true };
          }

          const byteLength = Buffer.byteLength(content, "utf8");
          if (byteLength > maxWriteBytesCfg) {
            return {
              output: `Content exceeds maxWriteBytes (${byteLength} > ${maxWriteBytesCfg})`,
              isError: true,
            };
          }

          const realRoot = await resolveWorkspaceRoot(execCtx.cwd);
          const target = resolve(realRoot, rawPath);
          if (!isPathInside(realRoot, target)) {
            return { output: "Path escapes workspace boundary", isError: true };
          }
          if (target === realRoot) {
            return { output: "Cannot write to workspace root directory", isError: true };
          }

          const relPath = toPosixRel(realRoot, target);
          if (isGitInternalPath(relPath)) {
            return { output: "Writing inside .git directory is forbidden", isError: true };
          }

          const parentDir = dirname(target);
          const existingAncestor = await nearestExistingAncestor(parentDir);
          const realAncestor = await realpath(existingAncestor);
          if (!isPathInside(realRoot, realAncestor)) {
            return { output: "Ancestor symlink escapes workspace boundary", isError: true };
          }
          if (isGitInternalPath(toPosixRel(realRoot, realAncestor))) {
            return { output: "Writing inside .git directory is forbidden", isError: true };
          }

          try {
            const existingStat = await lstat(target);
            if (existingStat.isSymbolicLink()) {
              return { output: "Refusing to overwrite symbolic link", isError: true };
            }
            if (existingStat.isDirectory()) {
              return { output: "Refusing to overwrite directory", isError: true };
            }
          } catch (err) {
            const code = (err as NodeJS.ErrnoException | undefined)?.code;
            if (code !== "ENOENT") throw err;
          }

          if (args.createDirs === true) {
            await mkdir(parentDir, { recursive: true });
          } else {
            let parentStat;
            try {
              parentStat = await stat(parentDir);
            } catch {
              return { output: "Parent directory does not exist (set createDirs: true to create)", isError: true };
            }
            if (!parentStat.isDirectory()) {
              return { output: "Parent path is not a directory", isError: true };
            }
          }

          const realParent = await realpath(parentDir);
          if (!isPathInside(realRoot, realParent)) {
            return { output: "Parent directory escapes workspace boundary", isError: true };
          }
          if (isGitInternalPath(toPosixRel(realRoot, realParent))) {
            return { output: "Writing inside .git directory is forbidden", isError: true };
          }

          let preview="";
          // Re-check target is not a symlink right before writing
          try {
            const finalStat = await lstat(target);
            if(finalStat.isFile()&&finalStat.size<=maxWriteBytesCfg)preview=diff(readFileSync(target,"utf8"),content);
            if (finalStat.isSymbolicLink() || finalStat.isDirectory()) {
              return { output: "Refusing to overwrite symbolic link or directory", isError: true };
            }
          } catch (err) {
            const code = (err as NodeJS.ErrnoException | undefined)?.code;
            if (code !== "ENOENT") throw err;
          }

          await writeFile(target, content, "utf8");
          return { output: `Wrote ${relPath} (${byteLength} bytes)`+preview, isError: false };
        },
      });
    }
  },
};

export default workspaceToolsPlugin;
