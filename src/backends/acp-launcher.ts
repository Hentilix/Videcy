import { mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { extname, isAbsolute, join, resolve, win32 } from "node:path";
import { resolveExecutable, type ResolveExecutableOptions } from "../core/process";
import type { AcpBinaryDistribution, AcpLaunchMode } from "../core/types";
import { getAcpBinBaseDir, resolveInstalledManagedBinary } from "./acp-binary-manager";
import { detectDeprecatedPackage } from "./acp-quirks";

export interface AcpLaunchSpec {
  id: string;
  command: string;
  args?: string[];
  defaultCommand?: string;
  npxPackage?: string;
  npxArgs?: string[];
  binaryDistribution?: AcpBinaryDistribution;
  deprecatedPackages?: string[];
  registryId?: string;
  registryVersion?: string;
}

export interface AcpLaunchResolution {
  command: string;
  args: string[];
  env: Record<string, string>;
  launcher: AcpLaunchMode;
  source: string;
  isColdFallback: boolean;
  diagnostics: string[];
}

export interface ResolveAcpLaunchOptions extends ResolveExecutableOptions {
  dataDir?: string;
  binBaseDir?: string;
  readFile?: (path: string) => string;
  realpath?: (path: string) => string;
}

export function getAcpCacheDir(dataDir?: string): string {
  return dataDir ? join(resolve(dataDir), "acp-cache") : join(homedir(), ".videcy", "acp-cache");
}

export function clearAcpCache(dataDir?: string): { cleared: boolean; path: string } {
  const cacheDir = getAcpCacheDir(dataDir);
  rmSync(cacheDir, { recursive: true, force: true });
  mkdirSync(cacheDir, { recursive: true });
  return { cleared: true, path: cacheDir };
}

function defaultIsFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * On Windows, if a .cmd/.bat shim directly invokes a native .exe (e.g. inside %dp0% or node_modules),
 * return that .exe path so we bypass cmd.exe completely.
 */
export function unwrapWindowsExeShim(
  resolvedPath: string,
  opts: {
    platform?: NodeJS.Platform;
    readFile?: (path: string) => string;
    isFile?: (path: string) => boolean;
  } = {},
): string {
  const platform = opts.platform ?? process.platform;
  if (platform !== "win32") return resolvedPath;
  const ext = extname(resolvedPath).toLowerCase();
  if (ext !== ".cmd" && ext !== ".bat") return resolvedPath;

  const read = opts.readFile ?? ((p: string) => readFileSync(p, "utf8"));
  const fileExists = opts.isFile ?? defaultIsFile;
  try {
    const content = read(resolvedPath);
    const match = content.match(/(?:"|')?%(?:~?dp0|basedir)%[\\/]([^"'\r\n]+\.exe)(?:"|')?/i);
    if (match) {
      const target = win32.resolve(win32.dirname(resolvedPath), match[1]!.trim().replace(/\//g, "\\"));
      if (fileExists(target)) return target;
    }
  } catch {
    // Keep original shim path on read errors.
  }
  return resolvedPath;
}

export function resolveAcpLaunch(
  spec: AcpLaunchSpec,
  opts: ResolveAcpLaunchOptions = {},
): AcpLaunchResolution | null {
  const diagnostics: string[] = [];
  const trimmedCmd = spec.command.trim();
  const baseArgs = [...(spec.args ?? [])];
  const platform = opts.platform ?? process.platform;
  const isExplicitPath =
    Boolean(trimmedCmd) &&
    (trimmedCmd.includes("/") || trimmedCmd.includes("\\") || isAbsolute(trimmedCmd) || (platform === "win32" && win32.isAbsolute(trimmedCmd)));
  const isCustomOverride =
    isExplicitPath ||
    (Boolean(trimmedCmd) && Boolean(spec.defaultCommand) && trimmedCmd !== spec.defaultCommand);

  // Tier 1: Explicit path or user-overridden command resolves locally without silent fallback.
  if (isCustomOverride) {
    const resolved = resolveExecutable(trimmedCmd, opts);
    if (!resolved) return null;
    const unwrapped = unwrapWindowsExeShim(resolved, opts);
    return {
      command: unwrapped,
      args: baseArgs,
      env: {},
      launcher: "local",
      source: unwrapped,
      isColdFallback: false,
      diagnostics,
    };
  }

  // Tier 2a: Managed binary installed in ~/.videcy/acp-bin (from Registry or binaryDistribution).
  if (spec.binaryDistribution) {
    const managed = resolveInstalledManagedBinary({
      agentId: spec.registryId ?? spec.id,
      version: spec.registryVersion,
      binaryDistribution: spec.binaryDistribution,
      baseDir: opts.binBaseDir ?? (opts.dataDir ? getAcpBinBaseDir(opts.dataDir) : undefined),
    });
    if (managed) {
      return {
        command: managed.binaryPath,
        args: baseArgs.length ? baseArgs : managed.args,
        env: managed.env,
        launcher: "managed-binary",
        source: managed.binaryPath,
        isColdFallback: false,
        diagnostics,
      };
    }
  }

  // Tier 2b: Local PATH / common install directories first, skipping deprecated packages.
  if (trimmedCmd) {
    const resolved = resolveExecutable(trimmedCmd, opts);
    if (resolved) {
      const deprecated = detectDeprecatedPackage(resolved, spec.deprecatedPackages, {
        readFile: opts.readFile,
        realpath: opts.realpath,
        exists: opts.isFile,
      });
      if (deprecated) {
        diagnostics.push(deprecated.reason);
      } else {
        const unwrapped = unwrapWindowsExeShim(resolved, opts);
        return {
          command: unwrapped,
          args: baseArgs,
          env: {},
          launcher: "local",
          source: unwrapped,
          isColdFallback: false,
          diagnostics,
        };
      }
    }
  }

  // Tier 3: Zero-preinstall fallback via npx (preferred) or bunx with isolated cache dir.
  if (spec.npxPackage) {
    const cacheDir = getAcpCacheDir(opts.dataDir);
    const cacheEnv = {
      npm_config_cache: cacheDir,
      NPM_CONFIG_CACHE: cacheDir,
      BUN_INSTALL_CACHE_DIR: cacheDir,
    };
    const pkgArgs = spec.npxArgs ?? baseArgs;

    const npxPath = resolveExecutable("npx", opts);
    if (npxPath) {
      return {
        command: npxPath,
        args: ["-y", spec.npxPackage, ...pkgArgs],
        env: cacheEnv,
        launcher: "npx",
        source: spec.npxPackage,
        isColdFallback: true,
        diagnostics,
      };
    }

    const bunxPath = resolveExecutable("bunx", opts);
    if (bunxPath) {
      return {
        command: bunxPath,
        args: [spec.npxPackage, ...pkgArgs],
        env: cacheEnv,
        launcher: "bunx",
        source: spec.npxPackage,
        isColdFallback: true,
        diagnostics,
      };
    }
  }

  return null;
}

export function resolveHandshakeTimeoutMs(launch: AcpLaunchResolution | null, configuredMs?: number): number {
  if (configuredMs !== undefined) return configuredMs;
  return launch?.isColdFallback ? 90_000 : 25_000;
}
