import { readdirSync, readFileSync, writeSync } from "node:fs";
import { resolve } from "node:path";
import type { Disposable, VidecyPlugin } from "../src/core/types";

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
  command: string;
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
  listServers(): McpServerSummary[];
  listTools(serverName: string): Promise<McpToolInfo[]>;
  callTool(serverName: string, toolName: string, args?: Record<string, unknown>): Promise<McpToolCallResult>;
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

function parseMcpConfig({ servers = {} }: McpConfig) {
  const valid = new Map<string, Server>();
  const invalidServers: string[] = [];
  if (!plainObject(servers)) {
    invalidServers.push("Invalid servers: expected an object");
  } else {
    for (const [name, cfg] of Object.entries(servers)) {
      if (!name || /\s/.test(name) || !plainObject(cfg) || !validPath(cfg.command) ||
        (cfg.args !== undefined && (!Array.isArray(cfg.args) || !cfg.args.every(arg => typeof arg === "string"))) ||
        (cfg.cwd !== undefined && !validPath(cfg.cwd)) ||
        (cfg.env !== undefined && (!plainObject(cfg.env) || !Object.values(cfg.env).every(v => typeof v === "string"))) ||
        (cfg.timeoutMs !== undefined && (!Number.isFinite(cfg.timeoutMs) || cfg.timeoutMs <= 0)) ||
        (cfg.autoConnect !== undefined && typeof cfg.autoConnect !== "boolean")) {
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

export default {
  name: "user:mcp-client",
  description: "List and call tools on local stdio MCP servers.",
  setup(ctx) {
    const { servers, invalidServers } = parseMcpConfig(ctx.getConfig<McpConfig>());
    const pool = new Map<string, McpStdioConnection>();
    const bridgedTools = new Map<string, Disposable[]>();
    const closing = new Set<Promise<void>>();
    let disposed = false;

    function checkActive() {
      if (disposed) throw new Error("MCP client disposed");
    }

    function clearServerTools(serverName: string) {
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
              const res = await service.callTool(serverName, tool.name, args);
              return {
                output: res.text || "(empty result)",
                isError: res.isError,
              };
            },
          });
          handles.push(dispose);
        } catch {
          // Skip conflicting or invalid tool names without blocking sibling MCP tools
        }
      }
      if (handles.length) {
        bridgedTools.set(serverName, handles);
      }
    }

    async function connect(name: string) {
      checkActive();
      const cfg = servers.get(name);
      if (!cfg) throw new Error(`Unknown MCP server: ${name}`);
      let connection = pool.get(name);
      if (!connection) {
        connection = new McpStdioConnection(cfg, cleanup => {
          pool.delete(name);
          clearServerTools(name);
          closing.add(cleanup);
          void cleanup.then(() => closing.delete(cleanup), error => {
            closing.delete(cleanup);
            console.error("MCP cleanup failed", name, error);
          });
        });
        pool.set(name, connection);
      }
      await connection.connecting;
      return connection;
    }

    async function disposeAll() {
      disposed = true;
      for (const name of [...bridgedTools.keys()]) clearServerTools(name);
      for (const connection of pool.values()) connection.close(new Error("MCP client disposed"));
      await Promise.all(closing);
    }

    const service: McpService = {
      listServers() {
        checkActive();
        return Array.from(servers, ([name, { command, args, cwd, timeoutMs }]) => ({
          name, command, args: [...args], cwd, timeoutMs, connected: pool.get(name)?.connected === true,
        }));
      },
      async listTools(name) {
        const connection = await connect(name);
        const tools: McpToolInfo[] = [];
        let cursor: string | undefined;
        for (let page = 0; page < 20; page++) {
          const result = await connection.rpc("tools/list", cursor ? { cursor } : {});
          if (!Array.isArray(result.tools)) throw new Error("Invalid MCP tools/list result");
          for (const tool of result.tools) {
            if (!plainObject(tool) || typeof tool.name !== "string" || !tool.name.trim()) continue;
            const info: McpToolInfo = { name: tool.name };
            if (typeof tool.description === "string") info.description = tool.description;
            if (plainObject(tool.inputSchema)) info.inputSchema = tool.inputSchema;
            tools.push(info);
          }
          if (result.nextCursor !== undefined && typeof result.nextCursor !== "string") throw new Error("Invalid MCP nextCursor");
          if (!result.nextCursor) {
            if (pool.get(name) === connection && connection.connected) {
              syncServerTools(name, tools);
            }
            return tools;
          }
          cursor = result.nextCursor;
        }
        throw new Error("MCP tools/list exceeded 20 pages");
      },
      async callTool(name, toolName, args = {}) {
        if (!plainObject(args)) throw new Error("MCP 参数必须是 JSON 对象");
        const connection = await connect(name);
        const result = await connection.rpc("tools/call", { name: toolName, arguments: args });
        const { content } = result;
        if (!Array.isArray(content) || !content.every(block => plainObject(block) && typeof block.type === "string")) {
          throw new Error("Invalid MCP tools/call content");
        }
        return { content, isError: result.isError === true, text: content.map(blockText).join("\n") };
      },
    };

    ctx.provideService("mcp", service);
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
          return "[MCP Error] " + message(error);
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
        return "[MCP Error] " + (error instanceof SyntaxError ? "Invalid JSON: " : "") + message(error);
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
      if (cfg.autoConnect === true) {
        void service.listTools(serverName).catch(() => {});
      }
    }
  },
} satisfies VidecyPlugin;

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
    this.proc = Bun.spawn([cfg.command, ...cfg.args], {
      cwd: resolve(cfg.cwd ?? process.cwd()),
      env: { ...process.env, ...cfg.env, VIDECY_MCP_CONN_ID: this.connId },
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
      await this.rpc("initialize", {
        protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "videcy", version: "0.1.0" },
      });
      if (this.failure) throw this.failure;
      this.connected = true;
    } catch (error) {
      this.close(error);
      throw error;
    }
  }

  rpc(method: string, params: JsonObject): Promise<JsonObject> {
    if (this.failure) throw this.failure;
    const id = this.nextId++;
    const request = Promise.withResolvers<JsonObject>();
    const cancelDeadline = scheduleDeadline(performance.now() + this.cfg.timeoutMs, () => {
      this.close(new Error(`MCP ${method} timeout (${this.cfg.timeoutMs}ms)`));
    });
    this.pending.set(id, { method, cancelDeadline, resolve: request.resolve, reject: request.reject });
    void this.send({ id, method, params });
    return request.promise;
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
