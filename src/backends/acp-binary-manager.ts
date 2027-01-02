import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, posix, resolve } from "node:path";
import { gunzipSync, inflateRawSync } from "node:zlib";
import type { GuardedFetch } from "../core/network";
import { isPathInside, isWindows } from "../core/process";
import type { AcpBinaryDistribution, AcpBinaryPlatform, AcpBinaryTarget } from "../core/types";
import { validateWebUrl, type ResolveHostFn } from "../core/web-guard";

const COMPLETE_MARKER = ".videcy-complete";
const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024;
const MAX_REDIRECTS = 5;

export type ManagedBinaryStatus = "not_installed" | "installing" | "installed";

export interface ManagedBinaryInstallResult {
  agentId: string;
  version: string;
  platform: AcpBinaryPlatform;
  installDir: string;
  binaryPath: string;
  args: string[];
  env: Record<string, string>;
}

interface CompleteMarkerPayload {
  version: string;
  cmd: string;
  relativeBinaryPath: string;
  args: string[];
  env: Record<string, string>;
  installedAt: number;
}

const inFlightInstalls = new Map<string, Promise<ManagedBinaryInstallResult>>();

export function getAcpBinaryPlatform(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): AcpBinaryPlatform | null {
  if (platform === "darwin" && arch === "arm64") return "darwin-aarch64";
  if (platform === "darwin" && arch === "x64") return "darwin-x64";
  if (platform === "linux" && arch === "arm64") return "linux-aarch64";
  if (platform === "linux" && arch === "x64") return "linux-x64";
  if (platform === "win32" && arch === "x64") return "windows-x64";
  if (platform === "win32" && arch === "arm64") return "windows-aarch64";
  return null;
}

export function getAcpBinBaseDir(dataDir?: string): string {
  return dataDir ? join(resolve(dataDir), "acp-bin") : join(homedir(), ".videcy", "acp-bin");
}

export function sanitizeBinarySegment(raw: string, label: string): string {
  const cleaned = raw.trim().replace(/^acp:/i, "");
  if (
    !cleaned ||
    cleaned === "." ||
    cleaned === ".." ||
    cleaned.includes("/") ||
    cleaned.includes("\\") ||
    cleaned.includes("..") ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(cleaned)
  ) {
    throw new Error(`非法的 ${label}: "${raw}"`);
  }
  return cleaned;
}

function resolveInstallDir(
  agentId: string,
  version: string,
  platform: AcpBinaryPlatform,
  baseDir?: string,
): string {
  const root = resolve(baseDir ?? getAcpBinBaseDir());
  const dir = join(
    root,
    sanitizeBinarySegment(agentId, "agentId"),
    sanitizeBinarySegment(version, "version"),
    platform,
  );
  if (!isPathInside(root, dir)) {
    throw new Error("非法的托管二进制安装路径");
  }
  return dir;
}

function inflightKey(installDir: string): string {
  return resolve(installDir);
}

export function normalizeArchiveEntryPath(rawEntry: string): string {
  const normalized = rawEntry.replace(/\\/g, "/");
  if (!normalized || normalized.includes("\0")) {
    throw new Error(`归档路径非法: ${rawEntry}`);
  }
  if (normalized.startsWith("/") || /^[a-zA-Z]:/.test(normalized)) {
    throw new Error(`归档包含绝对路径，已拒绝: ${rawEntry}`);
  }
  const parts = normalized.split("/").filter((part) => part !== "" && part !== ".");
  if (parts.some((part) => part === "..")) {
    throw new Error(`归档包含路径穿越片段，已拒绝: ${rawEntry}`);
  }
  return parts.join("/");
}

function safeDestPath(extractDir: string, entryPath: string): string {
  const clean = normalizeArchiveEntryPath(entryPath);
  if (!clean) return resolve(extractDir);
  const dest = resolve(extractDir, ...clean.split("/"));
  if (!isPathInside(extractDir, dest)) {
    throw new Error(`归档条目越界，已拒绝: ${entryPath}`);
  }
  return dest;
}

function parseOctal(buf: Uint8Array, start: number, length: number): number {
  const raw = Buffer.from(buf.subarray(start, start + length))
    .toString("ascii")
    .replace(/\0.*$/, "")
    .trim();
  if (!raw) return 0;
  const value = parseInt(raw, 8);
  if (!Number.isFinite(value) || value < 0) throw new Error(`无效的 tar 八进制字段: ${raw}`);
  return value;
}

function readTarString(buf: Uint8Array, start: number, length: number): string {
  const slice = buf.subarray(start, start + length);
  const nul = slice.indexOf(0);
  return Buffer.from(nul >= 0 ? slice.subarray(0, nul) : slice).toString("utf8");
}

function parsePaxPath(data: Uint8Array): string | undefined {
  const text = Buffer.from(data).toString("utf8");
  let offset = 0;
  while (offset < text.length) {
    const space = text.indexOf(" ", offset);
    if (space < 0) break;
    const len = Number(text.slice(offset, space));
    if (!Number.isFinite(len) || len <= 0) break;
    const record = text.slice(space + 1, offset + len);
    const trimmed = record.endsWith("\n") ? record.slice(0, -1) : record;
    const eq = trimmed.indexOf("=");
    if (eq > 0 && trimmed.slice(0, eq) === "path") {
      return trimmed.slice(eq + 1);
    }
    offset += len;
  }
  return undefined;
}

export function extractTarGzSafe(archiveBytes: Uint8Array, extractDir: string): void {
  const tar = gunzipSync(archiveBytes);
  let offset = 0;
  let paxPath: string | undefined;
  let gnuLongName: string | undefined;

  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    let allZero = true;
    for (let i = 0; i < 512; i++) {
      if (header[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;

    const name = readTarString(header, 0, 100);
    const mode = parseOctal(header, 100, 8);
    const size = parseOctal(header, 124, 12);
    const typeFlag = String.fromCharCode(header[156]!);
    const prefix = readTarString(header, 345, 155);
    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > tar.length) throw new Error("tar 归档截断或损坏");
    const content = tar.subarray(dataStart, dataEnd);
    const blocks = Math.ceil(size / 512);
    offset = dataStart + blocks * 512;

    if (typeFlag === "x") {
      paxPath = parsePaxPath(content);
      continue;
    }
    if (typeFlag === "g") {
      continue;
    }
    if (typeFlag === "L") {
      gnuLongName = Buffer.from(content).toString("utf8").replace(/\0+$/, "");
      continue;
    }

    const fullName = gnuLongName ?? paxPath ?? (prefix ? `${prefix}/${name}` : name);
    paxPath = undefined;
    gnuLongName = undefined;

    if (typeFlag === "1" || typeFlag === "2") {
      throw new Error(`tar 归档包含不安全的链接条目，已拒绝: ${fullName}`);
    }
    if (typeFlag === "3" || typeFlag === "4" || typeFlag === "6") {
      throw new Error(`tar 归档包含特殊设备节点，已拒绝: ${fullName}`);
    }
    if (typeFlag === "5" || fullName.endsWith("/")) {
      const dest = safeDestPath(extractDir, fullName);
      mkdirSync(dest, { recursive: true });
      continue;
    }
    if (typeFlag !== "0" && typeFlag !== "\0") {
      continue;
    }

    const dest = safeDestPath(extractDir, fullName);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, content);
    if (!isWindows && mode) {
      try {
        chmodSync(dest, mode & 0o777);
      } catch {
        // Ignore mode errors on filesystems without POSIX permissions.
      }
    }
  }
}

export function extractZipSafe(archiveBytes: Uint8Array, extractDir: string): void {
  const buf = Buffer.from(archiveBytes);
  // Locate End of Central Directory (EOCD) signature 0x06054b50
  const minOffset = Math.max(0, buf.length - 65557);
  let eocd = -1;
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("无效的 ZIP 归档：未找到中央目录尾");

  const entryCount = buf.readUInt16LE(eocd + 10);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  let pos = cdOffset;

  for (let i = 0; i < entryCount; i++) {
    if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error("无效的 ZIP 中央目录条目");
    }
    const method = buf.readUInt16LE(pos + 10);
    const compressedSize = buf.readUInt32LE(pos + 20);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const externalAttr = buf.readUInt32LE(pos + 38);
    const localHeaderOffset = buf.readUInt32LE(pos + 42);
    const entryName = buf.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
    pos += 46 + nameLen + extraLen + commentLen;

    const unixMode = (externalAttr >>> 16) & 0o170000;
    if (unixMode === 0o120000) {
      throw new Error(`ZIP 归档包含不安全的符号链接，已拒绝: ${entryName}`);
    }

    if (entryName.endsWith("/")) {
      const dest = safeDestPath(extractDir, entryName);
      mkdirSync(dest, { recursive: true });
      continue;
    }

    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`无效的 ZIP 本地文件头: ${entryName}`);
    }
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buf.length) throw new Error(`ZIP 条目数据越界: ${entryName}`);
    const raw = buf.subarray(dataStart, dataEnd);
    let data: Uint8Array;
    if (method === 0) data = raw;
    else if (method === 8) data = inflateRawSync(raw);
    else throw new Error(`不支持的 ZIP 压缩方式 (${method}): ${entryName}`);

    const dest = safeDestPath(extractDir, entryName);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, data);
    const perm = (externalAttr >>> 16) & 0o777;
    if (!isWindows && perm) {
      try {
        chmodSync(dest, perm);
      } catch {
        // Ignore mode errors on restricted filesystems.
      }
    }
  }
}

function locateExtractedBinary(extractDir: string, cmd: string): { fullPath: string; relativePath: string } {
  const cleanCmd = normalizeArchiveEntryPath(cmd.replace(/^\.[\\/]/, ""));
  if (!cleanCmd) throw new Error(`无效的二进制命令路径: "${cmd}"`);

  const direct = resolve(extractDir, ...cleanCmd.split("/"));
  if (isPathInside(extractDir, direct) && existsSync(direct) && statSync(direct).isFile()) {
    return { fullPath: direct, relativePath: cleanCmd };
  }

  // Some archives wrap contents in a single top-level directory.
  const entries = readdirSync(extractDir, { withFileTypes: true }).filter((e) => !e.name.startsWith("."));
  if (entries.length === 1 && entries[0]!.isDirectory()) {
    const nestedRel = posix.join(entries[0]!.name, cleanCmd);
    const nested = resolve(extractDir, ...nestedRel.split("/"));
    if (isPathInside(extractDir, nested) && existsSync(nested) && statSync(nested).isFile()) {
      return { fullPath: nested, relativePath: nestedRel };
    }
  }

  throw new Error(`解压后未找到目标可执行文件 "${cmd}"`);
}

async function downloadHttpsArchive(
  rawUrl: string,
  opts: {
    guardedFetch?: GuardedFetch;
    signal?: AbortSignal;
    resolveHost?: ResolveHostFn;
    allowUnvalidatedFetchForTest?: boolean;
  },
): Promise<{ bytes: Uint8Array; finalUrl: string }> {
  let current = rawUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const parsed = URL.parse(current);
    if (!parsed || parsed.protocol !== "https:" || parsed.username || parsed.password) {
      throw new Error(`托管二进制仅允许 HTTPS 下载地址: ${current}`);
    }
    let ip: string | undefined;
    if (!opts.allowUnvalidatedFetchForTest) {
      const check = await validateWebUrl(current, { resolveHost: opts.resolveHost });
      if (!check.ok) throw new Error(`下载地址校验失败: ${check.error}`);
      ip = check.resolvedIps[0];
    }

    const res = opts.guardedFetch
      ? await opts.guardedFetch(current, { method: "GET", redirect: "manual", signal: opts.signal }, { ip })
      : await fetch(current, { method: "GET", redirect: "manual", signal: opts.signal });

    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const location = res.headers.get("location");
      if (!location) throw new Error("下载重定向缺少 Location 头");
      current = new URL(location, parsed).href;
      continue;
    }

    if (!res.ok) {
      throw new Error(`下载 ACP 二进制失败 (HTTP ${res.status})`);
    }

    const contentLength = Number(res.headers.get("content-length") ?? "0");
    if (Number.isFinite(contentLength) && contentLength > MAX_ARCHIVE_BYTES) {
      throw new Error(`ACP 归档体积超出限制 (${MAX_ARCHIVE_BYTES} bytes)`);
    }

    const chunks: Uint8Array[] = [];
    let total = 0;
    const reader = res.body?.getReader();
    if (!reader) {
      const arr = new Uint8Array(await res.arrayBuffer());
      if (arr.byteLength > MAX_ARCHIVE_BYTES) throw new Error("ACP 归档体积超出限制");
      return { bytes: arr, finalUrl: current };
    }
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_ARCHIVE_BYTES) {
        await reader.cancel();
        throw new Error("ACP 归档体积超出限制");
      }
      chunks.push(value);
    }
    return { bytes: Buffer.concat(chunks), finalUrl: current };
  }
  throw new Error("下载 ACP 二进制重定向次数过多");
}

export function resolveInstalledManagedBinary(spec: {
  agentId: string;
  version?: string;
  binaryDistribution?: AcpBinaryDistribution;
  baseDir?: string;
  platform?: AcpBinaryPlatform | null;
}): ManagedBinaryInstallResult | null {
  const platform = spec.platform ?? getAcpBinaryPlatform();
  if (!platform) return null;
  const target = spec.binaryDistribution?.[platform];
  if (!target) return null;
  const version = spec.version?.trim() || "latest";
  let installDir: string;
  try {
    installDir = resolveInstallDir(spec.agentId, version, platform, spec.baseDir);
  } catch {
    return null;
  }
  const markerPath = join(installDir, COMPLETE_MARKER);
  if (!existsSync(markerPath)) return null;
  try {
    const marker = JSON.parse(readFileSync(markerPath, "utf8")) as CompleteMarkerPayload;
    if (!marker?.relativeBinaryPath || typeof marker.relativeBinaryPath !== "string") return null;
    const cleanRel = normalizeArchiveEntryPath(marker.relativeBinaryPath);
    const binaryPath = resolve(installDir, ...cleanRel.split("/"));
    if (!isPathInside(installDir, binaryPath) || !existsSync(binaryPath) || !statSync(binaryPath).isFile()) {
      return null;
    }
    return {
      agentId: spec.agentId,
      version,
      platform,
      installDir,
      binaryPath,
      args: Array.isArray(marker.args) ? marker.args : (target.args ?? []),
      env: marker.env ?? target.env ?? {},
    };
  } catch {
    return null;
  }
}

export function getManagedBinaryStatus(spec: {
  agentId: string;
  version?: string;
  binaryDistribution?: AcpBinaryDistribution;
  baseDir?: string;
  platform?: AcpBinaryPlatform | null;
}): ManagedBinaryStatus {
  const platform = spec.platform ?? getAcpBinaryPlatform();
  if (!platform || !spec.binaryDistribution?.[platform]) return "not_installed";
  const version = spec.version?.trim() || "latest";
  try {
    const installDir = resolveInstallDir(spec.agentId, version, platform, spec.baseDir);
    if (inFlightInstalls.has(inflightKey(installDir))) return "installing";
  } catch {
    return "not_installed";
  }
  return resolveInstalledManagedBinary(spec) ? "installed" : "not_installed";
}

export async function installManagedBinary(spec: {
  agentId: string;
  version?: string;
  binaryDistribution: AcpBinaryDistribution;
  baseDir?: string;
  platform?: AcpBinaryPlatform | null;
  guardedFetch?: GuardedFetch;
  signal?: AbortSignal;
  resolveHost?: ResolveHostFn;
  allowUnvalidatedFetchForTest?: boolean;
}): Promise<ManagedBinaryInstallResult> {
  const platform = spec.platform ?? getAcpBinaryPlatform();
  if (!platform) throw new Error(`当前平台不支持托管二进制安装 (${process.platform}/${process.arch})`);
  const target: AcpBinaryTarget | undefined = spec.binaryDistribution[platform];
  if (!target) throw new Error(`未提供当前平台 (${platform}) 的二进制分发包`);

  const version = spec.version?.trim() || "latest";
  const installDir = resolveInstallDir(spec.agentId, version, platform, spec.baseDir);
  const existing = resolveInstalledManagedBinary({ ...spec, version, platform });
  if (existing) return existing;

  const key = inflightKey(installDir);
  const running = inFlightInstalls.get(key);
  if (running) return running;

  const task = (async (): Promise<ManagedBinaryInstallResult> => {
    const parent = dirname(installDir);
    mkdirSync(parent, { recursive: true });
    const tmpDir = join(parent, `.tmp-${basename(installDir)}-${crypto.randomUUID()}`);
    mkdirSync(tmpDir, { recursive: true });
    try {
      const { bytes, finalUrl } = await downloadHttpsArchive(target.archive, {
        guardedFetch: spec.guardedFetch,
        signal: spec.signal,
        resolveHost: spec.resolveHost,
        allowUnvalidatedFetchForTest: spec.allowUnvalidatedFetchForTest,
      });

      const lowerUrl = new URL(finalUrl).pathname.toLowerCase();
      if (lowerUrl.endsWith(".tar.gz") || lowerUrl.endsWith(".tgz")) {
        extractTarGzSafe(bytes, tmpDir);
      } else if (lowerUrl.endsWith(".zip")) {
        extractZipSafe(bytes, tmpDir);
      } else {
        const dest = safeDestPath(tmpDir, basename(target.cmd));
        mkdirSync(dirname(dest), { recursive: true });
        writeFileSync(dest, bytes);
      }

      const located = locateExtractedBinary(tmpDir, target.cmd);
      if (!isWindows) {
        chmodSync(located.fullPath, 0o755);
      }

      const markerPayload: CompleteMarkerPayload = {
        version,
        cmd: target.cmd,
        relativeBinaryPath: located.relativePath,
        args: target.args ?? [],
        env: target.env ?? {},
        installedAt: Date.now(),
      };
      const markerTmp = join(tmpDir, `${COMPLETE_MARKER}.tmp`);
      writeFileSync(markerTmp, JSON.stringify(markerPayload, null, 2));
      renameSync(markerTmp, join(tmpDir, COMPLETE_MARKER));

      rmSync(installDir, { recursive: true, force: true });
      renameSync(tmpDir, installDir);

      const binaryPath = resolve(installDir, ...located.relativePath.split("/"));
      return {
        agentId: spec.agentId,
        version,
        platform,
        installDir,
        binaryPath,
        args: target.args ?? [],
        env: target.env ?? {},
      };
    } catch (error) {
      rmSync(tmpDir, { recursive: true, force: true });
      throw error;
    }
  })().finally(() => {
    inFlightInstalls.delete(key);
  });

  inFlightInstalls.set(key, task);
  return task;
}

export function uninstallManagedBinary(agentId: string, baseDir?: string): boolean {
  const root = resolve(baseDir ?? getAcpBinBaseDir());
  const agentDir = join(root, sanitizeBinarySegment(agentId, "agentId"));
  if (!isPathInside(root, agentDir) || !existsSync(agentDir)) return false;
  rmSync(agentDir, { recursive: true, force: true });
  return true;
}
