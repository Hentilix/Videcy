import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export type ResolveHostFn = (hostname: string) => Promise<string[]>;

const resolveAll: ResolveHostFn = async (host) =>
  (await lookup(host, { all: true, verbatim: true })).map((item) => item.address);

const reservedV4 = [
  [0x00000000, 8],
  [0x0a000000, 8],
  [0x64400000, 10],
  [0x7f000000, 8],
  [0xa9fe0000, 16],
  [0xac100000, 12],
  [0xc0000000, 24],
  [0xc0000200, 24],
  [0xc0586300, 24],
  [0xc0a80000, 16],
  [0xc6120000, 15],
  [0xc6336400, 24],
  [0xcb007100, 24],
  [0xe0000000, 4],
  [0xf0000000, 4],
];

function unbracket(host: string) {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

export function isBlockedIpAddress(ip: string): boolean {
  ip = unbracket(ip);
  const family = isIP(ip);
  if (family === 4) {
    const n = ip.split(".").reduce((v, octet) => (v << 8) | Number(octet), 0) >>> 0;
    return reservedV4.some(([base, bits]) => n >>> (32 - bits) === base >>> (32 - bits));
  }
  if (family !== 6 || ip.includes("%")) return true;
  // URL converts dotted tails to hex before expanding the compressed zero groups.
  const [left, right] = unbracket(new URL("http://[" + ip + "]/").hostname).split("::");
  const groups = (s: string) => (s ? s.split(":").map((h) => parseInt(h, 16)) : []);
  const a = groups(left),
    b = groups(right);
  const [first, second] = [...a, ...Array(8 - a.length - b.length).fill(0), ...b];
  // Only global unicast (2000::/3), excluding transition and documentation prefixes.
  return (
    (first & 0xe000) !== 0x2000 ||
    first === 0x2002 ||
    (first === 0x2001 && (second === 0 || second === 0xdb8)) ||
    (first === 0x3fff && second < 0x1000)
  );
}

export function isBlockedHostname(hostname: string): boolean {
  const host = unbracket(hostname.toLowerCase().replace(/\.+$/, ""));
  return (
    !host ||
    host.includes("%") ||
    /(^|\.)(localhost|internal|localdomain|local|ip6-localhost|ip6-loopback)$/.test(host) ||
    (!!isIP(host) && isBlockedIpAddress(host))
  );
}

export const controlCharacters = /[\x00-\x1f\x7f-\x9f]/;

export async function validateWebUrl(
  rawUrl: string,
  options: { preferIpv4?:boolean; resolveHost?: ResolveHostFn } = {},
): Promise<{ ok: true; url: URL; resolvedIps: string[] } | { ok: false; error: string }> {
  if (typeof rawUrl !== "string" || controlCharacters.test(rawUrl) || !URL.canParse(rawUrl))
    return { ok: false, error: "Invalid URL" };
  const url = new URL(rawUrl);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password)
    return { ok: false, error: "Only HTTP(S) URLs without credentials are allowed" };
  const host = unbracket(url.hostname);
  if (isBlockedHostname(host)) return { ok: false, error: "Blocked hostname or address" };
  let resolvedIps: string[];
  try {
    resolvedIps = isIP(host) ? [host] : await (options.resolveHost ?? resolveAll)(host);
  } catch (error) {
    return { ok: false, error: "DNS lookup failed: " + String(error) };
  }
  if (!resolvedIps.length || resolvedIps.some((ip) => !isIP(ip) || isBlockedIpAddress(ip)))
    return { ok: false, error: "DNS returned no addresses or a blocked address" };
  if(options.preferIpv4) resolvedIps=[...resolvedIps].sort((a,b)=>isIP(a)-isIP(b));
  return { ok: true, url, resolvedIps };
}

// Keep the original HTTP authority and TLS identity, but never re-resolve after validation.
export function pinnedFetch(url: URL, ip: string, init: BunFetchRequestInit,
  transport?: (url: string, init: BunFetchRequestInit) => Promise<Response>) {
  const target = new URL(url);
  target.hostname = isIP(ip) === 6 ? "[" + ip + "]" : ip;
  const headers = new Headers(init.headers);
  headers.set("Host", url.host);
  const options = { ...init, headers, keepalive: false, tls: { ...init.tls, serverName: unbracket(url.hostname) } };
  return transport ? transport(target.href, options) : fetch(target, options);
}

export async function validateOutboundEndpointUrl(
  raw: string,
  options: {
    allowLocalEndpoint?: boolean;
    ownPort?: number;
    preferIpv4?: boolean;
    resolveHost?: ResolveHostFn;
  } = {},
): ReturnType<typeof validateWebUrl> {
  if (typeof raw !== "string" || controlCharacters.test(raw) || !URL.canParse(raw))
    return { ok: false, error: "Invalid endpoint URL" };
  const url = new URL(raw);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password)
    return { ok: false, error: "Only HTTP(S) URLs without credentials are allowed" };
  const host = unbracket(url.hostname);
  if (options.allowLocalEndpoint && /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(raw)) {
    const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
    if (port === (options.ownPort ?? 3840)) return { ok: false, error: "Blocked Videcy endpoint" };
    return { ok: true, url, resolvedIps: [host === "localhost" ? "127.0.0.1" : host] };
  }
  return validateWebUrl(raw, options);
}
