import { accessSync, constants, existsSync, readFileSync, statSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { extname, isAbsolute, posix, win32 } from "node:path";

export const isWindows = process.platform === "win32";

export interface ResolveExecutableOptions {
  platform?: NodeJS.Platform;
  env?: Record<string, string | undefined>;
  homeDir?: string;
  which?: (name: string) => string | null;
  isFile?: (path: string) => boolean;
  isExecutable?: (path: string) => boolean;
}

const WIN_EXECUTABLE_EXTS = [".exe", ".com", ".cmd", ".bat"] as const;

function defaultIsFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function defaultIsExecutable(path: string, platform: NodeJS.Platform): boolean {
  if (!defaultIsFile(path)) return false;
  if (platform === "win32") return true;
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function windowsPathExts(env: Record<string, string | undefined>): string[] {
  const raw = env.PATHEXT ?? env.Pathext ?? ".EXE;.COM;.CMD;.BAT";
  const parsed = raw
    .split(";")
    .map((ext) => ext.trim().toLowerCase())
    .filter((ext) => ext.startsWith(".") && WIN_EXECUTABLE_EXTS.includes(ext as (typeof WIN_EXECUTABLE_EXTS)[number]));
  return [...new Set([...parsed, ...WIN_EXECUTABLE_EXTS])];
}

function fallbackBinDirs(platform: NodeJS.Platform, env: Record<string, string | undefined>, home: string): string[] {
  if (platform === "win32") {
    const userProfile = env.USERPROFILE || home;
    const appData = env.APPDATA || (userProfile ? win32.join(userProfile, "AppData", "Roaming") : "");
    const localAppData = env.LOCALAPPDATA || (userProfile ? win32.join(userProfile, "AppData", "Local") : "");
    return [
      appData && win32.join(appData, "npm"),
      localAppData && win32.join(localAppData, "npm"),
      userProfile && win32.join(userProfile, ".bun", "bin"),
      userProfile && win32.join(userProfile, ".local", "bin"),
      localAppData && win32.join(localAppData, "Programs", "Antigravity", "bin"),
      localAppData && win32.join(localAppData, "Antigravity", "bin"),
      localAppData && win32.join(localAppData, "Programs", "agy", "bin"),
      localAppData && win32.join(localAppData, "pnpm"),
      userProfile && win32.join(userProfile, ".volta", "bin"),
      userProfile && win32.join(userProfile, "scoop", "shims"),
      localAppData && win32.join(localAppData, "Microsoft", "WinGet", "Links"),
      userProfile && win32.join(userProfile, ".cargo", "bin"),
    ].filter((dir): dir is string => Boolean(dir));
  }
  return [
    home && posix.join(home, ".local", "bin"),
    home && posix.join(home, ".bun", "bin"),
    home && posix.join(home, ".npm-global", "bin"),
    home && posix.join(home, ".volta", "bin"),
    home && posix.join(home, ".cargo", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ].filter((dir): dir is string => Boolean(dir));
}

/**
 * Cross-platform CLI executable resolver.
 * Checks PATH first, then common install directories (Windows npm/bun/Antigravity/WinGet/Scoop,
 * POSIX ~/.local/bin, ~/.bun/bin, /opt/homebrew/bin, /usr/local/bin).
 * On Windows, prioritizes .exe/.com/.cmd/.bat over extensionless POSIX shell shims.
 */
export function resolveExecutable(command: string, opts: ResolveExecutableOptions = {}): string | null {
  const trimmed = command.trim();
  if (!trimmed) return null;
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const home = opts.homeDir ?? (platform === "win32" ? env.USERPROFILE || homedir() : env.HOME || homedir());
  const pathApi = platform === "win32" ? win32 : posix;
  const checkExec = (candidate: string) =>
    opts.isExecutable
      ? opts.isExecutable(candidate)
      : opts.isFile
        ? opts.isFile(candidate)
        : defaultIsExecutable(candidate, platform);

  const probeCandidate = (basePath: string): string | null => {
    if (platform !== "win32") return checkExec(basePath) ? basePath : null;
    const lowerExt = pathApi.extname(basePath).toLowerCase();
    if (WIN_EXECUTABLE_EXTS.includes(lowerExt as (typeof WIN_EXECUTABLE_EXTS)[number])) {
      return checkExec(basePath) ? basePath : null;
    }
    for (const ext of windowsPathExts(env)) {
      const candidate = basePath + ext;
      if (checkExec(candidate)) return candidate;
    }
    return lowerExt && checkExec(basePath) ? basePath : null;
  };

  const hasPathSep = trimmed.includes("/") || trimmed.includes("\\");
  if (hasPathSep || isAbsolute(trimmed) || (platform === "win32" && win32.isAbsolute(trimmed))) {
    return probeCandidate(trimmed);
  }

  // Fast path on host runtime: consult Bun.which first (honors test spies and native PATH lookup),
  // verifying via probeCandidate so Windows still prefers .exe/.cmd over extensionless npm shims.
  if (opts.which || (!opts.platform && !opts.env && !opts.isFile && !opts.isExecutable)) {
    const located = (opts.which ?? Bun.which)(trimmed);
    if (located) {
      const verified = probeCandidate(located);
      if (verified) return verified;
    }
  }

  const rawPath = env.PATH ?? env.Path ?? "";
  const pathSep = platform === "win32" ? ";" : ":";
  const seen = new Set<string>();
  const dirs: string[] = [];
  for (const dir of [...rawPath.split(pathSep), ...fallbackBinDirs(platform, env, home)]) {
    const clean = dir.trim().replace(/^"(.*)"$/, "$1");
    if (!clean) continue;
    const key = platform === "win32" ? clean.toLowerCase() : clean;
    if (seen.has(key)) continue;
    seen.add(key);
    dirs.push(clean);
  }

  for (const dir of dirs) {
    const found = probeCandidate(pathApi.join(dir, trimmed));
    if (found) return found;
  }

  return null;
}

/**
 * Unwrap standard npm/pnpm/yarn Windows .cmd shims to invoke Node directly without cmd.exe.
 * Falls back to `cmd.exe /d /c` for non-Node .cmd/.bat wrappers.
 */
export function buildSpawnCommand(
  resolvedPath: string,
  args: readonly string[],
  opts: {
    platform?: NodeJS.Platform;
    env?: Record<string, string | undefined>;
    readFile?: (path: string) => string;
    isFile?: (path: string) => boolean;
    resolveNode?: () => string | null;
  } = {},
): string[] {
  const platform = opts.platform ?? process.platform;
  if (platform !== "win32") return [resolvedPath, ...args];
  const ext = extname(resolvedPath).toLowerCase();
  if (ext !== ".cmd" && ext !== ".bat") return [resolvedPath, ...args];

  const read = opts.readFile ?? ((p: string) => readFileSync(p, "utf8"));
  const fileExists = opts.isFile ?? defaultIsFile;
  const env = opts.env ?? process.env;
  try {
    const content = read(resolvedPath);
    const match = content.match(/(?:"|')?%(?:~?dp0|basedir)%[\\/]([^"'\r\n]+\.(?:c|m)?js)(?:"|')?/i);
    if (match) {
      const dir = win32.dirname(resolvedPath);
      const script = win32.resolve(dir, match[1]!.trim().replace(/\//g, "\\"));
      if (fileExists(script)) {
        const siblingNode = win32.join(dir, "node.exe");
        const nodeBin =
          (fileExists(siblingNode) ? siblingNode : null) ??
          opts.resolveNode?.() ??
          resolveExecutable("node", { platform, env, isFile: fileExists });
        if (nodeBin) return [nodeBin, script, ...args];
      }
    }
  } catch {
    // Fall through to cmd.exe wrapper if shim cannot be inspected.
  }

  const comspec = env.ComSpec || env.COMSPEC || "cmd.exe";
  return [comspec, "/d", "/c", resolvedPath, ...args];
}

/**
 * Write a complete frame to a child process stdin pipe.
 * On Linux, Bun 1.5 FileSink.flush() uses socket sends that can be blocked in
 * restricted environments, so we write directly to the underlying pipe fd.
 */
export async function writeStdinFrame(
  stdin: Bun.FileSink,
  bytes: Uint8Array,
  shouldStop: () => boolean,
): Promise<void> {
  if (shouldStop()) return;
  if (process.platform === "linux") {
    const fd = (stdin as Bun.FileSink & { _getFd(): number })._getFd();
    for (let offset = 0; offset < bytes.length && !shouldStop();) {
      try {
        offset += writeSync(fd, bytes, offset);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EAGAIN") throw error;
        await Bun.sleep(5);
      }
    }
    return;
  }
  stdin.write(bytes);
  await stdin.flush();
}

/**
 * Terminate a process and its descendants cross-platform.
 * Returns true if the signal/termination command was accepted.
 */
export function terminateProcessTree(pid: number, force = false): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (isWindows) {
    const args = ["taskkill", "/PID", String(pid), "/T"];
    if (force) args.push("/F");
    const result = Bun.spawnSync(args, { stdout: "ignore", stderr: "ignore" });
    return result.exitCode === 0;
  }
  const sig: NodeJS.Signals = force ? "SIGKILL" : "SIGTERM";
  try {
    return process.kill(-pid, sig);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ESRCH" && code !== "EPERM") throw error;
  }
  try {
    return process.kill(pid, sig);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

// Both official CLIs stream stdout and can leave descendants holding either pipe open.
export function spawnCli(args: string[], cwd: string, signal: AbortSignal) {
  const proc = Bun.spawn(args, { cwd, detached: !isWindows, stdout: "pipe", stderr: "pipe" });
  const reader = proc.stdout.getReader();
  const errors = proc.stderr.getReader();
  const stderr = (async () => {
    const decoder = new TextDecoder();
    let text = "";
    while (true) {
      const { done, value } = await errors.read();
      if (done) return text + decoder.decode();
      text += decoder.decode(value, { stream: true });
    }
  })();

  async function stop() {
    terminateProcessTree(proc.pid);
    await Bun.sleep(200);
    // The group may outlive its leader on POSIX.
    if (!isWindows || (proc.exitCode === null && !proc.signalCode)) terminateProcessTree(proc.pid, true);
    await Promise.all([reader.cancel(), errors.cancel(), proc.exited]);
  }
  let stopping: Promise<void> | undefined;
  const onAbort = () => { stopping = stop(); };
  signal.addEventListener("abort", onAbort, { once: true });
  if (signal.aborted) onAbort();
  return {
    reader,
    result: Promise.all([proc.exited, stderr]),
    async dispose() {
      signal.removeEventListener("abort", onAbort);
      await stopping;
    },
  };
}

/**
 * Check whether targetPath is inside (or equal to) parentDir, safely handling
 * sibling-prefix collisions, traversal segments, and Windows drive-letter casing.
 */
export function isPathInside(
  parentDir: string,
  targetPath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform === "win32") {
    const parent = win32.resolve(parentDir);
    const target = win32.resolve(targetPath);
    const rel = win32.relative(parent.toLowerCase(), target.toLowerCase());
    return rel === "" || (rel !== ".." && !rel.startsWith("..\\") && !win32.isAbsolute(rel));
  }
  const parent = posix.resolve(parentDir);
  const target = posix.resolve(targetPath);
  const rel = posix.relative(parent, target);
  return rel === "" || (rel !== ".." && !rel.startsWith("../") && !posix.isAbsolute(rel));
}

export function resolveShellCommand(
  command: string,
  opts: {
    terminalShell?: string;
    windowsShell?: import("./types").WindowsShellMode;
    platform?: NodeJS.Platform;
    which?: (name: string) => string | null;
    fileExists?: (path: string) => boolean;
  } = {},
): string[] {
  const shell = opts.terminalShell;
  if (shell) {
    if (/(^|[\\/])(powershell|pwsh)(\.exe)?$/i.test(shell))
      return [shell, "-NoProfile", "-NonInteractive", "-Command", command];
    return [shell, /(^|[\\/])cmd(\.exe)?$/i.test(shell) ? "/c" : "-c", command];
  }
  if ((opts.platform ?? process.platform) !== "win32") return ["sh", "-c", command];
  if (opts.windowsShell === "powershell")
    return ["powershell", "-NoProfile", "-NonInteractive", "-Command", command];
  if (opts.windowsShell === "gitbash") {
    const bash =
      ["C:\\Program Files\\Git\\bin\\bash.exe", "C:\\Program Files (x86)\\Git\\bin\\bash.exe"].find(
        opts.fileExists ?? existsSync,
      ) ?? (opts.which ?? Bun.which)("bash.exe");
    if (!bash || /\\System32\\bash\.exe$/i.test(bash)) throw new Error("未找到 Git Bash");
    return [bash, "-lc", command];
  }
  return ["cmd", "/c", command];
}
