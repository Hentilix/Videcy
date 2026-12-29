import { readdirSync, readFileSync, writeSync } from "node:fs";
import { resolve } from "node:path";
import {lookup} from "node:dns/promises";
import {isIP} from "node:net";
import type { SecretsService,Disposable, VidecyPlugin } from "../src/core/types";

const isWindows = process.platform === "win32";

async function writeStdinFrame(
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

function terminateWindowsProcessTree(pid: number, force = false): boolean {
  if (!isWindows || !Number.isInteger(pid) || pid <= 0) return false;
  const args = ["taskkill", "/PID", String(pid), "/T"];
  if (force) args.push("/F");
  return Bun.spawnSync(args, { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
}

export interface McpServerConfig {
  command?: string;
  url?: string;
  headers?:Record<string,string>;
  enabled?:boolean;
  secretKeys?:string[];
  type?:"stdio"|"http"|"sse"|"streamable-http";
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  autoConnect?: boolean;
}

export interface McpConfig {
  servers?: Record<string, McpServerConfig>;
}

export interface McpServerSummary {
  name: string;
  command: string;
  args: string[];
  cwd?: string;
  timeoutMs: number;
  connected: boolean;
  enabled:boolean;
  lastError?:string;
  tools:McpToolInfo[];
}

export interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface McpContentBlock {
  type: string;
  text?: string;
  mimeType?: string;
  data?: string;
  uri?: string;
  resource?: { uri?: string; text?: string; mimeType?: string };
  [key: string]: unknown;
}

export interface McpToolCallResult {
  content: McpContentBlock[];
  isError: boolean;
  text: string;
}

export interface McpService {
  toolServer?(tool:string):string|undefined;
  listServers(): McpServerSummary[];
  listTools(serverName: string): Promise<McpToolInfo[]>;
  callTool(serverName: string, toolName: string, args?: Record<string, unknown>, signal?: AbortSignal): Promise<McpToolCallResult>;
  close?(): Promise<void>;
}

type JsonObject = Record<string, unknown>;
type Server = McpServerConfig & { args: string[]; timeoutMs: number };

function plainObject(value: unknown): value is JsonObject {
  if (value === null || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === null || proto === Object.prototype;
}

function validPath(value: unknown) {
  return typeof value === "string" && value.trim() && !value.includes("\0");
}

function validTransport(cfg: JsonObject) {
  if (cfg.url === undefined) return (cfg.type === undefined || cfg.type === "stdio") && validPath(cfg.command);
  if (typeof cfg.url !== "string" || cfg.command !== undefined || !validPath(cfg.url) || !URL.canParse(cfg.url))
    return false;
  const url = new URL(cfg.url);
  return (
    (cfg.type === undefined || ["http", "sse", "streamable-http"].includes(String(cfg.type))) &&
    ["https:", "http:"].includes(url.protocol) &&
    !url.username &&
    !url.password
  );
}
function parseMcpConfig({ servers = {} }: McpConfig) {
  const valid = new Map<string, Server>();
  const invalidServers: string[] = [];
  if (!plainObject(servers)) {
    invalidServers.push("Invalid servers: expected an object");
  } else {
    for (const [name, cfg] of Object.entries(servers)) {
      if (
        !name ||
        /\s/.test(name) ||
        !plainObject(cfg) ||
        !validTransport(cfg) ||
        (cfg.enabled !== undefined && typeof cfg.enabled !== "boolean") ||
        (cfg.secretKeys !== undefined &&
          (!Array.isArray(cfg.secretKeys) ||
            !cfg.secretKeys.every((v) => typeof v === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(v)))) ||
        (cfg.headers !== undefined &&
          (!plainObject(cfg.headers) ||
            Object.entries(cfg.headers).some(
              ([k, v]) => typeof v !== "string" || /^(host|content-length|transfer-encoding|connection)$/i.test(k),
            ))) ||
        (cfg.args !== undefined && (!Array.isArray(cfg.args) || !cfg.args.every((arg) => typeof arg === "string"))) ||
        (cfg.cwd !== undefined && !validPath(cfg.cwd)) ||
        (cfg.env !== undefined &&
          (!plainObject(cfg.env) || !Object.values(cfg.env).every((v) => typeof v === "string"))) ||
        (cfg.timeoutMs !== undefined &&
          (typeof cfg.timeoutMs !== "number" || !Number.isFinite(cfg.timeoutMs) || cfg.timeoutMs <= 0)) ||
        (cfg.autoConnect !== undefined && typeof cfg.autoConnect !== "boolean")
      ) {
        invalidServers.push(`Invalid MCP server: ${JSON.stringify(name)}`);
        continue;
      }
      valid.set(name, { ...cfg, args: cfg.args ?? [], timeoutMs: cfg.timeoutMs ?? 10000 });
    }
  }
  return { servers: valid, invalidServers };
}
function blockText(block: McpContentBlock): string {
  if (block.type === "text" && typeof block.text === "string") return block.text;
  if (block.type === "resource" && block.resource) {
    return block.resource.text ?? `[resource: ${block.resource.uri}]`;
  }
  if (block.type === "image" || block.type === "audio") return `[${block.type}: ${block.mimeType}]`;
  return JSON.stringify(block);
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export function mcpBridgeToolName(serverName: string, toolName: string, usedNames?: Set<string>): string {
  const safeServer = serverName.replace(/[^a-zA-Z0-9_-]/g, "_");
  const safeTool = toolName.replace(/[^a-zA-Z0-9_-]/g, "_");
  const base = `mcp__${safeServer}__${safeTool}`;
  if (base.length <= 64 && !usedNames?.has(base)) {
    return base;
  }
  const hash = (Number(Bun.hash(`${serverName}\0${toolName}`)) >>> 0).toString(16).padStart(8, "0");
  return `${base.slice(0, 55)}_${hash}`;
}

type ResolveHostFn=(host:string)=>Promise<string[]>;
type HttpDeps={resolveHost?:ResolveHostFn;fetchFn?:(url:string,init:RequestInit)=>Promise<Response>};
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

// Keep the original HTTP authority and TLS identity, but never re-resolve after validation.
function pinnedFetch(url: URL, ip: string, init: RequestInit) {
  const target = new URL(url);
  target.hostname = isIP(ip) === 6 ? "[" + ip + "]" : ip;
  const headers = new Headers(init.headers);
  headers.set("Host", url.host);
  return fetch(target, { ...init, headers, keepalive: false, tls: { serverName: unbracket(url.hostname) } });
}

export function parseMcpServersImportJson(source: string) {
  const obj = JSON.parse(source);
  if (!plainObject(obj?.mcpServers)) throw Error("需要 mcpServers 对象");
  const { invalidServers } = parseMcpConfig({ servers: obj.mcpServers });
  if (invalidServers.length) throw Error("无效的 MCP 服务器配置");
  for (const server of Object.values(obj.mcpServers) as McpServerConfig[]) {
    if (server.url && isBlockedHostname(new URL(server.url).hostname)) throw Error("不允许内网地址");
  }
  return obj.mcpServers as Record<string, McpServerConfig>;
}
// DNS and shared handshakes can outlive an individual caller.
async function waitForRpc<T>(task: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return task;
  const aborted = Promise.withResolvers<never>();
  const stop = () => aborted.reject(signal.reason);
  if (signal.aborted) stop();
  else signal.addEventListener("abort", stop, { once: true });
  try {
    return await Promise.race([task, aborted.promise]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

class McpHttpConnection {
  readonly connecting: Promise<void>;
  connected = false;
  supportsResources = false;
  private abort = new AbortController();
  private session?: string;
  private id = 0;
  constructor(
    private cfg: Server,
    private deps: HttpDeps,
    private onClose: (done: Promise<void>) => void,
  ) {
    this.connecting = this.initialize();
  }
  private async initialize() {
    try {
      const hello = await this.rpc("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "videcy", version: "0.1.0" },
      });
      this.supportsResources = plainObject(hello.capabilities) && !!hello.capabilities.resources;
      await this.rpc("notifications/initialized", {});
      this.abort.signal.throwIfAborted();
      this.connected = true;
    } catch (e) {
      this.close(e);
      throw e;
    }
  }
  close(reason: unknown) {
    if (this.abort.signal.aborted) return;
    this.connected = false;
    this.abort.abort(reason);
    this.onClose(Promise.resolve());
  }
  async rpc(method: string, params: JsonObject, caller?: AbortSignal): Promise<JsonObject> {
    const signals = [this.abort.signal, AbortSignal.timeout(Math.min(2147483647, this.cfg.timeoutMs))];
    if (caller) signals.push(caller);
    const signal = AbortSignal.any(signals);
    signal.throwIfAborted();
    const checked = await waitForRpc(validateWebUrl(this.cfg.url!, this.deps), signal);
    if (!checked.ok) throw Error(checked.error);
    signal.throwIfAborted();
    const headers = new Headers(this.cfg.headers);
    headers.set("Content-Type", "application/json");
    headers.set("Accept", "application/json, text/event-stream");
    if (this.session) headers.set("Mcp-Session-Id", this.session);
    const id = method.startsWith("notifications/") ? undefined : ++this.id;
    const init: RequestInit = {
      signal,
      method: "POST",
      headers,
      redirect: "error",
      body: JSON.stringify({ jsonrpc: "2.0", method, id, params }),
    };
    const res = await waitForRpc(this.deps.fetchFn
      ? this.deps.fetchFn(checked.url.href, init)
      : pinnedFetch(checked.url, checked.resolvedIps[0], init), signal);
    if (!res.ok || res.redirected) {
      const failure = new Error("MCP HTTP " + res.status);
      if (res.status === 404) this.close(failure);
      await res.body?.cancel();
      throw failure;
    }
    if (method === "initialize") this.session = res.headers.get("Mcp-Session-Id") ?? undefined;
    if (!id) {
      await res.body?.cancel();
      return {};
    }
    const reader = res.body?.getReader();
    if (!reader) throw Error("Empty MCP response");
    const eventStream = res.headers.get("content-type")?.includes("text/event-stream");
    const decoder = new TextDecoder();
    let buf = "",
      bytes = 0;
    const stop = () => void reader.cancel();
    signal.addEventListener("abort", stop, { once: true });
    try {
      for (;;) {
        signal.throwIfAborted();
        const { done, value } = await reader.read();
        signal.throwIfAborted();
        bytes += value?.length ?? 0;
        if (bytes > 4194304) throw Error("MCP response too large");
        buf += decoder.decode(value, { stream: !done });
        const frames = eventStream ? buf.split(/\r?\n\r?\n/) : [buf];
        buf = done ? "" : frames.pop()!;
        for (const frame of frames) {
          const json = eventStream
            ? frame
                .split(/\r?\n/)
                .filter((v) => v.startsWith("data:"))
                .map((v) => v.slice(5))
                .join("\n")
            : frame;
          if (!json.trim()) continue;
          let obj;
          try {
            obj = JSON.parse(json);
          } catch (e) {
            if (e instanceof SyntaxError) throw Error("Invalid MCP JSON");
            throw e;
          }
          if (obj?.id !== id) continue;
          if (obj.error || !plainObject(obj.result)) throw Error("MCP request failed: " + method);
          return obj.result;
        }
        if (done) throw Error("Missing MCP response");
      }
    } finally {
      signal.removeEventListener("abort", stop);
      await reader.cancel();
    }
  }
}
function baseEnv() {
  const keys = [
    "PATH",
    "HOME",
    "USER",
    "LANG",
    "TMPDIR",
    "TEMP",
    "TMP",
    "USERPROFILE",
    "SystemRoot",
    "WINDIR",
    "PATHEXT",
    "ComSpec",
  ];
  return Object.fromEntries(keys.filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
}
export function createMcpClientPlugin(deps: HttpDeps = {}): VidecyPlugin {
  return {
  configSchema: [{ key: "autoConnect", label: "默认自动连接", type: "boolean", default: false }],
  name: "user:mcp-client",
  description: "管理 Stdio 与 Streamable HTTP / SSE MCP 服务器。",
  setup(ctx) {
    const { servers, invalidServers } = parseMcpConfig(ctx.getConfig<McpConfig>());
    const pool = new Map<string, McpStdioConnection | McpHttpConnection>();
    const errors = new Map<string, string>();
    const catalog = new Map<string, McpToolInfo[]>();
    const secrets = ctx.kernel.getService<SecretsService>("secrets");
    const SENSITIVE_WORDS = new Set(["authorization", "auth", "apikey", "key", "token", "secret", "password", "passwd", "cookie", "session", "credential", "credentials", "signature", "sig", "bearer"]);
    const SENSITIVE_SUFFIXES = ["token", "secret", "key", "password", "passwd", "credential", "credentials", "cookie", "signature", "auth"];
    function isSensitiveKeyName(name: string): boolean {
      const words = name.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
      return words.some((w) => SENSITIVE_WORDS.has(w) || SENSITIVE_SUFFIXES.some((s) => w.endsWith(s)));
    }
    const credentials = [...servers.values()].flatMap((s) =>
      [...Object.entries(s.headers ?? {}), ...Object.entries(s.env ?? {})]
        .filter(([name]) => isSensitiveKeyName(name))
        .map(([, value]) => value.trim()),
    );
    const configuredValues = [...servers.values()].flatMap((s) => [
      ...Object.values(s.headers ?? {}).flatMap((value) => [value, value.replace(/^Bearer\s+/i, "")]),
      ...Object.entries(s.env ?? {}).flatMap(([name, value]) =>
        [value, value.replace(/^Bearer\s+/i, "")].filter((v) => v.length >= 6 || isSensitiveKeyName(name)),
      ),
    ]);
    function safe(text: string) {
      const values = new Set(configuredValues);
      for (const value of secrets?.getRedactionValues() ?? []) {
        values.add(value);
        values.add(value.replace(/^Bearer\s+/i, ""));
      }
      for (const key of [...values].sort((a, b) => b.length - a.length))
        if (key) text = text.replaceAll(key, "[REDACTED]");
      return text;
    }
    const owners = new Map<string, string>();
    const bridgedTools = new Map<string, Disposable[]>();
    const closing = new Set<Promise<void>>();
    let disposed = false;

    function sanitize<T>(value: T, redactKeys = false): T {
      return JSON.parse(JSON.stringify(value, (_, v) => {
        if (typeof v === "string") return safe(v);
        if (redactKeys && plainObject(v))
          return Object.fromEntries(Object.entries(v).map(([k, item]) => [safe(k), item]));
        return v;
      }));
    }
    function redactSchema(schema: unknown) {
      if (Array.isArray(schema)) return schema.forEach(redactSchema);
      if (!plainObject(schema)) return;
      for (const [key, value] of Object.entries(schema)) {
        if ([
          "type", "required", "dependentRequired", "$schema", "$id", "$ref", "$anchor",
          "$dynamicRef", "$dynamicAnchor", "$recursiveRef", "$recursiveAnchor",
        ].includes(key)) continue;
        if (["properties", "patternProperties", "definitions", "$defs", "dependentSchemas", "dependencies"].includes(key)) {
          // A property named "description" is itself a schema, not an annotation.
          if (plainObject(value)) Object.values(value).forEach(redactSchema);
        } else if ([
          "allOf", "anyOf", "oneOf", "not", "if", "then", "else", "items", "prefixItems", "additionalItems",
          "contains", "propertyNames", "additionalProperties", "unevaluatedItems", "unevaluatedProperties", "contentSchema",
        ].includes(key)) {
          redactSchema(value);
        } else {
          // Data inside enum, const and examples can itself contain keys named type or required.
          schema[key] = sanitize(value, true);
        }
      }
    }
    function safeError(error: unknown): never {
      const detail = safe(message(error));
      if (detail === message(error)) throw error;
      throw new Error(detail);
    }
    function checkActive() {
      if (disposed) throw new Error("MCP client disposed");
    }
    function clearServerTools(serverName: string) {
      for(const [name,owner] of owners)if(owner===serverName)owners.delete(name);
      catalog.delete(serverName);
      const handles = bridgedTools.get(serverName);
      if (!handles) return;
      bridgedTools.delete(serverName);
      for (const dispose of handles) {
        try {
          void dispose();
        } catch {
          // Ignore individual tool cleanup errors
        }
      }
    }

    function syncServerTools(serverName: string, tools: McpToolInfo[]) {
      if (disposed) return;
      clearServerTools(serverName);
      catalog.set(serverName,tools);
      const handles: Disposable[] = [];
      const usedNames = new Set<string>(ctx.kernel.listTools().map((t) => t.name));
      for (const tool of tools) {
        const bridgedName = mcpBridgeToolName(serverName, tool.name, usedNames);
        usedNames.add(bridgedName);
        const parameters =
          tool.inputSchema && plainObject(tool.inputSchema) && tool.inputSchema.type === "object"
            ? tool.inputSchema
            : { type: "object", properties: {} };
        const description = tool.description?.trim()
          ? `[MCP:${serverName}] ${tool.description.trim()}`
          : `MCP tool ${tool.name} on server ${serverName}`;
        try {
          const dispose = ctx.registerTool({
            name: bridgedName,
            description,
            parameters,
            async execute(args, execCtx) {
              if (execCtx.signal.aborted) {
                return { output: `Tool "${bridgedName}" aborted`, isError: true };
              }
              const res = await service.callTool(serverName, tool.name, args, execCtx.signal);
              return {
                output: res.text || "(empty result)",
                isError: res.isError,
              };
            },
          });
          owners.set(bridgedName,serverName);
          handles.push(dispose);
        } catch {
          // Skip conflicting or invalid tool names without blocking sibling MCP tools
        }
      }
      if (handles.length) {
        bridgedTools.set(serverName, handles);
      }
    }

    async function connect(name: string, signal?: AbortSignal) {
      signal?.throwIfAborted();
      checkActive();
      const cfg = servers.get(name);
      if (!cfg) throw new Error(`Unknown MCP server: ${name}`);
      if (ctx.kernel.getService<import("../src/core/types").RuntimeService>("runtime")?.allowsMcp?.(name) === false)
        throw Error("MCP server not allowed");
      if (cfg.enabled === false) throw Error("MCP server disabled");
      let connection = pool.get(name);
      if (!connection) {
        const closed = (cleanup: Promise<void>) => {
          pool.delete(name);
          clearServerTools(name);
          closing.add(cleanup);
          void cleanup.then(
            () => closing.delete(cleanup),
            (error) => {
              closing.delete(cleanup);
              console.error("MCP cleanup failed", name, error);
            },
          );
        };
        if (cfg.secretKeys?.length && !secrets) throw Error("Secrets service unavailable");
        const env = secrets?.resolveEnv(cfg.secretKeys ?? []);
        connection = cfg.url
          ? new McpHttpConnection(cfg, deps, closed)
          : new McpStdioConnection({ ...cfg, env: { ...cfg.env, ...env } }, closed);
        pool.set(name, connection);
      }
      await waitForRpc(connection.connecting, signal).catch(safeError);
      return connection;
    }
    async function disposeAll() {
      disposed = true;
      for (const name of [...bridgedTools.keys()]) clearServerTools(name);
      for (const connection of pool.values()) connection.close(new Error("MCP client disposed"));
      await Promise.all(closing);
    }

    const service: McpService = {
      close: disposeAll,
      toolServer: (tool) => owners.get(tool),
      listServers() {
        checkActive();
        return Array.from(servers, ([name, { command, args, cwd, timeoutMs }]) => ({
          name,
          command: safe(command ?? ""),
          args: args.map(safe),
          cwd: cwd && safe(cwd),
          timeoutMs,
          enabled: servers.get(name)!.enabled !== false,
          lastError: errors.get(name),
          tools: catalog.get(name) ?? [],
          connected: pool.get(name)?.connected === true,
        }));
      },
      async listTools(name) {
        const connection = await connect(name);
        const tools: McpToolInfo[] = [];
        let cursor: string | undefined;
        for (let page = 0; page < 20; page++) {
          const result = await connection.rpc("tools/list", cursor ? { cursor } : {}).catch(safeError);
          if (!Array.isArray(result.tools)) throw new Error("Invalid MCP tools/list result");
          for (const tool of result.tools) {
            if (!plainObject(tool) || typeof tool.name !== "string" || !tool.name.trim()) continue;
            const info: McpToolInfo = { name: tool.name };
            if (typeof tool.description === "string") info.description = safe(tool.description);
            if (plainObject(tool.inputSchema)) {
              redactSchema(tool.inputSchema);
              info.inputSchema = tool.inputSchema;
            }
            tools.push(info);
          }
          if (result.nextCursor !== undefined && typeof result.nextCursor !== "string")
            throw new Error("Invalid MCP nextCursor");
          if (!result.nextCursor) {
            // Reject residual credentials in identifiers and references without rewriting their targets.
            const sensitiveSecrets = [...credentials, ...(secrets?.getRedactionValues() ?? [])]
              .flatMap((v) => [v, v.replace(/^Bearer\s+/i, "")])
              .filter(Boolean);
            function containsCredential(value: unknown): boolean {
              if (typeof value === "string") return sensitiveSecrets.some((s) => value.includes(s));
              if (Array.isArray(value)) return value.some(containsCredential);
              return plainObject(value) &&
                Object.entries(value).some(([k, v]) => containsCredential(k) || containsCredential(v));
            }
            const accepted = tools.filter((t) => !containsCredential(t.name) && !containsCredential(t.inputSchema));
            if (pool.get(name) === connection && connection.connected) {
              syncServerTools(name, accepted);
            }
            return accepted;
          }
          cursor = result.nextCursor;
        }
        throw new Error("MCP tools/list exceeded 20 pages");
      },
      async callTool(name, toolName, args = {}, signal) {
        if (!plainObject(args)) throw new Error("MCP 参数必须是 JSON 对象");
        const connection = await connect(name, signal);
        const result = await connection.rpc("tools/call", { name: toolName, arguments: args }, signal).catch(safeError);
        const { content } = result;
        if (!Array.isArray(content) || !content.every((block) => plainObject(block) && typeof block.type === "string")) {
          throw new Error("Invalid MCP tools/call content");
        }
        return sanitize({ content, isError: result.isError === true, text: content.map(blockText).join("\n") });
      },
    };
    ctx.provideService("mcp", service);
    for (const action of ["servers", "connect", "disconnect", "tools", "import-preview"]) {
      const method = action === "servers" || action === "tools" ? "GET" : "POST";
      ctx.registerRoute({
        method,
        path: "/" + action,
        async handler({ req, url }) {
          let name = "";
          try {
            const body = method === "GET" ? Object.fromEntries(url.searchParams) : await req.json();
            if (action === "import-preview") {
              const parsed = parseMcpServersImportJson(typeof body.json === "string" ? body.json : JSON.stringify(body));
              return Response.json({ names: Object.keys(parsed) });
            }
            if (action === "servers")
              return Response.json({
                servers: service.listServers(),
                templates: {
                  filesystem: { command: "mcp-server-filesystem", args: ["."] },
                  http: { url: "https://example.org/mcp" },
                },
              });
            name = body.name;
            if (!servers.has(name)) throw Error("Unknown MCP server");
            if (action === "disconnect") {
              pool.get(name)?.close(Error("Disconnected"));
              await Promise.all(closing);
              return Response.json({ ok: true });
            }
            const tools = await service.listTools(name);
            errors.delete(name);
            const connection=pool.get(name);
            const resources=action==="tools"&&connection?.supportsResources?await connection.rpc("resources/list",{}):undefined;
            return Response.json({ tools, resources: sanitize(resources?.resources ?? []) });
          } catch (error) {
            const detail =
              error instanceof SyntaxError || action === "import-preview" ? "无效的 MCP 配置" : safe(message(error));
            if (servers.has(name)) errors.set(name, detail);
            return Response.json({ error: detail }, { status: 400 });
          }
        },
      });
    }

    // Exceptions escaping a command would let the kernel fall through to the model.
    ctx.registerCommand({
      name: "mcp",
      description: "列出 MCP 服务器或指定服务器的工具",
      async run(args) {
        try {
          const name = args.trim();
          if (/\s/.test(name)) return "用法：/mcp [server]";
          if (!name) {
            const lines = service.listServers().map(s => `- **${s.name}** · ${s.connected ? "connected" : "idle"}`);
            if (!lines.length) lines.push('未配置 MCP 服务器。请在 user:mcp-client 配置中设置 {"servers":{"local":{"command":"..."}}}。');
            return [...lines, ...invalidServers].join("\n");
          }
          const tools = await service.listTools(name);
          return [`### MCP · ${name}`, ...tools.map(t => `- **${t.name}**${t.description ? " — " + t.description : ""}`)].join("\n");
        } catch (error) {
          return "[MCP Error] " + safe(message(error));
        }
      },
    });
    const rawCallPrompts = new Map<string, string>();
    // Let slash-commands own the reply while preserving the original JSON string.
    ctx.onBeforeRun(({ request }) => {
      const match = /^\/mcp-call(?:\s+([\s\S]*))?$/i.exec(request.prompt.trim());
      if (match) rawCallPrompts.set(request.sessionId, match[1] ?? "");
    }, 5);
    ctx.onAfterRun(({ request }) => {
      rawCallPrompts.delete(request.sessionId);
    });
    async function runCall(args: string, { sessionId }: { sessionId: string }) {
      try {
        const raw = rawCallPrompts.get(sessionId);
        // A direct /api/commands request can arrive while a run is between hooks.
        if (raw !== undefined && raw.replace(/\s+/g, " ") === args) {
          rawCallPrompts.delete(sessionId);
          args = raw;
        }
        const match = /^(\S+)(?:\s+(\S+)(?:\s+([\s\S]+))?)?$/.exec(args.trim());
        if (!match?.[2]) return "用法：/mcp-call <server> <tool> [json-args]";
        const params = match[3] ? JSON.parse(match[3]) : {};
        const result = await service.callTool(match[1], match[2], params);
        const text = result.text.trim() ? result.text : "(empty result)";
        return result.isError ? "[MCP Error] " + text : text;
      } catch (error) {
        return "[MCP Error] " + (error instanceof SyntaxError ? "Invalid JSON: " : "") + safe(message(error));
      }
    }
    ctx.registerCommand({ name: "mcp-call", description: "调用 MCP 工具，参数为 JSON 对象", run: runCall });
    if (servers.size) {
      ctx.registerWidget({
        id: "mcp-servers", title: "MCP Servers", slot: "sidebar",
        render() {
          const list = service.listServers();
          return {
            badge: `${list.filter(s => s.connected).length}/${list.length}`,
            kv: list.map(s => ({ label: s.name, value: s.connected ? "connected" : "idle" })),
            actions: [{ label: "MCP 列表", command: "mcp" }],
          };
        },
      });
    }
    ctx.effect(() => () => disposeAll());
    for (const [serverName, cfg] of servers) {
      if (cfg.enabled !== false && (cfg.autoConnect ?? ctx.getConfig<{ autoConnect?: boolean }>().autoConnect)) {
        void service.listTools(serverName).catch((e) => errors.set(serverName, safe(message(e))));
      }
    }
  },
  };
}
export default createMcpClientPlugin();

function signal(pid: number, sig: NodeJS.Signals | 0) {
  try {
    return process.kill(pid, sig);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

function processStart(pid: number) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // Field 22 (starttime) distinguishes a recorded child from a reused PID.
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ", 20)[19];
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ESRCH") return undefined;
    throw error;
  }
}

function collectDescendants(pid: number, connId: string, children: Set<number>) {
  if (isWindows) return;
  const tree = new Map<number, number[]>();
  function record(child: number, parent: number) {
    const siblings = tree.get(parent) ?? [];
    siblings.push(child);
    tree.set(parent, siblings);
  }
  if (process.platform !== "linux") {
    const ps = Bun.spawnSync(["ps", "-A", "-o", "pid=,ppid="]);
    if (ps.exitCode !== 0) throw new Error(ps.stderr.toString() || "MCP process enumeration failed");
    for (const line of ps.stdout.toString().trim().split("\n")) {
      const [child, parent] = line.trim().split(/\s+/).map(Number);
      record(child, parent);
    }
  } else {
    // PPIDs include children with a fresh environment. The marker survives reparenting.
    const marker = Buffer.from(`VIDECY_MCP_CONN_ID=${connId}\0`);
    for (const entry of readdirSync("/proc")) {
      if (!/^\d+$/.test(entry) || Number(entry) === pid) continue;
      try {
        const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
        // The parenthesized command name can contain spaces and closing parentheses.
        const parent = stat.slice(stat.lastIndexOf(")") + 2).split(" ", 2)[1];
        record(Number(entry), Number(parent));
        const env = readFileSync(`/proc/${entry}/environ`);
        const offset = env.indexOf(marker);
        if (offset === 0 || (offset > 0 && env[offset - 1] === 0)) children.add(Number(entry));
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "ESRCH" && code !== "EACCES" && code !== "EPERM") throw error;
      }
    }
  }
  // Set iteration also visits newly discovered descendants, including earlier orphans.
  for (const child of tree.get(pid) ?? []) children.add(child);
  for (const parent of children) {
    for (const child of tree.get(parent) ?? []) children.add(child);
  }
}

function scheduleDeadline(deadline: number, cb: () => void) {
  // Bun reduces delays above the signed 32-bit limit to 1 ms.
  const delay = () => Math.min(2_147_483_647, Math.ceil(deadline - performance.now()));
  let timer = setTimeout(check, delay());
  function check() {
    if (performance.now() >= deadline) cb();
    else timer = setTimeout(check, delay());
  }
  return () => clearTimeout(timer);
}

type PendingRpc = {
  method: string;
  cancelDeadline: () => void;
  resolve: (result: JsonObject) => void;
  reject: (error: Error) => void;
};

class McpStdioConnection {
  readonly connecting: Promise<void>;
  connected = false;
  supportsResources=false;
  private readonly connId = crypto.randomUUID();
  private readonly proc;
  private readonly stdout;
  private readonly stderr;
  private readonly pending = new Map<number, PendingRpc>();
  private readonly knownDescendants = new Map<number, string>();
  private readonly sampler?: ReturnType<typeof setInterval>;
  private notifying?: PendingRpc;
  private nextId = 1;
  private writing = Promise.resolve();
  private diagnostic = Buffer.alloc(0);
  private failure?: Error;

  constructor(private cfg: Server, private onClose: (cleanup: Promise<void>) => void) {
    this.proc = Bun.spawn([cfg.command!, ...cfg.args], {
      cwd: resolve(cfg.cwd ?? process.cwd()),
      env: { ...baseEnv(), ...cfg.env, VIDECY_MCP_CONN_ID: this.connId },
      detached: !isWindows, stdin: "pipe", stdout: "pipe", stderr: "pipe",
    });
    this.stdout = this.proc.stdout.getReader();
    this.stderr = this.proc.stderr.getReader();
    if (process.platform === "linux") this.sampler = setInterval(() => this.sampleDescendants(), 30);
    void this.readStdout().catch(error => this.close(error));
    void this.readStderr().catch(error => this.close(error));
    void this.proc.exited.then(code => this.close(new Error(`MCP exited with code ${code}`)));
    this.connecting = this.initialize();
  }

  // Follow only this server's task tree while alive. A crash can erase both
  // the parent link and our ability to identify a child with a fresh env.
  private sampleDescendants() {
    const parents = new Set([this.proc.pid]);
    try {
      for (const [pid, start] of this.knownDescendants) {
        if (processStart(pid) === start) parents.add(pid);
        else this.knownDescendants.delete(pid);
      }
      for (const parent of parents) {
        const tasks = `/proc/${parent}/task`;
        for (const tid of readdirSync(tasks)) {
          const pids = readFileSync(`${tasks}/${tid}/children`, "utf8");
          for (const id of pids.match(/\d+/g) ?? []) {
            const pid = Number(id);
            if (parents.has(pid)) continue;
            const start = processStart(pid);
            if (start === undefined) continue;
            parents.add(pid);
            this.knownDescendants.set(pid, start);
          }
        }
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ESRCH") console.warn("MCP descendant sampling failed", error);
    }
  }

  private async initialize() {
    try {
      const hello=await this.rpc("initialize", {
        protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "videcy", version: "0.1.0" },
      });
      this.supportsResources=plainObject(hello.capabilities)&&!!hello.capabilities.resources;
      if (this.failure) throw this.failure;
      this.connected = true;
    } catch (error) {
      this.close(error);
      throw error;
    }
  }

  rpc(method: string, params: JsonObject, signal?: AbortSignal): Promise<JsonObject> {
    signal?.throwIfAborted();
    if (this.failure) throw this.failure;
    const id = this.nextId++;
    const request = Promise.withResolvers<JsonObject>();
    const cancelDeadline = scheduleDeadline(performance.now() + this.cfg.timeoutMs, () => {
      this.close(new Error(`MCP ${method} timeout (${this.cfg.timeoutMs}ms)`));
    });
    this.pending.set(id, { method, cancelDeadline, resolve: request.resolve, reject: request.reject });
    void this.send({ id, method, params });
    return waitForRpc(request.promise, signal);
  }

  private send(frame: JsonObject) {
    this.writing = this.writing.then(async () => {
      if (this.failure) return;
      const bytes = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
      await writeStdinFrame(this.proc.stdin, bytes, () => Boolean(this.failure));
    }).catch(error => this.close(error));
    return this.writing;
  }

  private dispatch(frame: unknown) {
    if (this.sampler) this.sampleDescendants();
    if (!plainObject(frame) || frame.jsonrpc !== "2.0") throw new Error("Invalid MCP JSON-RPC frame");
    const { id, method, error, result } = frame;
    if ("method" in frame) {
      if (typeof method !== "string" || "error" in frame || "result" in frame ||
        ("id" in frame && typeof id !== "string" && typeof id !== "number")) {
        throw new Error("Invalid MCP JSON-RPC request");
      }
      if ("id" in frame) {
        void this.send(method === "ping" ? { id, result: {} } :
          { id, error: { code: -32601, message: "Method not found" } });
      }
      return;
    }
    if (typeof id !== "number" || ("error" in frame) === ("result" in frame)) {
      throw new Error("Invalid MCP JSON-RPC response");
    }
    const call = this.pending.get(id);
    if (!call) throw new Error(`Unexpected MCP response ID ${id}`);
    if ("error" in frame) {
      if (!plainObject(error) || typeof error.code !== "number" || typeof error.message !== "string") {
        throw new Error("Invalid MCP JSON-RPC error");
      }
      this.pending.delete(id);
      call.cancelDeadline();
      call.reject(new Error(`MCP ${call.method} (${error.code}): ${error.message}`));
      return;
    }
    if (!plainObject(result)) throw new Error(`Invalid MCP JSON-RPC ${call.method} result`);
    this.pending.delete(id);
    if (call.method === "initialize") {
      // Consume the response ID now, keeping the deadline until the notification is written.
      this.notifying = call;
      void this.send({ method: "notifications/initialized" }).then(() => {
        if (this.failure) return;
        this.notifying = undefined;
        call.cancelDeadline();
        call.resolve(result);
      });
      return;
    }
    call.cancelDeadline();
    call.resolve(result);
  }

  private async readStdout() {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let buffer = "";
    while (!this.failure) {
      const { value, done } = await this.stdout.read();
      if (done) throw new Error("Unexpected MCP stdout EOF");
      buffer += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        this.dispatch(JSON.parse(line));
      }
    }
  }

  private async readStderr() {
    while (true) {
      const { value, done } = await this.stderr.read();
      if (done) return;
      this.diagnostic = Buffer.concat([this.diagnostic, value.subarray(-8192)]).subarray(-8192);
    }
  }

  close(reason: unknown) {
    if (this.failure) return;
    clearInterval(this.sampler);
    const failure = new Error(message(reason));
    this.failure = failure;
    this.connected = false;
    const calls = [...this.pending.values()];
    this.pending.clear();
    if (this.notifying) {
      calls.push(this.notifying);
      this.notifying = undefined;
    }
    for (const call of calls) call.cancelDeadline();
    this.onClose(this.shutdown().finally(() => {
      const code = this.proc.exitCode;
      if (code !== null && !failure.message.includes(`code ${code}`)) failure.message += ` (exit code ${code})`;
      if (this.diagnostic.length) failure.message += "\n" + this.diagnostic.toString().trim();
      for (const call of calls) call.reject(failure);
    }));
  }

  private async shutdown() {
    const proc = this.proc;
    const running = () => proc.exitCode === null && !proc.signalCode;
    if (isWindows) {
      proc.stdin.end();
      if (running()) terminateWindowsProcessTree(proc.pid, false);
      const deadline = performance.now() + 170;
      while (performance.now() < deadline && running()) {
        await Bun.sleep(15);
      }
      if (running()) terminateWindowsProcessTree(proc.pid, true);
      await proc.exited;
      await Promise.all([this.stdout.cancel(), this.stderr.cancel(), this.writing]);
      return;
    }
    const children = new Set<number>();
    const childrenAlive = () => [...children].some(pid => signal(pid, 0));
    const collect = () => {
      try {
        collectDescendants(proc.pid, this.connId, children);
        for (const [pid, start] of this.knownDescendants) {
          if (processStart(pid) === start && signal(pid, 0)) children.add(pid);
        }
        this.knownDescendants.clear();
      } catch (error) {
        // Inspection failures must not prevent direct and process-group termination.
        console.warn("MCP process inspection failed", error);
      }
    };
    collect();
    proc.stdin.end();
    for (const pid of children) signal(pid, "SIGTERM");
    signal(-proc.pid, "SIGTERM");
    if (running()) signal(proc.pid, "SIGTERM");
    const deadline = performance.now() + 170;
    while (performance.now() < deadline && (running() || childrenAlive())) {
      await Bun.sleep(15);
      if (running()) collect();
    }
    collect();
    for (const pid of children) signal(pid, "SIGKILL");
    // Give a stubborn parent a chance to reap children before killing its group.
    if (running() && children.size) {
      await Bun.sleep(15);
      collect();
    }
    signal(-proc.pid, "SIGKILL");
    if (running()) signal(proc.pid, "SIGKILL");
    await proc.exited;
    await Promise.all([this.stdout.cancel(), this.stderr.cancel(), this.writing]);
    // A supervisor can replace a killed child right up to its own exit.
    for (let round = 0; round < 6; round++) {
      collect();
      if (!childrenAlive()) return;
      for (const pid of children) signal(pid, "SIGKILL");
      await Bun.sleep(10);
    }
    if (childrenAlive()) throw new Error("MCP descendants still present after SIGKILL");
  }
}
