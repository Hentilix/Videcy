import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import type { SessionStore } from "./store";
import type { NetworkSettings, PairedDevicePublic } from "./types";

export function normalizeIp(raw = ""): string {
  let ip = raw.trim().toLowerCase();
  if (ip.startsWith("[") && ip.endsWith("]")) ip = ip.slice(1, -1);
  if (ip.includes(":")) ip = ip.replace(/%[\w.-]+$/, "");
  if (isIP(ip) === 4) return ip;
  if (ip.includes("%") || isIP(ip) !== 6) return "";
  const canonical = new URL("http://[" + ip + "]").hostname.slice(1, -1);
  const mapped = /^::ffff:([a-f0-9]+):([a-f0-9]+)$/.exec(canonical);
  if (!mapped) return canonical;
  const high = parseInt(mapped[1], 16), low = parseInt(mapped[2], 16);
  return [high >> 8, high & 255, low >> 8, low & 255].join(".");
}

export function isLoopbackIp(raw?: string) {
  const ip = normalizeIp(raw);
  return ip.startsWith("127.") || ip === "::1";
}

export function resolveBindHost(envHost: string | undefined, network: NetworkSettings) {
  const configuredBindHost = network.remoteAccessEnabled ? network.bindHost || "0.0.0.0" : "127.0.0.1";
  const activeBindHost = envHost?.trim() || configuredBindHost;
  if (!isIP(activeBindHost) || activeBindHost.includes("%"))
    throw new Error("VIDECY_HOST 或监听地址必须是有效的 IPv4 或 IPv6 地址");
  return {
    activeBindHost, configuredBindHost,
    remoteAccessActive: !isLoopbackIp(activeBindHost),
    restartRequired: activeBindHost !== configuredBindHost,
    source: envHost?.trim() ? "env" as const : "settings" as const,
  };
}

export function isSecureContextRequest(req: Request, url: URL) {
  return url.protocol === "https:" || req.headers.get("x-forwarded-proto")?.split(",")[0].trim().toLowerCase() === "https";
}

export function isSameOriginMutation(req: Request, url: URL) {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return true;
  const expected = (isSecureContextRequest(req, url) ? "https:" : url.protocol) + "//" + url.host;
  const origin = req.headers.get("origin");
  if (origin !== null) return URL.parse(origin)?.origin === expected;
  const site = req.headers.get("sec-fetch-site");
  if (site !== null) return site === "same-origin" || site === "none";
  const referer = req.headers.get("referer");
  return referer === null || URL.parse(referer)?.origin === expected;
}

export interface LanAuthOptions {
  pairingTtlMs?: number;
  sessionTtlMs?: number;
  maxAttempts?: number;
  rateWindowMs?: number;
  now?: () => number;
}

const digest = (s: string) => createHash("sha256").update(s).digest();
const dummyHash = Buffer.alloc(32);

export class LanAuthManager {
  private activePairing: { codeHash: Buffer; expiresAt: number } | null = null;
  private failures = new Map<string, number[]>();
  private globalFailures: number[] = [];
  readonly now: () => number;
  private readonly sessionTtlMs: number;

  constructor(private store: SessionStore, private options: LanAuthOptions = {}) {
    this.now = options.now ?? Date.now;
    this.sessionTtlMs = options.sessionTtlMs ?? 30 * 86400000;
  }

  get pairingExpiresAt() {
    return this.activePairing && this.activePairing.expiresAt > this.now() ? this.activePairing.expiresAt : null;
  }

  generatePairingCode() {
    const hex = randomBytes(16).toString("hex").toUpperCase();
    const ttlMs = this.options.pairingTtlMs ?? 300000;
    const expiresAt = this.now() + ttlMs;
    this.activePairing = { codeHash: digest(hex), expiresAt };
    return { code: hex.match(/.{8}/g)!.join("-"), expiresAt, ttlMs };
  }

  revokeAll() {
    this.activePairing = null;
    return this.store.deleteAllPairedDevices();
  }

  consumePairingCode(rawCode: unknown, { clientIp, deviceName }: { clientIp?: string; deviceName?: unknown }) {
    const now = this.now();
    const ip = normalizeIp(clientIp) || "unknown";
    const windowMs = this.options.rateWindowMs ?? 900000;
    // Sliding windows. The global cap also bounds the number of nonempty IP buckets to 20.
    const prune = (times: number[]) => {
      while (times.length && times[0] <= now - windowMs) times.shift();
    };
    prune(this.globalFailures);
    for (const [key, times] of this.failures) {
      prune(times);
      if (!times.length) this.failures.delete(key);
    }
    const attempts = this.failures.get(ip) ?? [];
    const blockedUntil = Math.max(
      attempts.length >= (this.options.maxAttempts ?? 5) ? attempts[0] + windowMs : now,
      this.globalFailures.length >= 20 ? this.globalFailures[0] + windowMs : now,
    );
    if (blockedUntil > now) return {
      ok: false, status: 429, error: "配对尝试过于频繁，请稍后再试",
      retryAfterSec: Math.ceil((blockedUntil - now) / 1000),
    } as const;

    const hex = typeof rawCode === "string" ? rawCode.replace(/[\s-]/g, "").toUpperCase() : "";
    const matches = timingSafeEqual(digest(hex), this.activePairing?.codeHash ?? dummyHash);
    if (!matches || !this.activePairing || now >= this.activePairing.expiresAt) {
      attempts.push(now);
      this.failures.set(ip, attempts);
      this.globalFailures.push(now);
      return { ok: false, status: 401, error: "配对码无效或已过期" } as const;
    }
    this.activePairing = null;
    this.failures.delete(ip);
    const rawToken = randomBytes(32).toString("base64url");
    const device: PairedDevicePublic = {
      id: randomUUID(),
      name: typeof deviceName === "string" && deviceName.trim() ? deviceName.trim().slice(0, 64) : "未命名设备",
      createdAt: now, lastSeenAt: now, expiresAt: now + this.sessionTtlMs,
    };
    this.store.createPairedDevice(device, digest(rawToken).toString("hex"));
    return { ok: true, device, rawToken } as const;
  }

  sessionCookie(rawToken: string, secure: boolean) {
    const maxAge = rawToken ? Math.ceil(this.sessionTtlMs / 1000) : 0;
    return `videcy_session=${rawToken}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
  }

  authenticateCookie(header: string | null): PairedDevicePublic | null {
    const token = header?.match(/(?:^|;\s*)videcy_session=([A-Za-z0-9_-]{43})(?:;|$)/)?.[1];
    if (!token) return null;
    const hash = digest(token);
    const row = this.store.findPairedDeviceByTokenHash(hash.toString("hex"));
    const now = this.now();
    if (!row || !timingSafeEqual(hash, Buffer.from(row.tokenHash, "hex")) || now >= row.expiresAt) return null;
    const { tokenHash, ...device } = row;
    if (now - device.lastSeenAt >= 60000) {
      this.store.touchPairedDevice(device.id, now);
      device.lastSeenAt = now;
    }
    return device;
  }
}
