import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { contextHistory, formatAttachmentsSummary } from "../core/context";
import { buildSpawnCommand, isWindows, resolveExecutable, terminateProcessTree, writeStdinFrame } from "../core/process";
import type { ChatSettings, AgentBackend, RunRequest, UnifiedEvent, UsageInfo } from "../core/types";

export interface AcpProbeResult {
  protocolVersion: number;
  agentName?: string;
  agentVersion?: string;
  authenticated: boolean;
  authError?: string;
  accountLabel?: string;
  currentModel?: string;
  models: string[];
}

export interface AcpBackendConfig {
  id: string;
  name: string;
  description: string;
  command: string;
  args?: string[];
  defaultModel?: string;
  models?: string[];
  env?: Record<string, string>;
  graceMs?: number;
  handshakeTimeoutMs?: number;
  enabled?: boolean;
  modelMapping?: Record<string, string>;
  resolveEnv?: () => Record<string, string>;
  resolvePoolPolicy?: () => PoolPolicy;
  pool?: AcpIdlePool;
  probe?: (info: AcpProbeResult) => void;
  onModelsDiscovered?: (models: string[]) => void;
}

type Emit = (event: UnifiedEvent) => void;
type ToolMeta = Map<string, { name: string; input: unknown }>;
type JsonObject = Record<string, any>;

function promptText(req: RunRequest) {
  const history = contextHistory(req.backendId, req.history);
  const sections: string[] = [];
  if (req.systemPrompt.trim()) sections.push(`[System Instructions]\n${req.systemPrompt.trim()}`);
  if (history.length) {
    const transcript = history
      .map((m) => `${m.role.toUpperCase()}${m.backendId ? `(${m.backendId})` : ""}: ${[m.content, formatAttachmentsSummary(m.meta?.attachments)].filter(Boolean).join("\n")}`)
      .join("\n\n");
    sections.push(`[Previous Thread Context]\n${transcript}`);
  }
  const prompt = [req.prompt, formatAttachmentsSummary(req.attachments)].filter(Boolean).join("\n");
  if (!sections.length) return prompt;
  sections.push(`[Current User Request]\n${prompt}`);
  return sections.join("\n\n---\n\n");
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
  // A detached child can be reparented before the agent's exit is observable.
  // Match complete environment entries, never process names or command lines.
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
        // Other users' and already-exited processes may be unreadable.
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "ESRCH" && code !== "EPERM" && code !== "EACCES") {
          console.warn("ACP process inspection failed", entry, code);
        }
      }
    }
  } catch (error) {
    // Enumeration failure must not prevent pipe closure or direct/group termination.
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
export function createAcpBackend(config: AcpBackendConfig): AgentBackend & { dispose: () => void; setModels: (models: string[]) => void } {
  const pool = config.pool ?? new AcpIdlePool();
  let disposed = false;
  let knownModels = config.models ? [...config.models] : undefined;
  const { id, name, description, command, defaultModel } = config;
  const resolveCmd = () => resolveExecutable(command);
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
      pool.clear(id);
    },
    available: () => config.enabled !== false && resolveCmd() !== null,
    async run(req, emit) {
      const aborted = () => emit({ type: "done", finishReason: "aborted" });
      if (req.signal.aborted) return aborted();
      const cwd = resolve(req.cwd);
      if (config.enabled === false || disposed) throw new Error("ACP provider disabled");
      const policy = config.resolvePoolPolicy?.();
      const ephemeral =
        (req.scheduled ? policy?.codexEphemeralScheduled : policy?.codexEphemeralChats) &&
        (id === "acp:codex" || /(^|[\\/])codex-acp(\.(exe|cmd|bat))?$/i.test(command));
      const pooled = policy && !config.probe && !ephemeral && !/^(sidechat|optimize|utility):/.test(req.sessionId);
      const key = [id, req.sessionId, cwd].join("\0");
      const idle = pooled && pool.take(key);
      if (idle) return idle.resume(req, emit);
      emit({ type: "status", message: `Starting ${name}…` });
      if (req.signal.aborted) return aborted();
      const resolved = resolveCmd();
      if (!resolved) {
        throw new Error(`未找到本地 ACP 命令 "${command}"，请确认已安装或在高级设置中检查命令路径。`);
      }
      const runId = crypto.randomUUID();
      const spawnArgs = [...(config.args ?? []), ...(ephemeral ? ["--ephemeral"] : [])];
      const proc = Bun.spawn(buildSpawnCommand(resolved, spawnArgs), {
        cwd,
        env: { ...(config.resolveEnv?.() ?? process.env), ...config.env, VIDECY_ACP_RUN_ID: runId },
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
      let sessionId: string | undefined;
      let authAccount: string | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let forced = false;
      let stdinClosed = false;
      let failure: unknown;
      let pending: ({ id: number; method: string } & ReturnType<typeof Promise.withResolvers<JsonObject>>) | undefined;
      function fail(error: unknown) {
        failure ??= error;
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
        // Finish the current write batch and let already queued stdout reads enqueue replies.
        let batch: Promise<void>;
        do {
          batch = writing;
          await batch;
          if (buffer && !stdoutEnded) await Bun.sleep(5);
        } while (!stdinClosed && (batch !== writing || (buffer && !stdoutEnded)));
      }

      function cancel() {
        clearTimeout(timer);
        const force = () => interrupt(new Error("ACP aborted"));
        if (!sessionId) return force();
        // A cooperative agent may exit immediately and orphan detached children.
        collectDescendants(proc.pid, runId, descendants);
        void send({ method: "session/cancel", params: { sessionId } }).catch(force);
        timer = setTimeout(force, config.graceMs ?? 1500);
      }

      async function reverse({ id, method, params }: JsonObject) {
        if (method !== "session/request_permission") {
          return send({ id, error: { code: -32601, message: "Method not found" } });
        }
        const options: JsonObject[] = params?.options ?? [];
        const reject = options.find((o) => o.kind === "reject_once") ?? options.find((o) => o.kind === "reject_always");
        const outcome = reject ? { outcome: "selected", optionId: reject.optionId } : { outcome: "cancelled" };
        await send({ id, result: { outcome } });
        emit({ type: "status", message: "ACP 非交互模式已自动拒绝权限请求" });
      }

      // The handshake is sequential. Agent requests have a separate ID space
      // and can arrive even while stdin is backpressured or the last RPC has resolved.
      const reader = proc.stdout.getReader();
      let stdoutEnded = false;
      function dispatch(frame: JsonObject) {
        if (frame.method) {
          if ("id" in frame) {
            if (!stdinClosed) void reverse(frame).catch(fail);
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
        const { method, resolve, reject } = pending;
        pending = undefined;
        clearTimeout(timer);
        if (!frame.error) resolve(frame.result);
        else if (method === "session/set_config_option" && frame.error.code === -32601) resolve({});
        else {
          const err = new Error(`ACP ${method} (${frame.error.code}): ${frame.error.message}`) as Error & {
            acpCode?: number;
          };
          err.acpCode = frame.error.code;
          reject(err);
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

      function rpc(id: number, method: string, params: JsonObject): Promise<JsonObject> {
        req.signal.throwIfAborted();
        if (failure) throw failure;
        if (stdoutEnded) throw new Error(`Unexpected EOF during ACP ${method}`);
        if (method !== "session/prompt") {
          timer = setTimeout(() => interrupt(new Error(`ACP ${method} timeout`)), config.handshakeTimeoutMs ?? 25000);
        }
        pending = { id, method, ...Promise.withResolvers<JsonObject>() };
        void send({ id, method, params }).catch(fail);
        return pending.promise;
      }

      async function exchange() {
        let protocolVersion = 1;
        let agentName: string | undefined;
        let agentVersion: string | undefined;
        if (!sessionId) {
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
        }
        // Replay durable Videcy history in a fresh agent session on each warm process.
        let session: JsonObject;
        try {
          session = await rpc(2, "session/new", {
            cwd,
            mcpServers: [],
            ...(ephemeral && { _meta: { ephemeral: true } }),
          });
        } catch (error) {
          const acpCode = (error as { acpCode?: number }).acpCode;
          const msg = error instanceof Error ? error.message : String(error);
          if (
            config.probe &&
            (acpCode === -32000 || /auth|login|sign[\s-]?in|unauthenticated|unauthorized|credential/i.test(msg))
          ) {
            config.probe({
              protocolVersion,
              agentName,
              agentVersion,
              authenticated: false,
              authError: msg,
              accountLabel: authAccount,
              models: [],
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

        const option = session.configOptions?.find(
          (o: JsonObject) =>
            (o.type === "select" || o.type === undefined) && (o.category === "model" || o.id === "model"),
        );
        const optionModels: string[] = Array.isArray(option?.options)
          ? option.options
              .map((o: JsonObject) => (typeof o?.value === "string" ? o.value : ""))
              .filter(Boolean)
          : [];
        const advertisedModels: string[] = Array.isArray(session.models?.availableModels)
          ? session.models.availableModels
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
          (typeof session.models?.currentModelId === "string" && session.models.currentModelId) ||
          undefined;
        const tierName =
          typeof session._meta?.antigravity?.tier?.name === "string" ? session._meta.antigravity.tier.name : undefined;
        const accountLabel = authAccount || tierName;

        if (config.probe) {
          config.probe({
            protocolVersion,
            agentName,
            agentVersion,
            authenticated: true,
            accountLabel,
            currentModel,
            models: discoveredModels,
          });
          forced = true;
          return;
        }

        const requested = req.model?.trim() || defaultModel;
        let model =
          requested && config.modelMapping && Object.hasOwn(config.modelMapping, requested)
            ? config.modelMapping[requested]
            : requested;
        let effort: string | undefined = req.reasoningEffort;
        if (model && option) {
          if (optionModels.length && !optionModels.includes(model)) {
            const bracket = model.match(/^(.+)\[(low|medium|high|xhigh|max)\]$/i);
            if (bracket && optionModels.includes(bracket[1]!)) {
              model = bracket[1]!;
              effort ??= bracket[2]!.toLowerCase();
            }
          }
          await rpc(4, "session/set_config_option", { sessionId, configId: option.id, value: model });
        }
        const thoughtOption = session.configOptions?.find(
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
            await rpc(5, "session/set_config_option", { sessionId, configId: thoughtOption.id, value: effort });
          }
        }
        const result = await rpc(3, "session/prompt", { sessionId, prompt: [{ type: "text", text: promptText(req) }] });
        if (result.usage) emitUsage(result.usage, emit);
        return result.stopReason;
      }

      let signalled = false;
      let reason: string | undefined;
      // Detached process group covers descendants that outlive the agent and inherit its pipes.
      const exited = proc.exited.then(async (code) => {
        if (!isWindows && signal(-proc.pid, "SIGTERM")) {
          await Bun.sleep(200);
          signal(-proc.pid, "SIGKILL");
        }
        // An inherited stdout must not hold a pending RPC open after agent exit.
        if (!(await waitBriefly(stdout, 250))) await reader.cancel();
        return code;
      });
      const alive = () => proc.exitCode === null && !proc.signalCode && !failure && !stdoutEnded;
      const kill = async () => {
        forced = true;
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
        req.signal.addEventListener("abort", cancel, { once: true });
        let parked = false;
        try {
          reason = await exchange();
          if (pooled && !disposed && alive() && !req.signal.aborted && reason !== "cancelled" && reason !== "error") {
            parked = pool.put(key, { kill, alive, resume }, policy!);
          }
        } catch (error) {
          failure = error;
        } finally {
          clearTimeout(timer);
          req.signal.removeEventListener("abort", cancel);
        }
        if (parked) return emit({ type: "done", finishReason: reason });
        const running = () => proc.exitCode === null && !proc.signalCode;
        collectDescendants(proc.pid, runId, descendants);
        for (const child of [...descendants].reverse()) signal(child, "SIGTERM");
        // Let the agent reap children before EOF causes it to exit.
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
          // Include children created during EOF or shutdown, even after an abrupt exit.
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
        // A SIGTERM handler can choose its own exit code. Only suppress actual signal deaths.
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
