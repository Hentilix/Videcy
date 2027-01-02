import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { contextHistory, formatAttachmentsSummary } from "../core/context";
import { buildSpawnCommand, isWindows, terminateProcessTree, writeStdinFrame } from "../core/process";
import type {
  AcpBinaryDistribution,
  AcpLaunchMode,
  AcpPermissionOption,
  AcpPermissionPolicy,
  AgentBackend,
  ChatSettings,
  ImageAttachment,
  RunRequest,
  UnifiedEvent,
  UsageInfo,
} from "../core/types";
import {
  resolveAcpLaunch,
  resolveHandshakeTimeoutMs,
  type AcpLaunchResolution,
  type AcpLaunchSpec,
} from "./acp-launcher";
import {
  applyQuirkArgs,
  applyQuirkEnv,
  extractAccountLabel,
  identifyAcpQuirkKind,
  isAuthError,
  normalizeModelAndEffort,
} from "./acp-quirks";

export interface AcpProbeResult {
  protocolVersion: number;
  agentName?: string;
  agentVersion?: string;
  authenticated: boolean;
  authError?: string;
  accountLabel?: string;
  currentModel?: string;
  models: string[];
  launchMode?: AcpLaunchMode;
  launchSource?: string;
  diagnostics?: string[];
}

export interface AcpPermissionRequest {
  sessionId: string;
  title: string;
  summary: string;
  options: AcpPermissionOption[];
  signal: AbortSignal;
}

export type AcpPermissionDecision =
  | { outcome: "selected"; optionId: string; kind?: string }
  | { outcome: "cancelled" };

export interface AcpMcpServerInput {
  name: string;
  transport: "stdio" | "http" | "sse";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
}

export interface AcpSessionStateStore {
  get: (sessionId: string, backendId: string, cwd: string) => string | null;
  set: (sessionId: string, backendId: string, cwd: string, agentSessionId: string) => void;
  clear?: (sessionId: string, backendId: string, cwd: string) => void;
}

export interface AcpBackendConfig {
  id: string;
  name: string;
  description: string;
  command: string;
  args?: string[];
  defaultCommand?: string;
  defaultModel?: string;
  models?: string[];
  env?: Record<string, string>;
  graceMs?: number;
  handshakeTimeoutMs?: number;
  enabled?: boolean;
  modelMapping?: Record<string, string>;
  permissionPolicy?: AcpPermissionPolicy;
  npxPackage?: string;
  npxArgs?: string[];
  binaryDistribution?: AcpBinaryDistribution;
  deprecatedPackages?: string[];
  registryId?: string;
  registryVersion?: string;
  linkedProviderId?: string;
  dataDir?: string;
  resolveEnv?: () => Record<string, string>;
  resolvePoolPolicy?: () => PoolPolicy;
  resolveLaunch?: (spec: AcpLaunchSpec) => AcpLaunchResolution | null;
  ensureManagedBinary?: () => Promise<void>;
  requestPermission?: (req: AcpPermissionRequest) => Promise<AcpPermissionDecision>;
  isWorkspaceUntrusted?: (cwd: string) => boolean;
  sessionState?: AcpSessionStateStore;
  resolveMcpServers?: (req: RunRequest) => AcpMcpServerInput[];
  pool?: AcpIdlePool;
  probe?: (info: AcpProbeResult) => void;
  onModelsDiscovered?: (models: string[]) => void;
}

type Emit = (event: UnifiedEvent) => void;
type ToolMeta = Map<string, { name: string; input: unknown }>;
type JsonObject = Record<string, any>;

function parseDataUrlBase64(dataUrl: string): { declaredMime?: string; base64: string } | null {
  const match = dataUrl.match(/^data:([^;]+);base64,([A-Za-z0-9+/=\s]+)$/);
  if (!match) return null;
  return {
    declaredMime: match[1]!.trim().toLowerCase(),
    base64: match[2]!.replace(/\s+/g, ""),
  };
}

export function detectImageMimeFromBase64(base64: string, fallbackMime?: string): string {
  try {
    const head = Buffer.from(base64.slice(0, 32), "base64");
    if (
      head.length >= 8 &&
      head[0] === 0x89 &&
      head[1] === 0x50 &&
      head[2] === 0x4e &&
      head[3] === 0x47 &&
      head[4] === 0x0d &&
      head[5] === 0x0a &&
      head[6] === 0x1a &&
      head[7] === 0x0a
    ) {
      return "image/png";
    }
    if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) {
      return "image/jpeg";
    }
    if (
      head.length >= 6 &&
      head[0] === 0x47 &&
      head[1] === 0x49 &&
      head[2] === 0x46 &&
      head[3] === 0x38 &&
      (head[4] === 0x37 || head[4] === 0x39) &&
      head[5] === 0x61
    ) {
      return "image/gif";
    }
    if (
      head.length >= 12 &&
      head[0] === 0x52 &&
      head[1] === 0x49 &&
      head[2] === 0x46 &&
      head[3] === 0x46 &&
      head[8] === 0x57 &&
      head[9] === 0x45 &&
      head[10] === 0x42 &&
      head[11] === 0x50
    ) {
      return "image/webp";
    }
  } catch {
    // Fall back to declared mime below.
  }
  return fallbackMime || "image/png";
}

function buildImageBlocks(attachments?: ImageAttachment[]): Array<{ type: "image"; data: string; mimeType: string }> {
  if (!attachments?.length) return [];
  const blocks: Array<{ type: "image"; data: string; mimeType: string }> = [];
  for (const attachment of attachments) {
    const parsed = parseDataUrlBase64(attachment.dataUrl);
    if (!parsed || !parsed.base64) continue;
    const mimeType = detectImageMimeFromBase64(parsed.base64, attachment.mimeType || parsed.declaredMime);
    blocks.push({ type: "image", data: parsed.base64, mimeType });
  }
  return blocks;
}

function promptText(req: RunRequest, opts: { includeHistory: boolean; includeAttachmentSummary: boolean }): string {
  const prompt = [
    req.prompt,
    opts.includeAttachmentSummary ? formatAttachmentsSummary(req.attachments) : "",
  ]
    .filter(Boolean)
    .join("\n");
  if (!opts.includeHistory) {
    return prompt;
  }
  const history = contextHistory(req.backendId, req.history);
  const sections: string[] = [];
  if (req.systemPrompt.trim()) sections.push(`[System Instructions]\n${req.systemPrompt.trim()}`);
  if (history.length) {
    const transcript = history
      .map(
        (m) =>
          `${m.role.toUpperCase()}${m.backendId ? `(${m.backendId})` : ""}: ${[m.content, formatAttachmentsSummary(m.meta?.attachments)].filter(Boolean).join("\n")}`,
      )
      .join("\n\n");
    sections.push(`[Previous Thread Context]\n${transcript}`);
  }
  if (!sections.length) return prompt;
  sections.push(`[Current User Request]\n${prompt}`);
  return sections.join("\n\n---\n\n");
}

function buildPromptBlocks(
  req: RunRequest,
  opts: { includeHistory: boolean; supportsImage: boolean },
): Array<JsonObject> {
  const imageBlocks = opts.supportsImage ? buildImageBlocks(req.attachments) : [];
  const text = promptText(req, {
    includeHistory: opts.includeHistory,
    includeAttachmentSummary: imageBlocks.length === 0,
  });
  const blocks: Array<JsonObject> = [];
  if (text || imageBlocks.length === 0) {
    blocks.push({ type: "text", text });
  }
  blocks.push(...imageBlocks);
  return blocks;
}

function formatAcpMcpServers(
  servers: readonly AcpMcpServerInput[],
  caps: { http: boolean; sse: boolean },
): JsonObject[] {
  const out: JsonObject[] = [];
  for (const server of servers) {
    if (server.transport === "stdio") {
      if (!server.command) continue;
      out.push({
        name: server.name,
        command: server.command,
        args: server.args ?? [],
        env: Object.entries(server.env ?? {}).map(([name, value]) => ({ name, value })),
      });
    } else if (server.transport === "http") {
      if (!caps.http || !server.url) continue;
      out.push({
        type: "http",
        name: server.name,
        url: server.url,
        headers: Object.entries(server.headers ?? {}).map(([name, value]) => ({ name, value })),
      });
    } else if (server.transport === "sse") {
      if (!caps.sse || !server.url) continue;
      out.push({
        type: "sse",
        name: server.name,
        url: server.url,
        headers: Object.entries(server.headers ?? {}).map(([name, value]) => ({ name, value })),
      });
    }
  }
  return out;
}

function emitUsage(data: JsonObject, emit: Emit) {
  const usage: UsageInfo = {};
  for (const [key, value] of Object.entries({
    contextTokens: data.used,
    contextWindow: data.size,
    costUsd: data.cost?.amount,
    inputTokens: data.inputTokens,
    outputTokens: data.outputTokens,
    cachedInputTokens: data.cachedInputTokens ?? data.cachedReadTokens,
  })) {
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) usage[key as keyof UsageInfo] = value;
  }
  if (Object.keys(usage).length) emit({ type: "usage", ...usage });
}

function blockText(block: JsonObject | null): string {
  if (!block || typeof block !== "object") return "";
  if (Array.isArray(block.content)) {
    const text = block.content.map(blockText).filter(Boolean).join("\n");
    if (text) return text;
  }
  if (block.type === "content") {
    const text = blockText(block.content);
    if (text) return text;
  }
  if (block.type === "diff") return `diff: ${block.path}`;
  if (typeof block.text === "string") return block.text;
  return [block.stdout, block.stderr].filter((t) => typeof t === "string" && t).join("\n");
}

function toolOutput({ rawOutput, content, status }: JsonObject): string {
  if (typeof rawOutput === "string" && rawOutput) return rawOutput;
  if (rawOutput != null && rawOutput !== "") {
    const blocks = Array.isArray(rawOutput) ? rawOutput : [rawOutput];
    const text = blocks
      .filter((b) => b && typeof b === "object")
      .map(blockText)
      .filter(Boolean)
      .join("\n");
    return text || JSON.stringify(rawOutput);
  }
  const text = Array.isArray(content) ? content.map(blockText).filter(Boolean).join("\n") : "";
  return text || (status === "failed" ? "Tool failed" : "");
}

function handleUpdate(update: JsonObject, tools: ToolMeta, emit: Emit) {
  const { sessionUpdate, content, status } = update;
  if (sessionUpdate === "agent_message_chunk" || sessionUpdate === "agent_thought_chunk") {
    if (content?.type === "text" && typeof content.text === "string" && content.text) {
      emit({ type: sessionUpdate === "agent_message_chunk" ? "text_delta" : "thinking_delta", text: content.text });
    }
  } else if (sessionUpdate === "usage_update") {
    emitUsage(update, emit);
  } else if (sessionUpdate === "tool_call" || sessionUpdate === "tool_call_update") {
    const id = String(update.toolCallId);
    const name = (sessionUpdate === "tool_call_update" && tools.get(id)?.name) || update.name || update.title || "tool";
    if (sessionUpdate === "tool_call") {
      const input = update.rawInput ?? (update.locations ? { locations: update.locations } : {});
      tools.set(id, { name, input });
      emit({ type: "tool_call", id, name, input });
    }
    if (status === "completed" || status === "failed") {
      emit({ type: "tool_result", id, name, output: toolOutput(update), isError: status === "failed" });
    } else if (sessionUpdate === "tool_call_update") {
      emit({ type: "status", message: `${name}: ${status ?? "in_progress"}` });
    }
  }
}

function signal(pid: number, sig: NodeJS.Signals): boolean {
  try {
    return process.kill(pid, sig);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

function collectDescendants(pid: number, runId: string, descendants: Set<number>) {
  try {
    if (isWindows) return;
    if (process.platform !== "linux") return collectProcessTree(pid, descendants);
    const marker = Buffer.from(`VIDECY_ACP_RUN_ID=${runId}\0`);
    for (const entry of readdirSync("/proc")) {
      if (!/^\d+$/.test(entry) || Number(entry) === pid) continue;
      try {
        const env = readFileSync(`/proc/${entry}/environ`);
        const offset = env.indexOf(marker);
        if (offset === 0 || (offset > 0 && env[offset - 1] === 0)) descendants.add(Number(entry));
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "ESRCH" && code !== "EPERM" && code !== "EACCES") {
          console.warn("ACP process inspection failed", entry, code);
        }
      }
    }
  } catch (error) {
    console.warn("ACP process enumeration failed", (error as NodeJS.ErrnoException).code);
  }
}

function collectProcessTree(pid: number, descendants: Set<number>) {
  const ps = Bun.spawnSync(["ps", "-A", "-o", "pid=,ppid="]);
  if (ps.exitCode !== 0) throw new Error(ps.stderr.toString() || "Failed to enumerate ACP processes");
  const children = new Map<number, number[]>();
  for (const line of ps.stdout.toString().trim().split("\n")) {
    const [child, parent] = line.trim().split(/\s+/).map(Number);
    const list = children.get(parent) ?? [];
    list.push(child);
    children.set(parent, list);
  }
  const tree = [pid];
  for (const parent of tree) tree.push(...(children.get(parent) ?? []));
  for (const child of tree.slice(1)) descendants.add(child);
}

async function waitBriefly(promise: Promise<unknown>, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then(() => true),
      new Promise<false>((done) => {
        timer = setTimeout(() => done(false), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function pickOption(options: readonly AcpPermissionOption[], kinds: readonly string[]): AcpPermissionOption | undefined {
  for (const kind of kinds) {
    const match = options.find((o) => o.kind === kind);
    if (match) return match;
  }
  return undefined;
}

function summarizePermission(params: JsonObject | undefined): { title: string; summary: string; cacheKey: string } {
  const toolCall = params?.toolCall;
  const title =
    (typeof toolCall?.title === "string" && toolCall.title.trim()) ||
    (typeof toolCall?.name === "string" && toolCall.name.trim()) ||
    (typeof params?.title === "string" && params.title.trim()) ||
    "ACP 权限请求";
  let summary = "";
  if (typeof toolCall?.kind === "string" && toolCall.kind.trim()) {
    summary = toolCall.kind.trim();
  }
  if (toolCall?.rawInput != null) {
    const raw = typeof toolCall.rawInput === "string" ? toolCall.rawInput : JSON.stringify(toolCall.rawInput);
    summary = summary ? `${summary}: ${raw}` : raw;
  } else if (Array.isArray(toolCall?.locations) && toolCall.locations.length) {
    const paths = toolCall.locations
      .map((l: JsonObject) => (typeof l?.path === "string" ? l.path : ""))
      .filter(Boolean)
      .join(", ");
    if (paths) summary = summary ? `${summary}: ${paths}` : paths;
  } else if (typeof params?.description === "string" && params.description.trim()) {
    summary = params.description.trim();
  }
  const cacheKey = `${toolCall?.name || toolCall?.kind || title}`.trim().toLowerCase();
  return { title, summary: summary.slice(0, 320), cacheKey };
}

function selectAuthMethodId(
  authMethods: readonly JsonObject[],
  env: Record<string, string>,
  linkedProviderId?: string,
): string | undefined {
  if (!authMethods.length) return undefined;
  const hasApiKey = Boolean(
    linkedProviderId || env.OPENAI_API_KEY || env.ANTHROPIC_API_KEY || env.GEMINI_API_KEY || env.DEEPSEEK_API_KEY,
  );
  if (!hasApiKey) return undefined;
  const preferred = authMethods.find((m) => {
    const id = String(m?.id ?? "").toLowerCase();
    const name = String(m?.name ?? "").toLowerCase();
    if (env.ANTHROPIC_API_KEY && (id.includes("anthropic") || name.includes("anthropic"))) return true;
    if (env.OPENAI_API_KEY && (id.includes("openai") || name.includes("openai"))) return true;
    if (env.GEMINI_API_KEY && (id.includes("gemini") || name.includes("gemini"))) return true;
    return /api[-_]?key|token|env/i.test(id) || /api\s*key/i.test(name);
  });
  return typeof preferred?.id === "string" && preferred.id ? preferred.id : undefined;
}

type PoolPolicy = Pick<
  ChatSettings,
  "acpIdleSleepEnabled" | "acpIdleTimeoutMinutes" | "acpMaxIdleSessions" | "codexEphemeralChats"
> & { codexEphemeralScheduled?: boolean };
type IdleAgent = {
  resume: (req: RunRequest, emit: Emit) => Promise<void>;
  kill: () => Promise<void>;
  alive: () => boolean;
  timer?: ReturnType<typeof setTimeout>;
};
export class AcpIdlePool {
  private idle = new Map<string, IdleAgent>();
  private draining = new Set<Promise<void>>();
  private closed = false;

  private retire(agent?: IdleAgent) {
    if (!agent) return;
    const task = agent.kill();
    this.draining.add(task);
    void task.then(
      () => this.draining.delete(task),
      () => {
        this.draining.delete(task);
        console.error("ACP idle process cleanup failed");
      },
    );
  }
  async close() {
    this.closed = true;
    this.clear();
    await Promise.allSettled([...this.draining]);
  }
  take(key: string) {
    const agent = this.idle.get(key);
    if (!agent) return;
    clearTimeout(agent.timer);
    this.idle.delete(key);
    if (agent.alive()) return agent;
    this.retire(agent);
  }
  put(key: string, agent: IdleAgent, p: PoolPolicy) {
    if (this.closed) return false;
    this.retire(this.take(key));
    this.idle.set(key, agent);
    if (p.acpIdleSleepEnabled) agent.timer = setTimeout(() => this.retire(this.take(key)), p.acpIdleTimeoutMinutes * 60000);
    while (this.idle.size > p.acpMaxIdleSessions) this.retire(this.take(this.idle.keys().next().value!));
    return true;
  }
  clear(id?: string) {
    for (const k of this.idle.keys()) if (!id || k.startsWith(id + "\0")) this.retire(this.take(k));
  }
}

export function createAcpBackend(
  config: AcpBackendConfig,
): AgentBackend & { dispose: () => void; setModels: (models: string[]) => void } {
  const pool = config.pool ?? new AcpIdlePool();
  const allowAlwaysKeys = new Set<string>();
  const rejectAlwaysKeys = new Set<string>();
  let disposed = false;
  let knownModels = config.models ? [...config.models] : undefined;
  const { id, name, description, command, defaultModel } = config;
  const launchSpec: AcpLaunchSpec = {
    id,
    command,
    args: config.args,
    defaultCommand: config.defaultCommand,
    npxPackage: config.npxPackage,
    npxArgs: config.npxArgs,
    binaryDistribution: config.binaryDistribution,
    deprecatedPackages: config.deprecatedPackages,
    registryId: config.registryId,
    registryVersion: config.registryVersion,
  };
  const resolveLaunch = () =>
    config.resolveLaunch
      ? config.resolveLaunch(launchSpec)
      : resolveAcpLaunch(launchSpec, { dataDir: config.dataDir });

  return {
    id,
    name,
    description,
    defaultModel,
    get models() {
      return knownModels;
    },
    kind: "acp",
    setModels(models: string[]) {
      knownModels = models.length ? [...models] : undefined;
    },
    dispose() {
      disposed = true;
      allowAlwaysKeys.clear();
      rejectAlwaysKeys.clear();
      pool.clear(id);
    },
    available: () =>
      config.enabled !== false &&
      (resolveLaunch() !== null || Boolean(config.binaryDistribution && config.ensureManagedBinary)),
    async run(req, emit) {
      const aborted = () => emit({ type: "done", finishReason: "aborted" });
      if (req.signal.aborted) return aborted();
      const cwd = resolve(req.cwd);
      if (config.enabled === false || disposed) throw new Error("ACP provider disabled");
      const policy = config.resolvePoolPolicy?.();
      const quirkKind = identifyAcpQuirkKind({ id, command, npxPackage: config.npxPackage });
      const ephemeral =
        Boolean(req.scheduled ? policy?.codexEphemeralScheduled : policy?.codexEphemeralChats) &&
        quirkKind === "codex";
      const pooled = policy && !config.probe && !ephemeral && !/^(sidechat|optimize|utility):/.test(req.sessionId);
      const key = [id, req.sessionId, cwd].join("\0");
      const idle = pooled && pool.take(key);
      if (idle) return idle.resume(req, emit);

      let launch = resolveLaunch();
      let preparedColdBinary = false;
      if (!launch && config.binaryDistribution && config.ensureManagedBinary) {
        emit({ type: "status", message: `正在拉取/准备 ${name} ACP 运行时…` });
        if (req.signal.aborted) return aborted();
        await config.ensureManagedBinary();
        if (req.signal.aborted) return aborted();
        launch = resolveLaunch();
        preparedColdBinary = true;
      }

      emit({
        type: "status",
        message:
          launch?.isColdFallback || preparedColdBinary
            ? `正在拉取/准备 ${name} ACP 运行时 (${launch?.launcher ?? "managed-binary"})…`
            : `Starting ${name}…`,
      });
      if (req.signal.aborted) return aborted();
      if (!launch) {
        throw new Error(`未找到本地 ACP 命令 "${command}"，且无法通过 npx/bunx 或托管二进制启动，请确认已安装或在高级设置中检查命令路径。`);
      }

      if (launch.env.npm_config_cache) {
        try {
          mkdirSync(launch.env.npm_config_cache, { recursive: true });
        } catch {
          // Non-fatal if cache directory creation fails; child process will report if unusable.
        }
      }

      const handshakeTimeoutMs =
        config.handshakeTimeoutMs ??
        (preparedColdBinary ? 90_000 : resolveHandshakeTimeoutMs(launch, undefined));
      const runId = crypto.randomUUID();
      const spawnArgs = applyQuirkArgs(quirkKind, launch.args, {
        commandPath: launch.command,
        ephemeral,
      });
      const baseEnv = { ...(config.resolveEnv?.() ?? process.env), ...launch.env };
      const spawnEnv = {
        ...applyQuirkEnv(quirkKind, baseEnv, config.env),
        VIDECY_ACP_RUN_ID: runId,
      };
      const proc = Bun.spawn(buildSpawnCommand(launch.command, spawnArgs), {
        cwd,
        env: spawnEnv,
        detached: !isWindows,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });
      const descendants = new Set<number>();
      const errors = proc.stderr.getReader();
      let diagnostic = "";
      const stderr = (async () => {
        const decoder = new TextDecoder();
        while (true) {
          const { done, value } = await errors.read();
          if (done) break;
          diagnostic = (diagnostic + decoder.decode(value, { stream: true })).slice(-65536);
        }
        diagnostic += decoder.decode();
      })();
      const tools: ToolMeta = new Map();
      let initialized = false;
      let protocolVersion = 1;
      let agentName: string | undefined;
      let agentVersion: string | undefined;
      let capabilities = {
        supportsImage: false,
        supportsResume: false,
        supportsLoad: false,
        mcpHttp: false,
        mcpSse: false,
      };
      let authMethods: JsonObject[] = [];
      let sessionId: string | undefined;
      let boundSessionKey: string | undefined;
      let cachedConfigOptions: JsonObject[] = [];
      let cachedModelsPayload: JsonObject | undefined;
      let authAccount: string | undefined;
      let nextExtraRpcId = 10;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let forced = false;
      let stdinClosed = false;
      let failure: unknown;
      let pending: ({ id: number; method: string } & ReturnType<typeof Promise.withResolvers<JsonObject>>) | undefined;
      const activePermissions = new Set<Promise<void>>();
      let reverseQueue = Promise.resolve();
      let turnPermissionAbort = new AbortController();

      function fail(error: unknown) {
        failure ??= error;
        turnPermissionAbort.abort();
        pending?.reject(error);
        pending = undefined;
      }
      function interrupt(error: Error) {
        forced = true;
        fail(error);
      }

      let writing = Promise.resolve();
      function send(frame: JsonObject) {
        const bytes = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
        writing = writing.then(() => writeStdinFrame(proc.stdin, bytes, () => forced || stdinClosed));
        return writing;
      }
      let buffer = "";
      async function flushReplies() {
        let batch: Promise<void>;
        do {
          if (activePermissions.size) {
            await Promise.allSettled([...activePermissions]);
          }
          batch = writing;
          await batch;
          if (buffer && !stdoutEnded) await Bun.sleep(5);
        } while (!stdinClosed && (batch !== writing || activePermissions.size > 0 || (buffer && !stdoutEnded)));
      }

      function cancel() {
        clearTimeout(timer);
        turnPermissionAbort.abort();
        const force = () => interrupt(new Error("ACP aborted"));
        if (!sessionId) return force();
        collectDescendants(proc.pid, runId, descendants);
        void send({ method: "session/cancel", params: { sessionId } }).catch(force);
        timer = setTimeout(force, config.graceMs ?? 1500);
      }

      async function reverse({ id: reqId, method, params }: JsonObject) {
        if (method !== "session/request_permission") {
          return send({ id: reqId, error: { code: -32601, message: "Method not found" } });
        }
        const options: AcpPermissionOption[] = Array.isArray(params?.options)
          ? params.options
              .filter((o: JsonObject) => o && typeof o.optionId === "string")
              .map((o: JsonObject) => ({
                optionId: o.optionId,
                name: typeof o.name === "string" ? o.name : undefined,
                kind: typeof o.kind === "string" ? o.kind : "",
              }))
          : [];

        const failClosed = Boolean(config.probe || req.scheduled || config.isWorkspaceUntrusted?.(cwd));
        const effectivePolicy: AcpPermissionPolicy = failClosed ? "deny_all" : (config.permissionPolicy ?? "ask");

        const sendRejection = async (statusMsg: string) => {
          const reject = pickOption(options, ["reject_once", "reject_always"]);
          const outcome = reject ? { outcome: "selected", optionId: reject.optionId } : { outcome: "cancelled" };
          await send({ id: reqId, result: { outcome } });
          emit({ type: "status", message: statusMsg });
        };

        if (effectivePolicy === "deny_all") {
          return sendRejection(
            failClosed ? "ACP 非交互或非受信任工作区已自动拒绝权限请求" : "ACP 权限策略已自动拒绝权限请求",
          );
        }

        if (effectivePolicy === "allow_all") {
          const allow = pickOption(options, ["allow_once", "allow_always"]);
          const outcome = allow ? { outcome: "selected", optionId: allow.optionId } : { outcome: "cancelled" };
          await send({ id: reqId, result: { outcome } });
          return;
        }

        // effectivePolicy === "ask"
        const { title, summary, cacheKey } = summarizePermission(params);
        const scopedKey = `${req.sessionId}\0${cacheKey}`;

        if (allowAlwaysKeys.has(scopedKey)) {
          const allow = pickOption(options, ["allow_always", "allow_once"]);
          if (allow) {
            await send({ id: reqId, result: { outcome: { outcome: "selected", optionId: allow.optionId } } });
            return;
          }
        }
        if (rejectAlwaysKeys.has(scopedKey)) {
          return sendRejection(`ACP 已按本会话规则自动拒绝：${title}`);
        }

        if (!config.requestPermission) {
          return sendRejection("ACP 非交互模式已自动拒绝权限请求");
        }

        const permissionSignal = AbortSignal.any([req.signal, turnPermissionAbort.signal]);
        let decision: AcpPermissionDecision;
        try {
          decision = await config.requestPermission({
            sessionId: req.sessionId,
            title,
            summary,
            options,
            signal: permissionSignal,
          });
        } catch {
          decision = { outcome: "cancelled" };
        }

        if (forced || stdinClosed) return;

        if (decision.outcome === "selected" && decision.optionId) {
          const chosen = options.find((o) => o.optionId === decision.optionId);
          const chosenKind = decision.kind ?? chosen?.kind;
          if (chosenKind === "allow_always") allowAlwaysKeys.add(scopedKey);
          else if (chosenKind === "reject_always") rejectAlwaysKeys.add(scopedKey);
          await send({ id: reqId, result: { outcome: { outcome: "selected", optionId: decision.optionId } } });
          if (chosenKind === "reject_once" || chosenKind === "reject_always") {
            emit({ type: "status", message: `已拒绝 ACP 权限请求：${title}` });
          }
        } else {
          await send({ id: reqId, result: { outcome: { outcome: "cancelled" } } });
          emit({ type: "status", message: `已取消 ACP 权限请求：${title}` });
        }
      }

      const reader = proc.stdout.getReader();
      let stdoutEnded = false;
      function dispatch(frame: JsonObject) {
        if (frame.method) {
          if ("id" in frame) {
            if (!stdinClosed) {
              const task = reverseQueue
                .then(() => (stdinClosed ? undefined : reverse(frame)))
                .catch(fail)
                .finally(() => activePermissions.delete(task));
              reverseQueue = task;
              activePermissions.add(task);
            }
          } else if (frame.method === "auth/status_update" || frame.method === "_auth/status_update") {
            const status = frame.params?.authStatus ?? frame.params;
            const activeAccount = Array.isArray(status?.accounts)
              ? status.accounts.find((a: JsonObject) => a?.active) ?? status.accounts[0]
              : status?.account;
            const parts = [activeAccount?.label ?? status?.label, activeAccount?.email].filter(
              (v): v is string => typeof v === "string" && !!v.trim(),
            );
            if (parts.length) authAccount = [...new Set(parts)].join(" · ");
          } else if (frame.method === "session/update" && pending?.method === "session/prompt") {
            const params = frame.params;
            if (params.sessionId === undefined || params.sessionId === sessionId) {
              handleUpdate(params.update, tools, emit);
            }
          }
          return;
        }
        if (!pending || pending.id !== frame.id) throw new Error(`Unexpected ACP response ID ${frame.id}`);
        const { method, resolve: resolveRpc, reject: rejectRpc } = pending;
        pending = undefined;
        clearTimeout(timer);
        if (!frame.error) resolveRpc(frame.result);
        else if (method === "session/set_config_option" && frame.error.code === -32601) resolveRpc({});
        else {
          const err = new Error(`ACP ${method} (${frame.error.code}): ${frame.error.message}`) as Error & {
            acpCode?: number;
          };
          err.acpCode = frame.error.code;
          rejectRpc(err);
        }
      }

      async function readStdout() {
        const decoder = new TextDecoder();
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) {
            stdoutEnded = true;
            if (buffer) throw new Error("Incomplete ACP frame at EOF");
            if (pending) throw new Error(`Unexpected EOF during ACP ${pending.method}`);
            return;
          }
          buffer += decoder.decode(chunk.value, { stream: true });
          let nl: number;
          while ((nl = buffer.indexOf("\n")) >= 0) {
            const line = buffer.slice(0, nl).trim();
            buffer = buffer.slice(nl + 1);
            if (line) dispatch(JSON.parse(line));
          }
        }
      }
      const stdout = readStdout().catch(fail);

      function rpc(rpcId: number, method: string, params: JsonObject): Promise<JsonObject> {
        req.signal.throwIfAborted();
        if (failure) throw failure;
        if (stdoutEnded) throw new Error(`Unexpected EOF during ACP ${method}`);
        if (method !== "session/prompt") {
          timer = setTimeout(() => interrupt(new Error(`ACP ${method} timeout`)), handshakeTimeoutMs);
        }
        pending = { id: rpcId, method, ...Promise.withResolvers<JsonObject>() };
        void send({ id: rpcId, method, params }).catch(fail);
        return pending.promise;
      }

      async function exchange() {
        if (!initialized) {
          const init = await rpc(1, "initialize", {
            protocolVersion: 1,
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
            clientInfo: { name: "videcy", version: "0.1.0" },
          });
          if (config.probe && typeof init?.protocolVersion !== "number") {
            throw new Error("Invalid ACP handshake");
          }
          if (typeof init?.protocolVersion === "number") protocolVersion = init.protocolVersion;
          if (typeof init?.agentInfo?.title === "string" || typeof init?.agentInfo?.name === "string") {
            agentName = init.agentInfo.title || init.agentInfo.name;
          }
          if (typeof init?.agentInfo?.version === "string") agentVersion = init.agentInfo.version;
          const caps = init?.agentCapabilities ?? {};
          capabilities = {
            supportsImage: caps?.promptCapabilities?.image === true,
            supportsResume: Boolean(caps?.sessionCapabilities?.resume),
            supportsLoad: caps?.loadSession === true,
            mcpHttp: caps?.mcpCapabilities?.http === true,
            mcpSse: caps?.mcpCapabilities?.sse === true,
          };
          authMethods = Array.isArray(init?.authMethods) ? init.authMethods : [];
          initialized = true;

          const authMethodId = selectAuthMethodId(authMethods, spawnEnv, config.linkedProviderId);
          if (authMethodId) {
            try {
              await rpc(nextExtraRpcId++, "authenticate", { methodId: authMethodId });
            } catch (authErr) {
              const code = (authErr as { acpCode?: number }).acpCode;
              if (code !== -32601 && !isAuthError(authErr)) {
                // Non-fatal: let session/new report authoritative auth status.
              }
            }
          }
        }

        const mcpServers = formatAcpMcpServers(config.resolveMcpServers?.(req) ?? [], {
          http: capabilities.mcpHttp,
          sse: capabilities.mcpSse,
        });

        const persistedAgentSessionId =
          !config.probe && !ephemeral ? config.sessionState?.get(req.sessionId, id, cwd) ?? null : null;

        let resumedSession = false;
        let session: JsonObject | undefined;

        // 1. Warm pooled process already bound to the same local session + cwd -> continue directly.
        const canReuseWarmBoundSession =
          !config.probe &&
          !ephemeral &&
          Boolean(sessionId) &&
          boundSessionKey === key &&
          (persistedAgentSessionId === sessionId || (!config.sessionState && req.history.length > 0));

        if (canReuseWarmBoundSession) {
          resumedSession = true;
          session = {
            sessionId,
            configOptions: cachedConfigOptions,
            models: cachedModelsPayload,
          };
        } else if (
          persistedAgentSessionId &&
          !config.probe &&
          !ephemeral &&
          (capabilities.supportsResume || capabilities.supportsLoad)
        ) {
          // 2. Cold process with persisted agentSessionId -> try session/resume or session/load.
          const resumeMethod = capabilities.supportsResume ? "session/resume" : "session/load";
          try {
            const resumed = await rpc(2, resumeMethod, {
              sessionId: persistedAgentSessionId,
              cwd,
              mcpServers,
            });
            sessionId =
              typeof resumed?.sessionId === "string" && resumed.sessionId.trim()
                ? resumed.sessionId
                : persistedAgentSessionId;
            boundSessionKey = key;
            resumedSession = true;
            session = resumed ?? { sessionId };
            if (Array.isArray(session.configOptions)) cachedConfigOptions = session.configOptions;
            if (session.models) cachedModelsPayload = session.models;
            config.sessionState?.set(req.sessionId, id, cwd, sessionId);
          } catch (resumeErr) {
            if (isAuthError(resumeErr)) throw resumeErr;
            config.sessionState?.clear?.(req.sessionId, id, cwd);
            emit({ type: "status", message: `ACP 原生续聊失败，已自动回退新建会话重放上下文` });
          }
        }

        // 3. Fallback / initial session creation via session/new.
        if (!resumedSession) {
          try {
            session = await rpc(2, "session/new", {
              cwd,
              mcpServers,
              ...(ephemeral && { _meta: { ephemeral: true } }),
            });
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            if (config.probe && isAuthError(error)) {
              config.probe({
                protocolVersion,
                agentName,
                agentVersion,
                authenticated: false,
                authError: msg,
                accountLabel: authAccount,
                models: [],
                launchMode: launch!.launcher,
                launchSource: launch!.source,
                diagnostics: launch!.diagnostics,
              });
              forced = true;
              return;
            }
            throw error;
          }
          if (typeof session?.sessionId !== "string" || !session.sessionId.trim()) {
            throw new Error("ACP session/new returned an invalid sessionId");
          }
          sessionId = session.sessionId;
          boundSessionKey = key;
          cachedConfigOptions = Array.isArray(session.configOptions) ? session.configOptions : [];
          cachedModelsPayload = session.models;
          if (!config.probe && !ephemeral) {
            config.sessionState?.set(req.sessionId, id, cwd, sessionId);
          }
        }

        const configOptions = Array.isArray(session?.configOptions) ? session.configOptions : cachedConfigOptions;
        const modelsPayload = session?.models ?? cachedModelsPayload;
        const option = configOptions.find(
          (o: JsonObject) =>
            (o.type === "select" || o.type === undefined) && (o.category === "model" || o.id === "model"),
        );
        const optionModels: string[] = Array.isArray(option?.options)
          ? option.options
              .map((o: JsonObject) => (typeof o?.value === "string" ? o.value : ""))
              .filter(Boolean)
          : [];
        const advertisedModels: string[] = Array.isArray(modelsPayload?.availableModels)
          ? modelsPayload.availableModels
              .map((m: JsonObject) => (typeof m?.modelId === "string" ? m.modelId : ""))
              .filter(Boolean)
          : [];
        const discoveredModels = optionModels.length ? optionModels : advertisedModels;
        if (discoveredModels.length) {
          knownModels = discoveredModels;
          config.onModelsDiscovered?.(discoveredModels);
        }
        const currentModel =
          (typeof option?.currentValue === "string" && option.currentValue) ||
          (typeof modelsPayload?.currentModelId === "string" && modelsPayload.currentModelId) ||
          undefined;
        const accountLabel = extractAccountLabel(session, authAccount);

        if (config.probe) {
          config.probe({
            protocolVersion,
            agentName,
            agentVersion,
            authenticated: true,
            accountLabel,
            currentModel,
            models: discoveredModels,
            launchMode: launch!.launcher,
            launchSource: launch!.source,
            diagnostics: launch!.diagnostics,
          });
          forced = true;
          return;
        }

        const requested = req.model?.trim() || defaultModel;
        const mapped =
          requested && config.modelMapping && Object.hasOwn(config.modelMapping, requested)
            ? config.modelMapping[requested]
            : requested;
        const { model, effort } = normalizeModelAndEffort(mapped, req.reasoningEffort, optionModels);

        if (model && option) {
          try {
            await rpc(4, "session/set_config_option", { sessionId, configId: option.id, value: model });
          } catch (configErr) {
            if (isAuthError(configErr)) throw configErr;
            emit({ type: "status", message: `模型 "${model}" 未被 Agent 接受，已回退使用默认配置继续对话` });
          }
        }
        const thoughtOption = configOptions.find(
          (o: JsonObject) =>
            (o.type === "select" || o.type === undefined) &&
            (o.category === "thought_level" || o.id === "thought_level" || o.id === "reasoning_effort"),
        );
        if (effort && thoughtOption) {
          const allowedEfforts: string[] = Array.isArray(thoughtOption.options)
            ? thoughtOption.options
                .map((o: JsonObject) => (typeof o?.value === "string" ? o.value : ""))
                .filter(Boolean)
            : [];
          if (!allowedEfforts.length || allowedEfforts.includes(effort)) {
            try {
              await rpc(5, "session/set_config_option", { sessionId, configId: thoughtOption.id, value: effort });
            } catch (effortErr) {
              if (isAuthError(effortErr)) throw effortErr;
              emit({ type: "status", message: `推理强度 "${effort}" 未被 Agent 接受，已回退默认配置` });
            }
          }
        }

        const promptBlocks = buildPromptBlocks(req, {
          includeHistory: !resumedSession,
          supportsImage: capabilities.supportsImage,
        });
        const result = await rpc(3, "session/prompt", { sessionId, prompt: promptBlocks });
        if (result.usage) emitUsage(result.usage, emit);
        return result.stopReason;
      }

      let signalled = false;
      let reason: string | undefined;
      const exited = proc.exited.then(async (code) => {
        turnPermissionAbort.abort();
        if (!isWindows && signal(-proc.pid, "SIGTERM")) {
          await Bun.sleep(200);
          signal(-proc.pid, "SIGKILL");
        }
        if (!(await waitBriefly(stdout, 250))) await reader.cancel();
        return code;
      });
      const alive = () => proc.exitCode === null && !proc.signalCode && !failure && !stdoutEnded;
      const kill = async () => {
        forced = true;
        turnPermissionAbort.abort();
        collectDescendants(proc.pid, runId, descendants);
        for (const child of descendants) signal(child, "SIGKILL");
        if (proc.exitCode === null && !proc.signalCode) terminateProcessTree(proc.pid, true);
        stdinClosed = true;
        proc.stdin.end();
        await exited;
        await stdout;
        if (!(await waitBriefly(stderr, 250))) await errors.cancel();
        await stderr;
      };
      return resume(req, emit);
      async function resume(request: RunRequest, listener: Emit) {
        req = request;
        emit = listener;
        tools.clear();
        turnPermissionAbort = new AbortController();
        req.signal.addEventListener("abort", cancel, { once: true });
        let parked = false;
        try {
          reason = await exchange();
          if (pooled && !disposed && alive() && !req.signal.aborted && reason !== "cancelled" && reason !== "error") {
            parked = pool.put(key, { kill, alive, resume }, policy!);
          }
        } catch (error) {
          failure = error;
          turnPermissionAbort.abort();
        } finally {
          clearTimeout(timer);
          req.signal.removeEventListener("abort", cancel);
        }
        if (parked) return emit({ type: "done", finishReason: reason });
        const running = () => proc.exitCode === null && !proc.signalCode;
        collectDescendants(proc.pid, runId, descendants);
        for (const child of [...descendants].reverse()) signal(child, "SIGTERM");
        if (descendants.size && running()) await Bun.sleep(20);
        if (!forced) {
          await Bun.sleep(10);
          const flushed = await waitBriefly(flushReplies().catch(fail), config.graceMs ?? 1500);
          if (!flushed)
            interrupt(new Error(buffer ? "Incomplete ACP frame at drain timeout" : "ACP stdin flush timeout"));
        }
        stdinClosed = true;
        proc.stdin.end();
        if (!forced) await waitBriefly(exited, 250);
        if (isWindows) {
          if (running()) signalled = terminateProcessTree(proc.pid, false);
          if (running()) {
            await Bun.sleep(200);
            if (running()) signalled = terminateProcessTree(proc.pid, true) || signalled;
          }
        } else {
          collectDescendants(proc.pid, runId, descendants);
          for (const child of [...descendants].reverse()) signal(child, "SIGTERM");
          if (running()) signalled = signal(proc.pid, "SIGTERM");
          if (signalled || descendants.size) {
            await Bun.sleep(200);
            for (const child of [...descendants].reverse()) signal(child, "SIGKILL");
            if (running()) signal(proc.pid, "SIGKILL");
          }
        }
        await reader.cancel();
        await stdout;
        const code = await exited;
        if (!(await waitBriefly(stderr, 250))) {
          await errors.cancel();
          await stderr;
        }
        if (req.signal.aborted) return emit({ type: "done", finishReason: "aborted" });
        const killed =
          signalled &&
          (isWindows
            ? proc.signalCode !== null || code !== 0
            : proc.signalCode === "SIGTERM" || proc.signalCode === "SIGKILL");
        if (failure || (!killed && code !== 0)) {
          const message = failure instanceof Error ? failure.message : failure;
          const exit = !killed && code !== 0 ? `ACP exited with code ${code}` : "";
          throw new Error([message, exit, diagnostic.trim()].filter(Boolean).join("\n"));
        }
        emit({ type: "done", finishReason: reason === "cancelled" ? "aborted" : reason });
      }
    },
  };
}
