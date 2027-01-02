import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { GuardedFetch } from "../core/network";
import { resolveExecutable } from "../core/process";
import { BUILTIN_ACP_PROVIDERS } from "../core/settings";
import type {
  AcpBinaryDistribution,
  AcpBinaryPlatform,
  AcpBinaryTarget,
  AcpProviderConfigPatch,
} from "../core/types";
import { validateWebUrl, type ResolveHostFn } from "../core/web-guard";
import {
  getAcpBinaryPlatform,
  getAcpBinBaseDir,
  getManagedBinaryStatus,
  sanitizeBinarySegment,
  type ManagedBinaryStatus,
} from "./acp-binary-manager";
import snapshotData from "./acp-registry-snapshot.json";

export const OFFICIAL_ACP_REGISTRY_URL = "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json";
const REGISTRY_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const BINARY_PLATFORMS = new Set<AcpBinaryPlatform>([
  "darwin-aarch64",
  "darwin-x64",
  "linux-aarch64",
  "linux-x64",
  "windows-x64",
  "windows-aarch64",
]);

export type AcpRegistryDistributionType = "local" | "binary" | "npx" | "uvx";

export interface AcpRegistryAgent {
  id: string;
  name: string;
  version: string;
  description: string;
  repository?: string;
  icon?: string;
  distribution: {
    local?: { cmd: string; args?: string[]; env?: Record<string, string> };
    npx?: { package: string; args?: string[]; env?: Record<string, string> };
    uvx?: { package: string; args?: string[]; env?: Record<string, string> };
    binary?: AcpBinaryDistribution;
  };
}

export interface AcpRegistryDocument {
  version: string;
  agents: AcpRegistryAgent[];
}

export interface AcpRegistryCatalogItem {
  id: string;
  providerId: string;
  name: string;
  version: string;
  description: string;
  repository?: string;
  icon?: string;
  distributionTypes: AcpRegistryDistributionType[];
  preferredDistribution: AcpRegistryDistributionType | null;
  supportedOnCurrentPlatform: boolean;
  installed: boolean;
  localDetected: boolean;
  binaryStatus: ManagedBinaryStatus;
  canRunOnDemand: boolean;
  agent: AcpRegistryAgent;
}

export interface AcpRegistryLoadResult {
  source: "remote" | "cache" | "snapshot";
  fetchedAt: number;
  version: string;
  platform: AcpBinaryPlatform | null;
  warning?: string;
  agents: AcpRegistryCatalogItem[];
}

const BUILTIN_CONFLICT_IDS = new Set([
  "agy",
  "antigravity",
  "dsh",
  "codex",
  "codex-acp",
  "claude",
  "claude-acp",
  "claude-code",
  "claude-code-acp",
  "gemini",
  "gemini-cli",
  ...BUILTIN_ACP_PROVIDERS.map((p) => p.id.replace(/^acp:/, "")),
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function cleanString(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen || /[\x00-\x1f\x7f-\x9f]/.test(trimmed)) return undefined;
  return trimmed;
}

function cleanStringArray(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.includes("\0") || item.length > 512) return undefined;
    out.push(item);
  }
  return out;
}

function cleanStringRecord(value: unknown): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (!/^[A-Z_][A-Z0-9_]{0,63}$/.test(k) || k.startsWith("VIDECY_")) continue;
    const cleaned = cleanString(v, 4096);
    if (cleaned !== undefined) out[k] = cleaned;
  }
  return out;
}

function cleanHttpsUrl(value: unknown): string | undefined {
  const s = cleanString(value, 2048);
  if (!s) return undefined;
  const parsed = URL.parse(s);
  if (!parsed || parsed.protocol !== "https:" || parsed.username || parsed.password) return undefined;
  return s;
}

function parseBinaryDistribution(raw: unknown): AcpBinaryDistribution | undefined {
  if (!isRecord(raw)) return undefined;
  const result: AcpBinaryDistribution = {};
  let count = 0;
  for (const [platform, entry] of Object.entries(raw)) {
    if (!BINARY_PLATFORMS.has(platform as AcpBinaryPlatform) || !isRecord(entry)) continue;
    const archive = cleanHttpsUrl(entry.archive);
    const cmd = cleanString(entry.cmd, 256);
    if (!archive || !cmd) continue;
    const target: AcpBinaryTarget = {
      archive,
      cmd,
      ...(cleanStringArray(entry.args) ? { args: cleanStringArray(entry.args) } : {}),
      ...(cleanStringRecord(entry.env) ? { env: cleanStringRecord(entry.env) } : {}),
    };
    result[platform as AcpBinaryPlatform] = target;
    count++;
  }
  return count > 0 ? result : undefined;
}

export function parseAcpRegistryDocument(raw: unknown): AcpRegistryDocument {
  if (!isRecord(raw) || !Array.isArray(raw.agents)) {
    throw new Error("无效的 ACP Registry JSON：缺少 agents 数组");
  }
  const version = cleanString(raw.version, 64) ?? "1.0.0";
  const agents: AcpRegistryAgent[] = [];
  const seen = new Set<string>();

  for (const item of raw.agents) {
    if (!isRecord(item)) continue;
    const id = cleanString(item.id, 64);
    const name = cleanString(item.name, 80);
    const agentVersion = cleanString(item.version, 64) ?? "latest";
    const description = cleanString(item.description, 240) ?? "";
    if (!id || !/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(id) || !name) continue;
    const normalizedId = id.toLowerCase();
    if (seen.has(normalizedId)) continue;
    if (!isRecord(item.distribution)) continue;

    const distribution: AcpRegistryAgent["distribution"] = {};
    if (isRecord(item.distribution.local)) {
      const cmd = cleanString(item.distribution.local.cmd, 256);
      if (cmd) {
        distribution.local = {
          cmd,
          args: cleanStringArray(item.distribution.local.args) ?? [],
          env: cleanStringRecord(item.distribution.local.env),
        };
      }
    }
    if (isRecord(item.distribution.npx)) {
      const pkg = cleanString(item.distribution.npx.package, 256);
      if (pkg) {
        distribution.npx = {
          package: pkg,
          args: cleanStringArray(item.distribution.npx.args) ?? [],
          env: cleanStringRecord(item.distribution.npx.env),
        };
      }
    }
    if (isRecord(item.distribution.uvx)) {
      const pkg = cleanString(item.distribution.uvx.package, 256);
      if (pkg) {
        distribution.uvx = {
          package: pkg,
          args: cleanStringArray(item.distribution.uvx.args) ?? [],
          env: cleanStringRecord(item.distribution.uvx.env),
        };
      }
    }
    const binary = parseBinaryDistribution(item.distribution.binary);
    if (binary) distribution.binary = binary;

    if (!distribution.local && !distribution.npx && !distribution.uvx && !distribution.binary) continue;

    seen.add(normalizedId);
    agents.push({
      id: normalizedId,
      name,
      version: agentVersion,
      description,
      repository: cleanHttpsUrl(item.repository),
      icon: cleanString(item.icon, 256),
      distribution,
    });
  }

  if (!agents.length) {
    throw new Error("无效的 ACP Registry JSON：未包含任何有效的 Agent 条目");
  }
  return { version, agents };
}

export function getBundledRegistrySnapshot(): AcpRegistryDocument {
  return parseAcpRegistryDocument(snapshotData);
}

export function registryAgentProviderId(agentId: string): string {
  const safe = sanitizeBinarySegment(agentId, "agentId")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  if (!safe || !/^[a-z0-9][a-z0-9_-]{0,47}$/.test(safe)) {
    throw new Error(`无法为 Registry Agent "${agentId}" 生成合法 Provider ID`);
  }
  return `acp:${safe}`;
}

export function isConflictingBuiltinAgent(agent: AcpRegistryAgent): boolean {
  if (BUILTIN_CONFLICT_IDS.has(agent.id.toLowerCase())) return true;
  const providerId = `acp:${agent.id.toLowerCase()}`;
  return BUILTIN_ACP_PROVIDERS.some(
    (b) =>
      b.id === providerId ||
      (b.npxPackage && agent.distribution.npx?.package && b.npxPackage.replace(/@latest$/, "") === agent.distribution.npx.package.replace(/@latest$/, "")),
  );
}

export function buildRegistryCatalog(
  doc: AcpRegistryDocument,
  opts: {
    configuredProviderIds?: ReadonlySet<string>;
    platform?: AcpBinaryPlatform | null;
    dataDir?: string;
    includeBuiltins?: boolean;
    resolveExec?: (cmd: string) => string | null;
  } = {},
): AcpRegistryCatalogItem[] {
  const platform = opts.platform !== undefined ? opts.platform : getAcpBinaryPlatform();
  const resolveExec = opts.resolveExec ?? ((cmd: string) => resolveExecutable(cmd));
  const hasNpxOrBunx = Boolean(resolveExec("npx") || resolveExec("bunx"));
  const hasUvx = Boolean(resolveExec("uvx"));
  const binBaseDir = opts.dataDir ? getAcpBinBaseDir(opts.dataDir) : undefined;
  const items: AcpRegistryCatalogItem[] = [];

  for (const agent of doc.agents) {
    if (!opts.includeBuiltins && isConflictingBuiltinAgent(agent)) continue;
    let providerId: string;
    try {
      providerId = registryAgentProviderId(agent.id);
    } catch {
      continue;
    }

    const distributionTypes: AcpRegistryDistributionType[] = [];
    const hasLocal = Boolean(agent.distribution.local);
    const hasBinaryForPlatform = Boolean(platform && agent.distribution.binary?.[platform]);
    const hasNpx = Boolean(agent.distribution.npx);
    const hasUvxDist = Boolean(agent.distribution.uvx);

    if (hasLocal) distributionTypes.push("local");
    if (hasBinaryForPlatform) distributionTypes.push("binary");
    if (hasNpx) distributionTypes.push("npx");
    if (hasUvxDist) distributionTypes.push("uvx");

    const supportedOnCurrentPlatform = distributionTypes.length > 0;
    if (!supportedOnCurrentPlatform) continue;

    const localDetected = hasLocal ? resolveExec(agent.distribution.local!.cmd) !== null : false;
    const binaryStatus: ManagedBinaryStatus = hasBinaryForPlatform
      ? getManagedBinaryStatus({
          agentId: agent.id,
          version: agent.version,
          binaryDistribution: agent.distribution.binary,
          baseDir: binBaseDir,
          platform,
        })
      : "not_installed";

    let preferredDistribution: AcpRegistryDistributionType | null = null;
    if (localDetected) preferredDistribution = "local";
    else if (hasBinaryForPlatform) preferredDistribution = "binary";
    else if (hasNpx) preferredDistribution = "npx";
    else if (hasLocal) preferredDistribution = "local";
    else if (hasUvxDist) preferredDistribution = "uvx";

    const canRunOnDemand = (hasNpx && hasNpxOrBunx) || (hasUvxDist && hasUvx);

    items.push({
      id: agent.id,
      providerId,
      name: agent.name,
      version: agent.version,
      description: agent.description,
      repository: agent.repository,
      icon: agent.icon,
      distributionTypes,
      preferredDistribution,
      supportedOnCurrentPlatform,
      installed: Boolean(opts.configuredProviderIds?.has(providerId)),
      localDetected,
      binaryStatus,
      canRunOnDemand,
      agent,
    });
  }

  return items;
}

export function toAcpProviderPatchFromRegistry(
  agent: AcpRegistryAgent,
  opts: { platform?: AcpBinaryPlatform | null } = {},
): { providerId: string; patch: AcpProviderConfigPatch; usesBinary: boolean } {
  const providerId = registryAgentProviderId(agent.id);
  const platform = opts.platform !== undefined ? opts.platform : getAcpBinaryPlatform();
  const binaryTarget = platform ? agent.distribution.binary?.[platform] : undefined;

  const patch: AcpProviderConfigPatch = {
    name: agent.name,
    description: agent.description,
    enabled: true,
    registryId: agent.id,
    registryVersion: agent.version,
    ...(agent.icon ? { icon: agent.icon } : {}),
  };

  if (agent.distribution.local) {
    patch.command = agent.distribution.local.cmd;
    patch.args = agent.distribution.local.args ?? [];
    if (agent.distribution.local.env && Object.keys(agent.distribution.local.env).length) {
      patch.env = agent.distribution.local.env;
    }
  }
  if (agent.distribution.npx) {
    patch.npxPackage = agent.distribution.npx.package;
    patch.npxArgs = agent.distribution.npx.args ?? [];
    if (!patch.command) {
      patch.command = null;
      patch.args = agent.distribution.npx.args ?? [];
    }
    if (agent.distribution.npx.env && Object.keys(agent.distribution.npx.env).length) {
      patch.env = { ...(patch.env ?? {}), ...agent.distribution.npx.env };
    }
  }
  if (binaryTarget && agent.distribution.binary) {
    patch.binaryDistribution = agent.distribution.binary;
    if (!patch.command) {
      patch.args = binaryTarget.args ?? [];
    }
  }
  if (!patch.command && !patch.npxPackage && !patch.binaryDistribution && agent.distribution.uvx) {
    patch.command = "uvx";
    patch.args = [agent.distribution.uvx.package, ...(agent.distribution.uvx.args ?? [])];
    if (agent.distribution.uvx.env && Object.keys(agent.distribution.uvx.env).length) {
      patch.env = agent.distribution.uvx.env;
    }
  }

  return {
    providerId,
    patch,
    usesBinary: Boolean(binaryTarget && !agent.distribution.local?.cmd),
  };
}

interface CachedRegistryFile {
  fetchedAt: number;
  document: AcpRegistryDocument;
}

function readCachedRegistry(cachePath: string): CachedRegistryFile | null {
  if (!existsSync(cachePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(cachePath, "utf8")) as { fetchedAt?: unknown; document?: unknown };
    if (typeof parsed.fetchedAt !== "number") return null;
    const document = parseAcpRegistryDocument(parsed.document);
    return { fetchedAt: parsed.fetchedAt, document };
  } catch {
    return null;
  }
}

function writeCachedRegistry(cachePath: string, payload: CachedRegistryFile): void {
  mkdirSync(dirname(cachePath), { recursive: true });
  const tmp = `${cachePath}.tmp-${crypto.randomUUID()}`;
  writeFileSync(tmp, JSON.stringify(payload, null, 2));
  renameSync(tmp, cachePath);
}

export async function loadAcpRegistry(
  opts: {
    dataDir?: string;
    refresh?: boolean;
    allowNetwork?: boolean;
    registryUrl?: string;
    guardedFetch?: GuardedFetch;
    signal?: AbortSignal;
    resolveHost?: ResolveHostFn;
    configuredProviderIds?: ReadonlySet<string>;
    platform?: AcpBinaryPlatform | null;
    includeBuiltins?: boolean;
    allowUnvalidatedFetchForTest?: boolean;
    resolveExec?: (cmd: string) => string | null;
  } = {},
): Promise<AcpRegistryLoadResult> {
  const platform = opts.platform !== undefined ? opts.platform : getAcpBinaryPlatform();
  const cachePath = opts.dataDir ? join(resolve(opts.dataDir), "acp-registry-cache.json") : undefined;
  const cached = cachePath ? readCachedRegistry(cachePath) : null;
  const now = Date.now();

  if (!opts.refresh && cached && now - cached.fetchedAt < REGISTRY_CACHE_TTL_MS) {
    return {
      source: "cache",
      fetchedAt: cached.fetchedAt,
      version: cached.document.version,
      platform,
      agents: buildRegistryCatalog(cached.document, {
        configuredProviderIds: opts.configuredProviderIds,
        platform,
        dataDir: opts.dataDir,
        includeBuiltins: opts.includeBuiltins,
        resolveExec: opts.resolveExec,
      }),
    };
  }

  let warning: string | undefined;
  if (opts.allowNetwork !== false && (opts.refresh || opts.guardedFetch)) {
    const url = opts.registryUrl ?? OFFICIAL_ACP_REGISTRY_URL;
    try {
      const parsed = URL.parse(url);
      if (!parsed || parsed.protocol !== "https:" || parsed.username || parsed.password) {
        throw new Error("Registry URL 必须为 HTTPS");
      }
      let ip: string | undefined;
      if (!opts.allowUnvalidatedFetchForTest) {
        const check = await validateWebUrl(url, { resolveHost: opts.resolveHost });
        if (!check.ok) throw new Error(check.error);
        ip = check.resolvedIps[0];
      }
      const res = opts.guardedFetch
        ? await opts.guardedFetch(url, { method: "GET", signal: opts.signal }, { ip })
        : await fetch(url, { method: "GET", signal: opts.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      const doc = parseAcpRegistryDocument(json);
      if (cachePath) {
        try {
          writeCachedRegistry(cachePath, { fetchedAt: now, document: doc });
        } catch {
          // Non-fatal cache write failure.
        }
      }
      return {
        source: "remote",
        fetchedAt: now,
        version: doc.version,
        platform,
        agents: buildRegistryCatalog(doc, {
          configuredProviderIds: opts.configuredProviderIds,
          platform,
          dataDir: opts.dataDir,
          includeBuiltins: opts.includeBuiltins,
          resolveExec: opts.resolveExec,
        }),
      };
    } catch (error) {
      warning = `拉取官方 ACP Registry 失败，已回退离线数据：${error instanceof Error ? error.message : String(error)}`;
    }
  }

  if (cached) {
    return {
      source: "cache",
      fetchedAt: cached.fetchedAt,
      version: cached.document.version,
      platform,
      warning,
      agents: buildRegistryCatalog(cached.document, {
        configuredProviderIds: opts.configuredProviderIds,
        platform,
        dataDir: opts.dataDir,
        includeBuiltins: opts.includeBuiltins,
        resolveExec: opts.resolveExec,
      }),
    };
  }

  const snapshot = getBundledRegistrySnapshot();
  return {
    source: "snapshot",
    fetchedAt: 0,
    version: snapshot.version,
    platform,
    warning,
    agents: buildRegistryCatalog(snapshot, {
      configuredProviderIds: opts.configuredProviderIds,
      platform,
      dataDir: opts.dataDir,
      includeBuiltins: opts.includeBuiltins,
      resolveExec: opts.resolveExec,
    }),
  };
}
