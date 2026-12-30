import { statSync } from "node:fs";
import { resolve } from "node:path";
import { resolveShellCommand, isPathInside, isWindows, terminateProcessTree } from "./process";
import { createStreamRedactor, redactText } from "./redaction";
import type { SessionStore } from "./store";
import type { HookEvent, HookLogRecord, LifecycleHookRecord } from "./types";

export const MAX_HOOKS = 100;
const events = ["before_run", "after_run", "session_created", "after_compact","tool_before","tool_after","tool_error"] as const;
type HookData = Omit<LifecycleHookRecord, "id" | "createdAt" | "updatedAt">;
type HookContext = { toolName?:string;prompt?:string; sessionId?: string; workspacePath: string; signal?: AbortSignal };
type Result = Pick<HookLogRecord, "output" | "exitCode" | "status"> & { truncated?: boolean };

export class HookError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 = 400,
  ) {
    super(message);
  }
}

export function hookEvent(value: unknown): HookEvent {
  if (!events.includes(value as HookEvent)) throw new HookError("无效的钩子事件");
  return value as HookEvent;
}

function text(raw: unknown, field: string, max: number) {
  if (typeof raw !== "string" || !raw.trim() || raw.trim().length > max || raw.includes("\0"))
    throw new HookError(field + " 须为 1.." + max + " 字符的文本");
  return raw.trim();
}

function fields(raw: unknown) {
  const keys = ["matcher","name", "event", "actionType", "workspaceFilter", "promptText", "command", "timeoutMs", "enabled"];
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).some((k) => !keys.includes(k)))
    throw new HookError("无效的钩子字段");
  return raw as Record<string, unknown>;
}

function compileMatcher(pattern: string) {
  // Conservatively exclude repeated groups containing quantifiers or alternatives.
  const groups: boolean[] = [];
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "\\") { i++; continue; }
    if (inClass) { if (c === "]") inClass = false; continue; }
    if (c === "[") { inClass = true; continue; }
    if (c === "(") {
      groups.push(false);
      if (pattern[i + 1] === "?") i++;
    } else if (c === ")") {
      const risky = groups.pop();
      if (risky && /^[+*?{]/.test(pattern.slice(i + 1))) throw new HookError("不支持重复分组内的量词或分支");
      if (risky && groups.length) groups[groups.length - 1] = true;
    } else if (groups.length && /[|+*?{]/.test(c!)) {
      groups[groups.length - 1] = true;
    }
  }
  try {
    return new RegExp(pattern);
  } catch (error) {
    if (error instanceof SyntaxError) throw new HookError("无效的正则表达式");
    throw error;
  }
}

export function normalizeHookInput(raw: unknown, secrets: readonly string[] = []): HookData {
  const input = fields(raw);
  const { actionType, enabled = true, timeoutMs = 5000, workspaceFilter } = input;
  const name = text(input.name, "name", 120);
  const event = hookEvent(input.event);
  if (typeof enabled !== "boolean") throw new HookError("enabled 必须为布尔值");
  if (typeof timeoutMs !== "number" || !Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 15000)
    throw new HookError("超时须为 100..15000 毫秒的整数");
  if (actionType !== "command" && actionType !== "inject_prompt") throw new HookError("无效的钩子动作");
  if (actionType === "inject_prompt" && event !== "before_run") throw new HookError("仅 before_run 支持注入提示");
  const filter =
    workspaceFilter == null || workspaceFilter === "" ? undefined : resolve(text(workspaceFilter, "workspaceFilter", 4096));
  if (
    filter &&
    secrets.some(
      (value) =>
        value && (filter.includes(value) || (typeof workspaceFilter === "string" && workspaceFilter.includes(value))),
    )
  )
    throw new HookError("工作区路径不能包含密钥");
  const matcher = input.matcher == null || input.matcher === "" ? undefined : text(input.matcher, "matcher", 256);
  if (matcher) compileMatcher(matcher);
  return {
    matcher,name,
    event,
    enabled,
    actionType,
    timeoutMs,
    workspaceFilter: filter,
    promptText: actionType === "inject_prompt" ? text(input.promptText, "promptText", 8000) : undefined,
    command: actionType === "command" ? text(input.command, "command", 2000) : undefined,
  };
}

export function normalizeHookPatch(
  current: LifecycleHookRecord,
  patch: unknown,
  secrets: readonly string[] = [],
): HookData {
  const { id, createdAt, updatedAt, ...data } = current;
  return normalizeHookInput({ ...data, ...fields(patch) }, secrets);
}

const marker = "\n...[truncated]";
const maxOutput = 8000;
function bounded(output: string, truncated = false) {
  return truncated || output.length > maxOutput ? output.slice(0, maxOutput - marker.length) + marker : output;
}

async function runCommand(
  hook: LifecycleHookRecord,
  cwd: string,
  env: NodeJS.ProcessEnv,
  secrets: Set<string>,
  refresh: () => void,
  signal: AbortSignal,
  windowsShell?: import("./types").WindowsShellMode,
): Promise<Result> {
  const proc = Bun.spawn(resolveShellCommand(hook.command!,{windowsShell}), {
    cwd,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    detached: !isWindows,
  });
  const readers = [proc.stdout.getReader(), proc.stderr.getReader()];
  let timedOut = false,
    truncated = false,
    output = "";
  let stopping: Promise<void> | undefined;
  async function stopTree() {
    terminateProcessTree(proc.pid, false);
    await Bun.sleep(200);
    terminateProcessTree(proc.pid, true);
    await Promise.all(readers.map((r) => r.cancel()));
  }
  const stop = () => {
    stopping ??= stopTree();
  };
  const timer = setTimeout(() => {
    timedOut = true;
    stop();
  }, hook.timeoutMs);
  signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted) stop();

  // Keep the original read order within the 64 KiB per-pipe cap. Secrets can change
  // after a prefix has already arrived or an unrelated pipe has interleaved.
  type Chunk = { stream: "stdout" | "stderr"; text: string };
  const chunks: Chunk[] = [];
  const tasks = readers.map(async (reader, index) => {
    const kind = index === 0 ? "stdout" : "stderr";
    const decoder = new TextDecoder();
    let remaining = 65536;
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        if (!stopping && !truncated) {
          chunks.push({ stream: kind, text: decoder.decode() });
        }
        return;
      }
      refresh();
      chunks.push({ stream: kind, text: decoder.decode(value.subarray(0, remaining), { stream: true }) });
      remaining -= value.byteLength;
      if (remaining <= 0) {
        truncated = true;
        await reader.cancel();
        return;
      }
    }
  });
  let exitCode: number | null = null;
  try {
    // The shell may exit while its background children still hold pipes or have redirected them.
    const exited = proc.exited.finally(() => {
      if (!stopping) terminateProcessTree(proc.pid, true);
    });
    [exitCode] = await Promise.all([exited, ...tasks]);
  } catch (error) {
    if (!stopping) {
      stop();
      throw error;
    }
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
    await stopping;
  }
  refresh();
  const merged = createStreamRedactor(secrets, (_, chunk) => {
    // Keep both byte-limited pipes intact until the final secret refresh.
    output += chunk;
  });
  // Check wire order, each pipe, and the final order after pending prefixes are released.
  const channels = {
    stdout: createStreamRedactor(secrets, merged.write),
    stderr: createStreamRedactor(secrets, merged.write),
  };
  const wire = createStreamRedactor(secrets, (kind: keyof typeof channels, chunk) => channels[kind].write(kind, chunk));
  for (const { stream, text } of chunks) wire.write(stream, text);
  // Never release unresolved secret prefixes at a byte cutoff or forced shutdown.
  if (!truncated && !stopping) {
    wire.flush();
    channels.stdout.flush();
    channels.stderr.flush();
    merged.flush();
  }
  return {
    exitCode,
    status: timedOut ? "timed_out" : stopping || exitCode !== 0 ? "error" : "ok",
    output,
    truncated,
  };
}

export class HookRunner {
  private closed = false;
  private shutdown = new AbortController();
  private running = new Map<Promise<unknown>, string | undefined>();
  constructor(
    private opts: {
      store: SessionStore;
      defaultCwd: string;
      getSystemSettings?: () => import("./types").SystemSettings;
      getPrivateEnvKeys: () => ReadonlySet<string>;
      getRedactionValues: () => readonly string[];
    },
  ) {}

  import(inputs:unknown){
    if(!Array.isArray(inputs)||!inputs.length||inputs.length+this.opts.store.countHooks()>MAX_HOOKS)throw new HookError("无效的钩子数量");
    const values=this.opts.getRedactionValues();
    return this.opts.store.importHooks(inputs.map(h=>normalizeHookInput(h,values)));
  }
  create(input: unknown) {
    if (this.opts.store.countHooks() >= MAX_HOOKS) throw new HookError("最多保存 100 个钩子");
    return this.opts.store.createHook(normalizeHookInput(input, this.opts.getRedactionValues()));
  }
  update(id: string, patch: unknown) {
    const current = this.opts.store.getHook(id);
    return current && this.opts.store.updateHook(id, normalizeHookPatch(current, patch, this.opts.getRedactionValues()));
  }
  delete(id: string) {
    return this.opts.store.deleteHook(id);
  }
  list(event?: HookEvent) {
    return this.opts.store.listHooks({ event });
  }
  listLogs(options?: { hookId?: string; limit?: number }) {
    const secrets = this.opts.getRedactionValues();
    return this.opts.store.listHookLogs(options).map((l) => ({
      ...l,
      hookName: redactText(l.hookName, secrets),
      workspacePath: l.workspacePath && redactText(l.workspacePath, secrets),
      output: bounded(redactText(l.output, secrets)),
    }));
  }

  private matching(event: HookEvent, path: string,subject?:string) {
    return this.closed
      ? []
      : this.opts.store
          .listHooks({ event, enabledOnly: true })
          .filter((h) => (!h.workspaceFilter || isPathInside(h.workspaceFilter, path))&&(!h.matcher||compileMatcher(h.matcher).test(subject??path)));
  }
  hasActiveBeforeRun(workspacePath: string) {
    return this.matching("before_run", workspacePath).length > 0;
  }

  private async execute(h: LifecycleHookRecord, ctx: HookContext) {
    const started = Date.now();
    const secrets = new Set(this.opts.getRedactionValues());
    const refresh = () => {
      if (!this.closed) for (const value of this.opts.getRedactionValues()) secrets.add(value);
    };
    let result: Result;
    try {
      if (h.actionType === "inject_prompt") {
        result = { status: "injected", output: redactText(h.promptText!, secrets), exitCode: null };
      } else {
        const keys = new Set([...this.opts.getPrivateEnvKeys()].map((key) => key.toUpperCase()));
        const env: NodeJS.ProcessEnv = {};
        for (const [key, value] of Object.entries(process.env)) {
          if (!keys.has(key.toUpperCase())) env[key] = value;
        }
        if(ctx.toolName)env.VIDECY_TOOL_NAME=ctx.toolName;
        env.VIDECY_HOOK_EVENT = h.event;
        env.VIDECY_SESSION_ID = ctx.sessionId ?? "";
        env.VIDECY_WORKSPACE = ctx.workspacePath;
        const cwd = statSync(ctx.workspacePath, { throwIfNoEntry: false })?.isDirectory()
          ? ctx.workspacePath
          : this.opts.defaultCwd;
        const signal = ctx.signal ? AbortSignal.any([ctx.signal, this.shutdown.signal]) : this.shutdown.signal;
        result = await runCommand(h, cwd, env, secrets, refresh, signal, this.opts.getSystemSettings?.().windowsShell);
      }
    } catch (error) {
      result = { status: "error", exitCode: null, output: error instanceof Error ? error.message : String(error) };
    }
    if (!this.closed) {
      refresh();
      return {
        status: result.status,
        exitCode: result.exitCode,
        hookId: h.id,
        hookName: redactText(h.name, secrets),
        event: h.event,
        actionType: h.actionType,
        sessionId: ctx.sessionId,
        workspacePath: redactText(ctx.workspacePath, secrets),
        durationMs: Date.now() - started,
        output: bounded(redactText(result.output, secrets), result.truncated),
      };
    }
    return null;
  }

  private async track<T>(task: Promise<T>, sessionId?: string) {
    this.running.set(task, sessionId);
    try {
      return await task;
    } finally {
      this.running.delete(task);
    }
  }

  private async run(event: HookEvent, ctx: HookContext, injections?: string[]) {
    const logs: HookLogRecord[] = [];
    for (const hook of this.matching(event, ctx.workspacePath,ctx.toolName??ctx.prompt)) {
      if (this.closed || ctx.signal?.aborted) break;
      const entry = await this.execute(hook, ctx);
      if (!entry || this.closed) break;
      if (entry.status === "injected") injections?.push(entry.output);
      try {
        logs.push(this.opts.store.appendHookLog(entry));
      } catch (error) {
        if(event==="tool_before")throw error;
        const message = error instanceof Error ? error.message : String(error);
        console.warn("Lifecycle hook log write failed:", redactText(message, this.opts.getRedactionValues()));
      }
    }
    return logs;
  }
  async runToolBefore(ctx:HookContext){
    const logs=await this.trigger("tool_before",ctx);
    return logs.find(l=>l.status!=="ok");
  }
  async runBeforeRun(ctx: HookContext & { sessionId: string }) {
    const injections: string[] = [];
    await this.track(this.run("before_run", ctx, injections), ctx.sessionId);
    return { injectedPrompt: injections.join("\n\n") };
  }
  trigger(event: Exclude<HookEvent, "before_run">, ctx: HookContext) {
    return this.track(this.run(event, ctx), ctx.sessionId);
  }
  triggerAsync(event: Exclude<HookEvent, "before_run">, ctx: HookContext) {
    void this.trigger(event, ctx).catch((error) => console.error("Lifecycle hook failed", error));
  }
  async waitForSession(sessionId: string) {
    await Promise.all([...this.running].filter(([, id]) => id === sessionId).map(([task]) => task));
  }
  async testHook(id: string, ctx: HookContext) {
    if (this.closed) return null;
    const hook = this.opts.store.getHook(id);
    if (!hook) return null;
    const entry = await this.track(this.execute(hook, ctx), ctx.sessionId);
    if (!entry || this.closed) return null;
    const log = this.opts.store.appendHookLog(entry);
    return { log, ...(log.status === "injected" && { injectedPrompt: log.output }) };
  }
  async close() {
    this.closed = true;
    this.shutdown.abort();
    if (this.running.size) await Promise.race([Promise.allSettled(this.running.keys()), Bun.sleep(1000)]);
  }
}
