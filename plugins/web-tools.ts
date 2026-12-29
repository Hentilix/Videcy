import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { createStreamRedactor, redactText, redactToolOutput } from "../src/core/redaction";
import type { RuntimeService, WebSearchSettings, SecretsService, VidecyPlugin } from "../src/core/types";

export type ResolveHostFn = (hostname: string) => Promise<string[]>;
export type WebFetchFn = (url: string, init: RequestInit) => Promise<Response>;
export interface WebToolsConfig {
  timeoutMs?: number;
  maxBytes?: number;
  searchEndpoint?: string;
  userAgent?: string;
}
export interface WebToolsDeps {
  getSearchSettings?: () => WebSearchSettings;
  fetchFn?: WebFetchFn;
  resolveHost?: ResolveHostFn;
  getRedactionValues?: () => readonly string[];
}
export interface WebSearchResultItem {
  title: string;
  url: string;
  snippet: string;
}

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

const controls = /[\x00-\x1f\x7f-\x9f]/;

export async function validateWebUrl(
  rawUrl: string,
  options: { resolveHost?: ResolveHostFn } = {},
): Promise<{ ok: true; url: URL; resolvedIps: string[] } | { ok: false; error: string }> {
  if (typeof rawUrl !== "string" || controls.test(rawUrl) || !URL.canParse(rawUrl))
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
  return { ok: true, url, resolvedIps };
}

const entities: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  hellip: "…",
};
function decode(text: string) {
  return text.replace(/&(#[xX][a-fA-F0-9]+|#\d+|\w+);/g, (match, key: string) => {
    if (!key.startsWith("#")) return Object.hasOwn(entities, key) ? entities[key] : match;
    const n = key[1].toLowerCase() === "x" ? parseInt(key.slice(2), 16) : Number(key.slice(1));
    return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "�";
  });
}
const clean = (text: string) => decode(text).replace(/\s+/g, " ").trim();

export function extractTextFromHtml(html: string): { title?: string; text: string } {
  let title = "",
    text = "",
    hidden = 0;
  new HTMLRewriter()
    .on("title", {
      text(t) {
        title += t.text;
      },
    })
    .on("script, style, template, noscript, title", {
      element(el) {
        hidden++;
        el.onEndTag(() => {
          hidden--;
        });
      },
    })
    .on("p, div, br, li, h1, h2, h3, h4, h5, h6, tr, td, section, article", {
      element(el) {
        text += " ";
        if (el.tagName !== "br")
          el.onEndTag(() => {
            text += " ";
          });
      },
    })
    .onDocument({
      text(t) {
        if (!hidden) text += t.text;
      },
    })
    .transform(html);
  return { title: clean(title) || undefined, text: clean(text) };
}

export function parseDuckDuckGoHtml(html: string, limit: number): WebSearchResultItem[] {
  const items: WebSearchResultItem[] = [];
  let current: WebSearchResultItem | undefined;
  new HTMLRewriter()
    .on("a.result__a", {
      element(el) {
        current = undefined;
        const href = decode(el.getAttribute("href") ?? "");
        if (!href || items.length >= limit || !URL.canParse(href, "https://duckduckgo.com/")) return;
        const link = new URL(href, "https://duckduckgo.com/");
        const target = link.searchParams.get("uddg") ?? link.href;
        if (!URL.canParse(target)) return;
        const url = new URL(target);
        if (!["http:", "https:"].includes(url.protocol)) return;
        current = { title: "", url: url.href, snippet: "" };
        items.push(current);
      },
      text(t) {
        if (current) current.title += t.text;
      },
    })
    .on(".result__snippet", {
      text(t) {
        if (current) current.snippet += t.text;
      },
    })
    .transform(html);
  return items.map((item) => ({ ...item, title: clean(item.title), snippet: clean(item.snippet) }));
}

async function readPage(response: Response, limit: number, signal: AbortSignal, secrets: ReadonlySet<string>) {
  const contentType = response.headers.get("content-type") ?? "";
  if (!/^(?:text\/[\w.+-]+|application\/(?:[\w.-]+\+)?(?:json|xml|javascript))(?:\s*;|$)/i.test(contentType)) {
    await response.body?.cancel().catch(() => {});
    throw new Error("Unsupported Content-Type: " + contentType);
  }
  const reader = response.body?.getReader();
  if (!reader) return { contentType, text: "", truncated: false };
  const decoder = new TextDecoder();
  let text = "";
  const redactor = createStreamRedactor(secrets, (_, chunk) => {
    text += chunk;
  });
  let remaining = limit;
  const cancel = () => reader.cancel().catch(() => {});
  signal.addEventListener("abort", cancel, { once: true });
  try {
    while (true) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) {
        redactor.write("body", decoder.decode());
        redactor.flush();
        return { contentType, text, truncated: false };
      }
      redactor.write("body", decoder.decode(value.subarray(0, remaining), { stream: true }));
      if (value.length > remaining) {
        await cancel();
        // A cut can split a UTF-8 character or a secret. Never flush either pending suffix.
        if (redactor.hasPending) text += "[REDACTED]";
        return { contentType, text, truncated: true };
      }
      remaining -= value.length;
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

// Keep the original HTTP authority and TLS identity, but never re-resolve after validation.
function pinnedFetch(url: URL, ip: string, init: RequestInit) {
  const target = new URL(url);
  target.hostname = isIP(ip) === 6 ? "[" + ip + "]" : ip;
  const headers = new Headers(init.headers);
  headers.set("Host", url.host);
  return fetch(target, { ...init, headers, keepalive: false, tls: { serverName: unbracket(url.hostname) } });
}

function clamp(value: unknown, fallback: number, min: number, max: number) {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error("Expected a finite number");
  return Math.max(min, Math.min(max, Math.floor(value)));
}

export function createWebToolsPlugin(deps: WebToolsDeps = {}): VidecyPlugin {
  return {
    name: "web-tools",
    configSchema: [{ key: "timeoutMs", type: "number", label: "请求超时 (ms)", default: 8000, min: 1000, max: 15000 }],
    description: "搜索网络与获取公开网页",
    setup(ctx) {
      const config = ctx.getConfig<WebToolsConfig>();
      const getValues =
        deps.getRedactionValues ?? (() => ctx.getService<SecretsService>("secrets")?.getRedactionValues() ?? []);
      const maxBytes = clamp(config.maxBytes, 200_000, 4096, 1_000_000);
      const defaultTimeout = clamp(config.timeoutMs, 8000, 1000, 15000);
      const userAgent = config.userAgent ?? "Videcy/1.0";
      const endpoint = config.searchEndpoint ?? "https://html.duckduckgo.com/html/";
      for (const search of [false, true]) {
        const key = search ? "query" : "url";
        ctx.registerTool({
          name: search ? "web_search" : "web_fetch",
          description: search ? "Search the public web" : "Read text from a public HTTP(S) URL",
          timeoutMs: 15000,
          parameters: {
            type: "object",
            required: [key],
            properties: {
              timeoutMs: { type: "integer", minimum: 1000, maximum: 15000 },
              ...(search
                ? {
                    query: { type: "string", minLength: 1, maxLength: 400 },
                    limit: { type: "integer", minimum: 1, maximum: 10 },
                  }
                : {
                    url: { type: "string" },
                    raw: { type: "boolean" },
                    maxChars: { type: "integer", minimum: 200, maximum: 50000 },
                  }),
            },
          },
          async execute(args, context) {
            const secrets = new Set(getValues().filter(Boolean));
            function guard(value: string) {
              for (const secret of getValues()) if (secret) secrets.add(secret);
              if (controls.test(value)) throw new Error("Control characters are forbidden");
              const decoded = new URLSearchParams("v=" + value.replaceAll("&", "%26")).get("v")!;
              for (const secret of secrets)
                if (secret && (value.includes(secret) || decoded.includes(secret)))
                  throw new Error("Refusing to send a configured secret");
            }
            async function run(signal: AbortSignal) {
              const value = args[key];
              if (typeof value !== "string" || !value.trim() || (search && value.length > 400))
                throw new Error("Invalid " + key);
              // The OpenAI tool loop may already have masked a credential in the arguments.
              if (value.includes("[REDACTED]")) throw new Error("Refusing to send redacted input");
              guard(value);
              if (args.raw !== undefined && typeof args.raw !== "boolean") throw new Error("Invalid raw");
              const limit = clamp(args.limit, 5, 1, 10);
              const maxChars = clamp(args.maxChars, 12000, 200, 50000);
              let target = value;
              if (search) {
                const policy =
                  deps.getSearchSettings?.() ?? ctx.getService<RuntimeService>("runtime")?.settings?.getWebSearch();
                if (policy && policy.engine !== "duckduckgo") {
                  const { engine, mcpServer, mcpTool, apiKeySecret } = policy;
                  if (engine === "mcp") {
                    const mcp = ctx.getService<import("./mcp-client").McpService>("mcp");
                    if (!mcp || !mcpServer || !mcpTool) throw Error("未配置 MCP 搜索工具");
                    const result = await mcp.callTool(mcpServer, mcpTool, { query: value, limit }, signal);
                    if (result.isError) throw Error(result.text);
                    return { query: value, results: result.text };
                  }
                  const apiKey = ctx.getService<SecretsService>("secrets")?.resolveEnv([apiKeySecret])[apiKeySecret];
                  if (!apiKey) throw Error("搜索密钥未配置");
                  secrets.add(apiKey);
                  const base = {
                    tavily: "https://api.tavily.com/search",
                    brave: "https://api.search.brave.com/res/v1/web/search",
                    serper: "https://google.serper.dev/search",
                  }[engine];
                  const remote = new URL(base);
                  const headers = new Headers({
                    "User-Agent": userAgent,
                    "Content-Type": "application/json",
                    Accept: "application/json",
                  });
                  const init: RequestInit = {
                    headers,
                    method: engine === "brave" ? "GET" : "POST",
                    signal,
                    redirect: "error",
                  };
                  if (engine === "brave") {
                    headers.set("X-Subscription-Token", apiKey);
                    remote.searchParams.set("q", value);
                    remote.searchParams.set("count", String(limit));
                  } else if (engine === "tavily") {
                    headers.set("Authorization", "Bearer " + apiKey);
                    init.body = JSON.stringify({ query: value, max_results: limit });
                  } else {
                    headers.set("X-API-KEY", apiKey);
                    init.body = JSON.stringify({ q: value, num: limit });
                  }
                  guard(remote.href);
                  guard(userAgent);
                  const checked = await validateWebUrl(remote.href, deps);
                  if (!checked.ok) throw Error(checked.error);
                  const response = deps.fetchFn
                    ? await deps.fetchFn(remote.href, init)
                    : await pinnedFetch(remote, checked.resolvedIps[0], init);
                  const page = await readPage(response, maxBytes, signal, secrets);
                  if (!response.ok) throw Error("Search HTTP " + response.status);
                  const data = JSON.parse(page.text);
                  const rawRows =
                    engine === "tavily" ? data?.results : engine === "brave" ? data?.web?.results : data?.organic;
                  const rows = Array.isArray(rawRows) ? rawRows : [];
                  const results = rows.slice(0, limit).map((r: Record<string, string>) => ({
                    title: r.title,
                    url: r.url ?? r.link,
                    snippet: r.snippet ?? r.content ?? r.description,
                  }));
                  return { query: value, count: results.length, results };
                }
                guard(endpoint);
                const request = new URL(endpoint);
                request.searchParams.set("q", value.trim());
                target = request.href;
              }
              for (let hop = 0; ; hop++) {
                guard(target);
                guard(userAgent);
                const canonical = new URL(target);
                guard(canonical.href);
                guard(canonical.hostname);
                const checked = await validateWebUrl(target, deps);
                if (!checked.ok) throw new Error(checked.error);
                signal.throwIfAborted();
                const { url, resolvedIps } = checked;
                guard(url.href);
                guard(userAgent);
                const init: RequestInit = { redirect: "manual", signal, headers: { "User-Agent": userAgent } };
                const response = deps.fetchFn
                  ? await deps.fetchFn(url.href, init)
                  : await pinnedFetch(url, resolvedIps[0], init);
                if (signal.aborted) {
                  await response.body?.cancel().catch(() => {});
                  signal.throwIfAborted();
                }
                if ([301, 302, 303, 307, 308].includes(response.status)) {
                  await response.body?.cancel().catch(() => {});
                  if (hop >= 3) throw new Error("Too many redirects");
                  const location = response.headers.get("location");
                  if (!location) throw new Error("Missing redirect location");
                  guard(location);
                  target = new URL(location, url).href;
                  continue;
                }
                const { text, contentType, truncated } = await readPage(response, maxBytes, signal, secrets);
                if (search) {
                  if (!response.ok) throw new Error("Search HTTP " + response.status);
                  const results = parseDuckDuckGoHtml(text, limit);
                  return { query: value, count: results.length, results };
                }
                const page =
                  !args.raw && /^(text\/html|application\/xhtml\+xml)/i.test(contentType)
                    ? extractTextFromHtml(text)
                    : { text };
                const content = redactText(page.text, secrets);
                return {
                  url: value,
                  finalUrl: url.href,
                  status: response.status,
                  contentType,
                  title: page.title,
                  content: content.slice(0, maxChars),
                  truncated: truncated || content.length > maxChars,
                };
              }
            }
            try {
              const ms = clamp(args.timeoutMs, defaultTimeout, 1000, 15000);
              const signal = AbortSignal.any([context.signal, AbortSignal.timeout(ms)]);
              const aborted = new Promise<never>((_, reject) =>
                signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
              );
              const output = await Promise.race([run(signal), aborted]);
              return { output: redactToolOutput(JSON.stringify(output), [...secrets, ...getValues()]) };
            } catch (error) {
              return {
                isError: true,
                output: redactText(error instanceof Error ? error.message : String(error), [
                  ...secrets,
                  ...getValues(),
                ]),
              };
            }
          },
        });
      }
    },
  };
}

export default createWebToolsPlugin();
