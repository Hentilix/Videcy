import net from "node:net";
import tls from "node:tls";
import http from "node:http";
import { once } from "node:events";
import { Readable } from "node:stream";
import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import { isIPv4, isIP } from "node:net";
import { lookup } from "node:dns/promises";
import { setTimeout as delay } from "node:timers/promises";
import type { NetworkProxySettings, NetworkSettings, SecretsService } from "./types";
import { DEFAULT_NETWORK_SETTINGS, SettingsError } from "./settings-schema";
import { pinnedFetch } from "./web-guard";
import { redactText } from "./redaction";

const portOf = (url: URL) => Number(url.port || (url.protocol === "https:" ? 443 : 80));
const ipNumber = (s: string) => s.split(".").reduce((n, x) => (n << 8) | Number(x), 0);
export function matchesNoProxy(input: URL | string, rules: string) {
  const url =
    typeof input === "string"
      ? new URL(input.includes("://") ? input : "http://" + (input === "::1" ? "[::1]" : input))
      : input;
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "[::1]" ||
    /^127\./.test(host) ||
    /^\[::ffff:7f../.test(host)
  )
    return true;
  return rules
    .toLowerCase()
    .split(/[,\s]+/)
    .some((rule) => {
      if (!rule) return false;
      const port = rule.match(/:(\d+)$/);
      if (port && !isIP(rule)) {
        if (+port[1] !== portOf(url)) return false;
        rule = rule.slice(0, -port[0].length);
      }
      if (rule === "*") return true;
      if (rule.includes("/")) {
        const [base, bits] = rule.split("/");
        return (
          isIPv4(host) &&
          isIPv4(base) &&
          /^\d+$/.test(bits) &&
          +bits <= 32 &&
          (+bits === 0 || (ipNumber(base) ^ ipNumber(host)) >>> (32 - Number(bits)) === 0)
        );
      }
      const suffix = rule.replace(/^\*?\./, "");
      return host === suffix || host.endsWith("." + suffix);
    });
}

export function resolveProxyConfig(
  url: URL,
  p: NetworkProxySettings,
  secrets?: SecretsService,
  override?: string,
  redactions?: Set<string>,
): false | { url: string; headers?: HeadersInit; respectNoProxy: false } {
  if (matchesNoProxy(url, p.noProxy)) return false;
  if (override) return { url: override, respectNoProxy: false };
  if (!p.enabled || p.type === "direct") return false;
  let proxyUrl: string,
    username = p.username,
    password = "";
  if (p.type === "system") {
    const env = process.env;
    if (matchesNoProxy(url, env.no_proxy ?? env.NO_PROXY ?? "")) return false;
    const raw =
      (url.protocol === "https:" && (env.https_proxy || env.HTTPS_PROXY)) || env.http_proxy || env.HTTP_PROXY;
    if (!raw) return false;
    const endpoint = URL.parse(raw);
    if (!endpoint || !/^https?:$/.test(endpoint.protocol)) throw new SettingsError("系统代理无效");
    proxyUrl = endpoint.origin;
    username = decodeURIComponent(endpoint.username);
    password = decodeURIComponent(endpoint.password);
  } else {
    if (!p.host || !p.port) throw new SettingsError("代理地址不完整");
    proxyUrl = p.type + "://" + p.host + ":" + p.port;
    if (p.passwordSecret) {
      if (!secrets) throw new SettingsError("代理密钥不可用");
      password = secrets.resolveEnv([p.passwordSecret])[p.passwordSecret];
    }
  }
  let headers;
  if (username || password) {
    const pair = username + ":" + password;
    const basic = Buffer.from(pair).toString("base64");
    headers = { "Proxy-Authorization": "Basic " + basic };
    for (const value of [password, pair, basic, "Basic " + basic, encodeURIComponent(username) + ":" + encodeURIComponent(password)]) {
      if (!value) continue;
      redactions?.add(value);
      redactions?.add(encodeURIComponent(value));
    }
  }
  return { url: proxyUrl, headers, respectNoProxy: false };
}

// CONNECT uses the address approved by the caller. Neither HTTP nor TLS re-resolves the target.
async function tunnelFetch(
  url: URL, ip: string, proxy: { url: string | URL; headers?: HeadersInit },
  init: RequestInit, signal: AbortSignal, requireReady: () => void, ca?: string,
): Promise<Response> {
  if (!isIP(ip)) throw new SettingsError("无效的代理目标 IP");
  const endpoint = new URL(proxy.url);
  const host = endpoint.hostname.replace(/^\[|\]$/g, "");
  const target = url.hostname.replace(/^\[|\]$/g, "");
  const port = portOf(url);
  const request = new Request(url, init);
  const body = request.body ? Buffer.from(await request.arrayBuffer()) : undefined;
  signal.throwIfAborted();
  requireReady();
  const raw = net.connect({ host, port: portOf(endpoint) });
  let socket: net.Socket = raw;
  const close = () => {
    socket.destroy();
    raw.destroy();
    signal.removeEventListener("abort", close);
  };
  const secure = async (name: string) => {
    const tlsSocket = tls.connect({
      socket, host: name, servername: isIP(name) ? undefined : name,
      ca, rejectUnauthorized: true, ALPNProtocols: ["http/1.1"],
      checkServerIdentity: (_, cert) => tls.checkServerIdentity(name, cert),
    });
    socket = tlsSocket;
    await once(tlsSocket, "secureConnect", { signal });
    if (!tlsSocket.authorized) throw new Error("代理 TLS 证书校验失败");
  };
  signal.addEventListener("abort", close, { once: true });
  try {
    await once(raw, "connect", { signal });
    if (endpoint.protocol === "https:") await secure(host);
    requireReady();
    const headers = new Headers(proxy.headers);
    headers.set("Host", url.hostname + ":" + port);
    headers.set("Connection", "keep-alive");
    const connect = http.request({
      method: "CONNECT", path: (isIP(ip) === 6 ? "[" + ip + "]" : ip) + ":" + port,
      headers: Object.fromEntries(headers), createConnection: () => socket, signal,
    });
    const connected = once(connect, "connect", { signal });
    connect.end();
    const [reply, , head] = await connected;
    if (reply.statusCode === 407) {
      close();
      return new Response(null, { status: 407 });
    }
    if (reply.statusCode !== 200 || head.length) throw new Error("代理隧道连接失败");
    await secure(target);
    requireReady();
    const outgoing = new Headers(request.headers);
    outgoing.set("Host", url.host);
    outgoing.set("Connection", "close");
    outgoing.set("Accept-Encoding", "identity");
    outgoing.delete("transfer-encoding");
    outgoing.delete("content-length");
    if (body) outgoing.set("content-length", String(body.length));
    const req = http.request({
      method: request.method, path: url.pathname + url.search, headers: Object.fromEntries(outgoing),
      createConnection: () => socket, signal,
    });
    const responded = once(req, "response", { signal });
    req.end(body);
    const [response] = await responded as [http.IncomingMessage];
    response.once("close", close);
    const status = response.statusCode!;
    const noBody = request.method === "HEAD" || [204, 205, 304].includes(status);
    if (noBody) response.resume();
    return new Response(noBody ? null : Readable.toWeb(response) as unknown as ReadableStream<Uint8Array>, {
      status, headers: response.headers as HeadersInit,
    });
  } catch (error) {
    close();
    throw error;
  }
}

export type GuardedFetch = ReturnType<typeof createGuardedFetch>;
export function createGuardedFetch(
  opts: {
    settings?: () => NetworkSettings;
    secrets?: SecretsService;
    dataDir?: string;
    fetchFn?: (url: string, init: BunFetchRequestInit) => Promise<Response>;
  } = {},
) {
  let ca: { path: string; mtime: number; pem: string } | undefined;
  const ready = () => opts.secrets?.isReady?.() !== false;
  const requireReady = () => {
    if (!ready()) throw new SettingsError("请先修复或解锁密钥", 409);
  };
  return async (
    input: string | URL,
    init: RequestInit = {},
    policy: { ip?: string; proxyUrl?: string; llm?: boolean; redactions?: Set<string>; providerHeaders?: Record<string, string> } = {},
  ) => {
    requireReady();
    const settings = opts.settings?.() ?? DEFAULT_NETWORK_SETTINGS;
    const url = new URL(input);
    const values = new Set(opts.secrets?.getRedactionValues());
    const proxy = resolveProxyConfig(url, settings.proxy, opts.secrets, policy.proxyUrl, values);
    for (const value of values) policy.redactions?.add(value);
    const headers = new Headers(init.headers);
    const authorized = new Headers(policy.providerHeaders);
    if (settings.customUserAgent) headers.set("User-Agent", settings.customUserAgent);
    headers.delete("Proxy-Authorization");
    const path = settings.caCertPath;
    if (path) {
      const mtime = statSync(path).mtimeMs;
      if (ca?.path !== path || ca.mtime !== mtime) ca = { path, mtime, pem: readFileSync(path, "utf8") };
    }
    const method = init.method ?? "GET";
    const retries = policy.llm || !/^(GET|HEAD)$/i.test(method) ? 0 : settings.retryAttempts;
    for (let attempt = 0; ; attempt++) {
      const ts = Date.now();
      // Only the LLM deadline stops at the response headers. Body reads use the SSE idle deadline.
      const first = policy.llm ? new AbortController() : undefined;
      const timer = first
        ? setTimeout(() => first.abort(new DOMException("请求超时", "TimeoutError")), settings.llmTimeoutMs)
        : undefined;
      const timeout = first?.signal ?? AbortSignal.timeout(settings.timeoutMs);
      const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
      let status = 0,
        error: string | undefined;
      try {
        signal.throwIfAborted();
        const outgoing = new Headers(headers);
        const options: BunFetchRequestInit = {
          redirect: "error",
          ...init,
          headers: outgoing,
          proxy,
          signal,
          ...(path && { tls: { ca: ca!.pem } }),
        };
        let ip = policy.ip;
        if (!ip && settings.preferIpv4 && !proxy && !isIP(url.hostname.replace(/^\[|\]$/g, ""))) {
          const records = await lookup(url.hostname, { all: true });
          ip = (records.find((r) => r.family === 4) ?? records[0]).address;
        }
        signal.throwIfAborted();
        requireReady();
        if (attempt || settings.preferIpv4)
          for (const value of opts.secrets?.getRedactionValues() ?? []) values.add(value);
        // Preserve intentional authentication headers, never forward secrets in arbitrary metadata.
        for (const [name, value] of headers) {
          if (name !== "user-agent" && (authorized.get(name) === value ||
              /^(authorization|api-key|x-api-key|x-subscription-token)$/i.test(name))) continue;
          if (redactText(value, values) !== value) outgoing.delete(name);
        }
        const response = ip && proxy && url.protocol === "https:" && !opts.fetchFn
          ? await tunnelFetch(url, ip, proxy, options, signal, requireReady, path ? ca!.pem : undefined)
          : ip && (proxy || !opts.fetchFn)
          ? await pinnedFetch(url, ip, options, opts.fetchFn)
          : await (opts.fetchFn ?? fetch)(url.href, options);
        status = response.status;
        if (status === 407) {
          await response.body?.cancel();
          throw new SettingsError("HTTP 407 代理认证失败");
        }
        if (attempt >= retries || ![500, 502, 503, 504].includes(status)) return response;
        await response.body?.cancel();
      } catch (e) {
        error = timeout.aborted ? "timeout" : init.signal?.aborted ? "abort" : "transport";
        if (init.signal?.aborted) throw init.signal.reason;
        if (e instanceof SettingsError && e.status === 409) throw e;
        if (status === 407 && e instanceof SettingsError) throw e;
        if (attempt >= retries || timeout.aborted) {
          if (timeout.aborted) throw timeout.reason;
          if (proxy) throw new Error("代理连接失败");
          throw e;
        }
      } finally {
        clearTimeout(timer);
        if (settings.requestLog && opts.dataDir && ready()) {
          const dir = join(opts.dataDir, "logs"),
            file = join(dir, "network-requests.log");
          for (const value of opts.secrets?.getRedactionValues() ?? []) values.add(value);
          const originAndPath = redactText(url.origin + url.pathname, [
            ...values,
            ...Array.from(values, encodeURIComponent),
          ]).replace(/sk-[\w-]+/gi, "[REDACTED]");
          try {
            mkdirSync(dir, { recursive: true });
            if ((statSync(file, { throwIfNoEntry: false })?.size ?? 0) > 5 * 1024 * 1024)
              renameSync(file, file + ".1");
            appendFileSync(
              file,
              JSON.stringify({
                ts,
                method,
                originAndPath,
                status,
                durationMs: Date.now() - ts,
                proxied: !!proxy,
                attempt,
                error,
              }) + "\n",
              { mode: 0o600 },
            );
          } catch (io) {
            if (!(io instanceof Error) || !("code" in io) || !("syscall" in io)) throw io;
            console.warn("网络请求日志写入失败", io.code);
          }
        }
      }
      await delay(150 * 2 ** attempt, undefined, { signal: init.signal ?? undefined });
    }
  };
}

export async function testProxyConnectivity(
  target: unknown,
  settings: NetworkSettings,
  secrets: SecretsService,
  port: number | undefined,
  dataDir: string,
) {
  const url = typeof target === "string" && URL.parse(target);
  if (
    !url ||
    !/^https?:$/.test(url.protocol) ||
    url.username ||
    url.password ||
    (matchesNoProxy(url, "") &&
      [port, Number(process.env.PORT || process.env.VIDECY_PORT || 3840)].includes(portOf(url)))
  )
    throw new SettingsError("无效目标或 Videcy 自身端口");
  const ts = Date.now();
  let proxyUsed = false;
  try {
    proxyUsed = !!resolveProxyConfig(url, settings.proxy, secrets);
    const response = await createGuardedFetch({ settings: () => settings, secrets, dataDir })(url, {
      redirect: "error",
    });
    await response.body?.cancel();
    return { ok: response.ok, status: response.status, latencyMs: Date.now() - ts, proxyUsed };
  } catch (e) {
    if (e instanceof SettingsError) throw e;
    return { ok: false, latencyMs: Date.now() - ts, proxyUsed, error: "连接失败，请检查代理或目标地址" };
  }
}
