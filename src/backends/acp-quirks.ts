import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export type AcpQuirkKind = "antigravity" | "codex" | "claude" | "gemini" | "generic";

export const NESTED_CONFLICT_ENV_KEYS = [
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_SSE_PORT",
] as const;

export function identifyAcpQuirkKind(spec: {
  id: string;
  command?: string;
  npxPackage?: string;
}): AcpQuirkKind {
  const id = spec.id.toLowerCase();
  const cmd = (spec.command ?? "").toLowerCase();
  const pkg = (spec.npxPackage ?? "").toLowerCase();
  if (id === "acp:agy" || /(^|[\\/])agy(\.(exe|cmd|bat))?$/i.test(cmd)) return "antigravity";
  if (id === "acp:codex" || /(^|[\\/])codex-acp(\.(exe|cmd|bat))?$/i.test(cmd) || pkg.includes("codex-acp"))
    return "codex";
  if (
    id === "acp:claude" ||
    /(^|[\\/])claude-code-acp(\.(exe|cmd|bat))?$/i.test(cmd) ||
    pkg.includes("acp-extension-claude") ||
    pkg.includes("claude-code-acp")
  )
    return "claude";
  if (id === "acp:gemini" || /(^|[\\/])gemini(\.(exe|cmd|bat))?$/i.test(cmd) || pkg.includes("gemini-cli"))
    return "gemini";
  return "generic";
}

export function applyQuirkArgs(
  kind: AcpQuirkKind,
  args: readonly string[],
  ctx: { commandPath?: string; ephemeral?: boolean } = {},
): string[] {
  const next = [...args];
  if (kind === "antigravity" && ctx.commandPath && /(^|[\\/])agy(\.(exe|cmd|bat))?$/i.test(ctx.commandPath)) {
    if (!next.includes("--disable-telemetry")) next.push("--disable-telemetry");
  }
  if (kind === "codex" && ctx.ephemeral && !next.includes("--ephemeral")) {
    next.push("--ephemeral");
  }
  return next;
}

export function applyQuirkEnv(
  kind: AcpQuirkKind,
  baseEnv: Record<string, string | undefined>,
  explicitEnv?: Record<string, string>,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value !== undefined) result[key] = value;
  }
  for (const conflictKey of NESTED_CONFLICT_ENV_KEYS) {
    if (!explicitEnv || !Object.hasOwn(explicitEnv, conflictKey)) {
      delete result[conflictKey];
    }
  }
  if (kind === "antigravity" && !Object.hasOwn(result, "AGY_CLI_DISABLE_AUTO_UPDATE")) {
    result.AGY_CLI_DISABLE_AUTO_UPDATE = "true";
  }
  if (explicitEnv) {
    for (const [key, value] of Object.entries(explicitEnv)) {
      result[key] = value;
    }
  }
  return result;
}

export function extractAccountLabel(
  session: Record<string, any> | undefined,
  authAccount?: string,
): string | undefined {
  if (authAccount?.trim()) return authAccount.trim();
  const agyTier =
    typeof session?._meta?.antigravity?.tier?.name === "string"
      ? session._meta.antigravity.tier.name.trim()
      : "";
  if (agyTier) return agyTier;
  return undefined;
}

export function normalizeModelAndEffort(
  requestedModel: string | undefined,
  requestedEffort: string | undefined,
  optionModels: readonly string[],
): { model?: string; effort?: string } {
  let model = requestedModel?.trim() || undefined;
  let effort = requestedEffort?.trim() || undefined;
  if (model && optionModels.length && !optionModels.includes(model)) {
    const bracket = model.match(/^(.+)\[(low|medium|high|xhigh|max)\]$/i);
    if (bracket && optionModels.includes(bracket[1]!)) {
      model = bracket[1]!;
      effort ??= bracket[2]!.toLowerCase();
    }
  }
  return { model, effort };
}

export function isAuthError(error: unknown): boolean {
  const acpCode = (error as { acpCode?: number } | null)?.acpCode;
  if (acpCode === -32000) return true;
  const msg = error instanceof Error ? error.message : String(error ?? "");
  return /auth|login|sign[\s-]?in|unauthenticated|unauthorized|credential|api[\s_-]?key/i.test(msg);
}

export interface DeprecatedPackageMatch {
  deprecated: true;
  packageName: string;
  reason: string;
}

function normalizeSlash(input: string): string {
  return input.replace(/\\/g, "/").toLowerCase();
}

function matchesPackageInText(text: string, packageName: string): boolean {
  const normalized = normalizeSlash(text);
  const pkg = packageName.toLowerCase();
  return normalized.includes(pkg);
}

export function detectDeprecatedPackage(
  resolvedPath: string,
  deprecatedPackages?: readonly string[],
  opts: {
    realpath?: (path: string) => string;
    readFile?: (path: string) => string;
    exists?: (path: string) => boolean;
  } = {},
): DeprecatedPackageMatch | null {
  if (!deprecatedPackages?.length) return null;
  const read = opts.readFile ?? ((p: string) => readFileSync(p, "utf8"));
  const fileExists = opts.exists ?? existsSync;
  const real = opts.realpath ?? realpathSync;

  const candidates = new Set<string>([resolvedPath]);
  try {
    candidates.add(real(resolvedPath));
  } catch {
    // Ignore dangling/virtual paths in unit tests.
  }

  for (const candidate of candidates) {
    for (const pkg of deprecatedPackages) {
      if (matchesPackageInText(candidate, pkg)) {
        return {
          deprecated: true,
          packageName: pkg,
          reason: `检测到已废弃的 ACP 包 ${pkg} (${candidate})，已自动跳过。`,
        };
      }
    }
  }

  // Inspect small text wrapper shims (.cmd, .bat, POSIX npm/bun shell scripts)
  try {
    const content = read(resolvedPath);
    if (content.length <= 16384 && !content.includes("\0")) {
      for (const pkg of deprecatedPackages) {
        if (matchesPackageInText(content, pkg)) {
          return {
            deprecated: true,
            packageName: pkg,
            reason: `检测到已废弃的 ACP 包 ${pkg}（由 ${resolvedPath} 引用），已自动跳过。`,
          };
        }
      }
    }
  } catch {
    // Binary or unreadable file: continue to package.json inspection.
  }

  // Walk up from real path to locate nearest package.json (max 4 levels)
  for (const candidate of candidates) {
    let dir = dirname(resolve(candidate));
    for (let depth = 0; depth < 4; depth++) {
      const pkgJsonPath = join(dir, "package.json");
      if (fileExists(pkgJsonPath)) {
        try {
          const parsed = JSON.parse(read(pkgJsonPath)) as { name?: unknown };
          if (typeof parsed?.name === "string") {
            const pkgName = parsed.name.toLowerCase();
            const found = deprecatedPackages.find((pkg) => pkg.toLowerCase() === pkgName);
            if (found) {
              return {
                deprecated: true,
                packageName: found,
                reason: `检测到已废弃的 ACP 包 ${found} (${pkgJsonPath})，已自动跳过。`,
              };
            }
          }
        } catch {
          // Ignore malformed package.json.
        }
        break;
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }

  return null;
}
