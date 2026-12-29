import { lstat, readdir, realpath, stat } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { isPathInside, terminateProcessTree } from "../src/core/process";
import type { PluginRouteContext, VidecyPlugin } from "../src/core/types";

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

const MAX_DIFF_CHARS = 200_000;
const GIT_TIMEOUT_MS = 5_000;

interface TreeEntry {
  name: string;
  path: string;
  kind: "file" | "dir";
  size?: number;
  children?: TreeEntry[];
}

interface GitFileChange {
  path: string;
  status: string;
  staged: boolean;
  unstaged: boolean;
  untracked: boolean;
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function clampInt(raw: string | null, fallback: number, min: number, max: number): number {
  if (raw === null || !raw.trim()) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

function toPosixRel(root: string, target: string): string {
  const rel = relative(root, target);
  return sep === "/" ? rel : rel.split(sep).join("/");
}

async function resolveWorkspaceRoot(
  ctx: PluginRouteContext,
): Promise<{ ok: true; realRoot: string } | { ok: false; response: Response }> {
  const sessionId = ctx.url.searchParams.get("sessionId")?.trim() || undefined;
  const requestedCwd = ctx.url.searchParams.get("cwd")?.trim() || undefined;

  let candidate: string;
  if (sessionId) {
    const sessionCwd = ctx.resolveSessionCwd(sessionId);
    if (!sessionCwd) {
      return { ok: false, response: json({ error: "Session not found" }, 404) };
    }
    if (requestedCwd && resolve(requestedCwd) !== resolve(sessionCwd)) {
      return {
        ok: false,
        response: json({ error: "Requested cwd does not match session workspace" }, 403),
      };
    }
    candidate = sessionCwd;
  } else {
    candidate = requestedCwd || ctx.cwd;
  }

  try {
    const abs = resolve(candidate);
    const st = await stat(abs);
    if (!st.isDirectory()) {
      return { ok: false, response: json({ error: "Invalid workspace directory" }, 400) };
    }
    const realRoot = await realpath(abs);
    return { ok: true, realRoot };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "EACCES" || code === "EPERM") {
      return { ok: false, response: json({ error: "Invalid workspace directory" }, 400) };
    }
    throw err;
  }
}

async function buildTree(
  realRoot: string,
  maxDepth: number,
  maxEntries: number,
): Promise<{ entries: TreeEntry[]; totalFiles: number; truncated: boolean }> {
  let seenEntries = 0;
  let totalFiles = 0;
  let truncated = false;
  const visitedDirs = new Set<string>([realRoot]);

  const rootEntries: TreeEntry[] = [];
  const queue: Array<{ dirAbs: string; depth: number; target: TreeEntry[] }> = [
    { dirAbs: realRoot, depth: 1, target: rootEntries },
  ];

  while (queue.length > 0 && !truncated) {
    const { dirAbs, depth, target } = queue.shift()!;
    let dirents;
    try {
      dirents = await readdir(dirAbs, { withFileTypes: true });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (dirAbs !== realRoot && (code === "EACCES" || code === "EPERM" || code === "ENOENT" || code === "ELOOP")) {
        continue;
      }
      throw err;
    }
    const resolved: Array<{
      name: string;
      relPath: string;
      realPath: string;
      kind: "file" | "dir";
      size?: number;
    }> = [];

    for (const dirent of dirents) {
      const name = dirent.name;
      const entryAbs = join(dirAbs, name);
      if (dirent.isDirectory() && IGNORED_DIRS.has(name)) continue;

      let realEntry: string;
      let st;
      try {
        realEntry = await realpath(entryAbs);
        if (!isPathInside(realRoot, realEntry)) continue;
        st = await stat(realEntry);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (code === "ENOENT" || code === "ELOOP" || code === "EACCES" || code === "EPERM") continue;
        throw err;
      }

      if (st.isDirectory()) {
        if (IGNORED_DIRS.has(name)) continue;
        resolved.push({
          name,
          relPath: toPosixRel(realRoot, entryAbs),
          realPath: realEntry,
          kind: "dir",
        });
      } else if (st.isFile()) {
        resolved.push({
          name,
          relPath: toPosixRel(realRoot, entryAbs),
          realPath: realEntry,
          kind: "file",
          size: st.size,
        });
      }
    }

    resolved.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

    for (const item of resolved) {
      if (seenEntries >= maxEntries) {
        truncated = true;
        break;
      }
      seenEntries++;
      if (item.kind === "file") {
        totalFiles++;
        target.push({
          name: item.name,
          path: item.relPath,
          kind: "file",
          size: item.size,
        });
      } else {
        const children: TreeEntry[] = [];
        const node: TreeEntry = {
          name: item.name,
          path: item.relPath,
          kind: "dir",
          children,
        };
        target.push(node);
        if (depth < maxDepth && !visitedDirs.has(item.realPath)) {
          visitedDirs.add(item.realPath);
          queue.push({ dirAbs: item.realPath, depth: depth + 1, target: children });
        }
      }
    }
  }

  return { entries: rootEntries, totalFiles, truncated };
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
    // Stream aborted when process is terminated on limit or timeout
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

async function runGit(
  args: string[],
  cwd: string,
  options: { timeoutMs?: number; maxStdoutBytes?: number; maxStderrBytes?: number } = {},
): Promise<{ exitCode: number; stdout: string; stderr: string; stdoutTruncated: boolean }> {
  const timeoutMs = options.timeoutMs ?? GIT_TIMEOUT_MS;
  const maxStdoutBytes = options.maxStdoutBytes ?? MAX_DIFF_CHARS;
  const maxStderrBytes = options.maxStderrBytes ?? 32_768;

  const proc = Bun.spawn(["git", "-c", "core.quotepath=false", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  let timedOut = false;
  let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
  const killTree = (force: boolean) => {
    try {
      if (!terminateProcessTree(proc.pid, force)) proc.kill(force ? "SIGKILL" : "SIGTERM");
    } catch {
      // Process may have already exited
    }
  };
  const timer = setTimeout(() => {
    timedOut = true;
    killTree(false);
    forceKillTimer = setTimeout(() => killTree(true), 200);
  }, timeoutMs);

  try {
    const [stdoutRes, stderrRes, exitCode] = await Promise.all([
      readBoundedStream(proc.stdout, maxStdoutBytes, () => killTree(true)),
      readBoundedStream(proc.stderr, maxStderrBytes),
      proc.exited,
    ]);
    if (timedOut) {
      throw new Error(`git ${args[0] ?? ""} timed out after ${timeoutMs}ms`);
    }
    return {
      exitCode,
      stdout: stdoutRes.text,
      stderr: stderrRes.text,
      stdoutTruncated: stdoutRes.truncated,
    };
  } finally {
    clearTimeout(timer);
    if (forceKillTimer) clearTimeout(forceKillTimer);
  }
}

function unquoteGitPath(raw: string): string {
  if (raw.startsWith('"') && raw.endsWith('"')) {
    try {
      return JSON.parse(raw) as string;
    } catch {
      return raw.slice(1, -1);
    }
  }
  return raw;
}

function parsePorcelainStatus(stdout: string): GitFileChange[] {
  const files: GitFileChange[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (line.length < 4) continue;
    const x = line[0]!;
    const y = line[1]!;
    const status = `${x}${y}`;
    let filePath = line.slice(3);
    const arrowIdx = filePath.indexOf(" -> ");
    if (arrowIdx >= 0 && (x === "R" || x === "C" || y === "R" || y === "C")) {
      filePath = filePath.slice(arrowIdx + 4);
    }
    const untracked = status === "??";
    files.push({
      path: unquoteGitPath(filePath),
      status,
      staged: !untracked && x !== " ",
      unstaged: !untracked && y !== " ",
      untracked,
    });
  }
  return files;
}

const workspaceArtifactsPlugin: VidecyPlugin = {
  name: "workspace-artifacts",
  description: "Provides read-only workspace file tree, file preview, and Git diff routes for the Artifact sidebar.",
  setup(ctx) {
    ctx.registerRoute({
      method: "GET",
      path: "/tree",
      async handler(routeCtx) {
        const rootRes = await resolveWorkspaceRoot(routeCtx);
        if (!rootRes.ok) return rootRes.response;

        const maxDepth = clampInt(routeCtx.url.searchParams.get("maxDepth"), 4, 1, 8);
        const maxEntries = clampInt(routeCtx.url.searchParams.get("maxEntries"), 300, 1, 1000);
        const { entries, totalFiles, truncated } = await buildTree(
          rootRes.realRoot,
          maxDepth,
          maxEntries,
        );
        return json({
          cwd: rootRes.realRoot,
          entries,
          totalFiles,
          truncated,
        });
      },
    });

    ctx.registerRoute({
      method: "GET",
      path: "/file",
      async handler(routeCtx) {
        const rootRes = await resolveWorkspaceRoot(routeCtx);
        if (!rootRes.ok) return rootRes.response;

        const rawPath = routeCtx.url.searchParams.get("path");
        if (!rawPath || !rawPath.trim() || rawPath.includes("\0")) {
          return json({ error: "Invalid file path" }, 400);
        }
        const maxBytes = clampInt(routeCtx.url.searchParams.get("maxBytes"), 131_072, 1024, 524_288);

        const target = resolve(rootRes.realRoot, rawPath);
        if (!isPathInside(rootRes.realRoot, target)) {
          return json({ error: "Path escapes workspace boundary" }, 403);
        }

        let realTarget: string;
        try {
          realTarget = await realpath(target);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException | undefined)?.code;
          if (code === "ENOENT" || code === "ENOTDIR") {
            return json({ error: "File not found" }, 404);
          }
          if (code === "ELOOP") {
            return json({ error: "Symbolic link loop detected" }, 400);
          }
          if (code === "EACCES" || code === "EPERM") {
            return json({ error: "Permission denied" }, 403);
          }
          throw err;
        }

        if (!isPathInside(rootRes.realRoot, realTarget)) {
          return json({ error: "Symlink escapes workspace boundary" }, 403);
        }

        const st = await stat(realTarget);
        if (!st.isFile()) {
          return json({ error: "Requested path is not a regular file" }, 400);
        }

        const buf = new Uint8Array(await Bun.file(realTarget).slice(0, maxBytes).arrayBuffer());
        const probeLen = Math.min(buf.length, 8192);
        let isBinary = false;
        for (let i = 0; i < probeLen; i++) {
          if (buf[i] === 0) {
            isBinary = true;
            break;
          }
        }

        const relPath = toPosixRel(rootRes.realRoot, target);
        if (isBinary) {
          return json({
            cwd: rootRes.realRoot,
            path: relPath,
            size: st.size,
            isBinary: true,
            truncated: false,
            content: "",
          });
        }

        const content = new TextDecoder("utf-8", { fatal: false }).decode(buf);
        return json({
          cwd: rootRes.realRoot,
          path: relPath,
          size: st.size,
          isBinary: false,
          truncated: st.size > maxBytes,
          content,
        });
      },
    });

    ctx.registerRoute({
      method: "GET",
      path: "/changes",
      async handler(routeCtx) {
        const rootRes = await resolveWorkspaceRoot(routeCtx);
        if (!rootRes.ok) return rootRes.response;

        const rawPath = routeCtx.url.searchParams.get("path");
        let filterRelPath: string | undefined;
        if (rawPath !== null && rawPath !== "") {
          if (rawPath.includes("\0")) {
            return json({ error: "Invalid file path" }, 400);
          }
          const target = resolve(rootRes.realRoot, rawPath);
          if (!isPathInside(rootRes.realRoot, target)) {
            return json({ error: "Path escapes workspace boundary" }, 403);
          }
          try {
            // Check symlink target when the path still exists on disk.
            await lstat(target);
            const realTarget = await realpath(target);
            if (!isPathInside(rootRes.realRoot, realTarget)) {
              return json({ error: "Symlink escapes workspace boundary" }, 403);
            }
          } catch (err) {
            const code = (err as NodeJS.ErrnoException | undefined)?.code;
            if (code === "ELOOP") {
              return json({ error: "Symbolic link loop detected" }, 400);
            }
            if (code === "EACCES" || code === "EPERM") {
              return json({ error: "Permission denied" }, 403);
            }
            if (code !== "ENOENT") throw err;
          }
          const rel = toPosixRel(rootRes.realRoot, target);
          if (rel) filterRelPath = rel;
        }

        const inside = await runGit(["rev-parse", "--is-inside-work-tree"], rootRes.realRoot);
        if (inside.exitCode !== 0) {
          if (/not a git repository/i.test(inside.stderr)) {
            return json({
              cwd: rootRes.realRoot,
              isGitRepo: false,
              branch: null,
              files: [],
              diff: "",
              truncated: false,
            });
          }
          return json(
            { error: inside.stderr.trim() || "Failed to inspect Git repository" },
            500,
          );
        }

        const headRes = await runGit(["rev-parse", "--abbrev-ref", "HEAD"], rootRes.realRoot);
        let branch: string | null = null;
        let hasHead = false;
        if (headRes.exitCode === 0) {
          branch = headRes.stdout.trim() || null;
          hasHead = true;
        } else if (
          !/ambiguous argument 'HEAD'|unknown revision|needed a single revision/i.test(headRes.stderr)
        ) {
          return json(
            { error: headRes.stderr.trim() || "Failed to read Git HEAD" },
            500,
          );
        }

        const statusRes = await runGit(["status", "--porcelain=v1", "-uall"], rootRes.realRoot);
        if (statusRes.exitCode !== 0) {
          return json(
            { error: statusRes.stderr.trim() || "Failed to read Git status" },
            500,
          );
        }
        const files = parsePorcelainStatus(statusRes.stdout);

        let rawDiff = "";
        let truncated = false;
        const pathArgs = filterRelPath ? ["--", filterRelPath] : [];
        if (hasHead) {
          const diffRes = await runGit(["diff", "HEAD", ...pathArgs], rootRes.realRoot, {
            maxStdoutBytes: MAX_DIFF_CHARS,
          });
          if (!diffRes.stdoutTruncated && diffRes.exitCode !== 0) {
            return json(
              { error: diffRes.stderr.trim() || "Failed to read Git diff" },
              500,
            );
          }
          rawDiff = diffRes.stdout;
          truncated = diffRes.stdoutTruncated || rawDiff.length > MAX_DIFF_CHARS;
        } else {
          const [unstagedDiff, stagedDiff] = await Promise.all([
            runGit(["diff", ...pathArgs], rootRes.realRoot, { maxStdoutBytes: MAX_DIFF_CHARS }),
            runGit(["diff", "--cached", ...pathArgs], rootRes.realRoot, { maxStdoutBytes: MAX_DIFF_CHARS }),
          ]);
          if (
            (!unstagedDiff.stdoutTruncated && unstagedDiff.exitCode !== 0) ||
            (!stagedDiff.stdoutTruncated && stagedDiff.exitCode !== 0)
          ) {
            return json(
              { error: (unstagedDiff.stderr || stagedDiff.stderr).trim() || "Failed to read Git diff" },
              500,
            );
          }
          rawDiff = [stagedDiff.stdout, unstagedDiff.stdout].filter(Boolean).join("\n");
          truncated =
            unstagedDiff.stdoutTruncated ||
            stagedDiff.stdoutTruncated ||
            rawDiff.length > MAX_DIFF_CHARS;
        }

        const diff = rawDiff.length > MAX_DIFF_CHARS ? rawDiff.slice(0, MAX_DIFF_CHARS) : rawDiff;

        return json({
          cwd: rootRes.realRoot,
          isGitRepo: true,
          branch,
          files,
          diff,
          truncated,
        });
      },
    });
  },
};

export default workspaceArtifactsPlugin;
