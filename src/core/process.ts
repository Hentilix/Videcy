import { existsSync, writeSync } from "node:fs";
import { posix, win32 } from "node:path";

export const isWindows = process.platform === "win32";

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
