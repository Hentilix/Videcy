import { AsyncLocalStorage } from "node:async_hooks";
import type { AgentBackend, KernelView, RunHookContext, RunRequest, UnifiedEvent, UsageInfo, VidecyPlugin } from "../src/core/types";

export interface CouncilMember {
  name?: string;
  backendId: string;
  model?: string;
  instructions?: string;
}

export interface MultiOpinionConfig {
  members?: CouncilMember[];
  timeoutMs?: number;
}

const compareUsage = "用法：/compare <backendA,backendB[,...]> <prompt>";
const councilUsage = "用法：/council <prompt>";
const guide = [
  "请在 user:multi-opinion 的配置中添加评审角色，例如",
  "```json",
  '{"members":[{"name":"架构师","backendId":"local:harness","instructions":"检查模块边界"}],"timeoutMs":30000}',
  "```",
].join("\n");

function parseConfig({members = [], timeoutMs = 30000}: MultiOpinionConfig) {
  const invalidConfig: string[] = [];
  const valid: CouncilMember[] = [];
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    invalidConfig.push("timeoutMs 必须是有限正数，已使用 30000。");
    timeoutMs = 30000;
  }
  if (!Array.isArray(members)) {
    invalidConfig.push("members 必须是数组。");
  } else {
    for (const [i, member] of members.entries()) {
      if (!member || typeof member !== "object" || Object.getPrototypeOf(member) !== Object.prototype ||
          typeof member.backendId !== "string" || !member.backendId.trim() ||
          (member.name !== undefined && typeof member.name !== "string") ||
          (member.model !== undefined && typeof member.model !== "string") ||
          (member.instructions !== undefined && typeof member.instructions !== "string")) {
        invalidConfig.push(`members[${i}] 无效，需提供非空 backendId，name、model、instructions 仅支持字符串。`);
        continue;
      }
      valid.push({...member, backendId: member.backendId.trim()});
    }
  }
  return {members: valid, timeoutMs, invalidConfig};
}

function message(error: unknown): string {
  try {
    const text = error instanceof Error ? error.message : error;
    return typeof text === "string" ? text : "未知错误";
  } catch {
    // A backend can throw an Error whose message accessor itself throws.
    return "Unknown error";
  }
}

async function available(backend: AgentBackend, signals: AbortSignal[], timeoutMs: number) {
  if (signals.some(s => s.aborted)) return false;
  let probe: boolean | Promise<boolean>;
  try {
    probe = backend.available();
  } catch {
    return false;
  }
  if (typeof probe === "boolean") return probe;
  const stopped = Promise.withResolvers<false | "timeout">();
  const cleanup = listenForAbort(signals, () => stopped.resolve(false));
  const clear = scheduleTimeout(timeoutMs, () => stopped.resolve("timeout"));
  try {
    if (signals.some(s => s.aborted)) stopped.resolve(false);
    return await Promise.race([probe.catch(() => false), stopped.promise]);
  } finally {
    clear();
    cleanup();
  }
}

function role(member: CouncilMember, index: number) {
  return member.name?.trim() || `角色 ${index + 1}`;
}

function listenForAbort(signals: AbortSignal[], cancel: (reason: unknown) => void) {
  const abort = (event: Event) => cancel((event.target as AbortSignal).reason);
  for (const signal of signals) signal.addEventListener("abort", abort);
  return () => {
    for (const signal of signals) signal.removeEventListener("abort", abort);
  };
}

async function preflightBackends(kernel: KernelView, members: CouncilMember[], signals: AbortSignal[], timeoutMs: number, inspect = false) {
  const backends = new Map<string, AgentBackend>();
  const missing: string[] = [];
  const unavailable = new Map<string, string>();
  const cancelled = () => signals.some(s => s.aborted);
  if (!cancelled()) {
    for (const id of new Set(members.map(m => m.backendId))) {
      const backend = kernel.getBackend(id);
      if (backend) backends.set(id, backend);
      else missing.push(id);
    }
  }
  if (!cancelled() && (inspect || !missing.length)) {
    const ids = [...backends.keys()];
    const results = await Promise.all(ids.map(id => available(backends.get(id)!, signals, timeoutMs)));
    results.forEach((status, i) => {
      if (status !== true) unavailable.set(ids[i], status === "timeout" ? "探测超时" : "不可用");
    });
  }
  return {backends, missing, unavailable};
}

function scheduleTimeout(ms: number, expire: () => void) {
  const max = 2_147_483_647;
  let timer: ReturnType<typeof setTimeout>;
  function schedule(remaining: number) {
    timer = remaining > max
      ? setTimeout(() => schedule(remaining - max), max)
      : setTimeout(expire, remaining);
  }
  schedule(ms);
  return () => clearTimeout(timer);
}

function mergeUsage(usage: UsageInfo, next: UsageInfo) {
  for (const key of ["inputTokens", "outputTokens", "cachedInputTokens", "costUsd", "contextTokens", "contextWindow"] as const) {
    const value = next[key];
    if (value === undefined || !Number.isFinite(value) || value < 0) continue;
    usage[key] = key === "contextTokens" || key === "contextWindow" ? value : (usage[key] ?? 0) + value;
  }
}

interface LaneResult {
  text: string;
  usage: UsageInfo;
  durationMs: number;
  status: "ok" | "error" | "timeout" | "aborted";
  error?: string;
}

async function executeLane(backend: AgentBackend, request: Omit<RunRequest, "signal">, signals: AbortSignal[], timeoutMs: number) {
  const laneController = new AbortController();
  const stopped = Promise.withResolvers<void>();
  const start = performance.now();
  const result: LaneResult = {text: "", usage: {}, durationMs: 0, status: "ok"};
  let settled = false;
  function stop(status: "timeout" | "aborted", reason: unknown) {
    if (settled) return;
    settled = true;
    result.status = status;
    result.error = message(reason);
    laneController.abort(reason);
    stopped.resolve();
  }
  function emit(event: UnifiedEvent) {
    if (settled) return;
    if (event.type === "text_delta") result.text += event.text;
    if (event.type === "usage") mergeUsage(result.usage, event);
    if (event.type === "error") {
      result.status = "error";
      result.error = event.message;
    }
  }
  const cleanup = listenForAbort(signals, reason => stop("aborted", reason));
  const clear = scheduleTimeout(timeoutMs, () => stop("timeout", new Error(`超时（${timeoutMs} ms）`)));
  try {
    const aborted = signals.find(s => s.aborted);
    if (aborted) stop("aborted", aborted.reason);
    else {
      // The race keeps a rejection handler on the backend even after cancellation.
      const work = backend.run({...request, signal: laneController.signal}, emit);
      await Promise.race([work, stopped.promise]);
    }
  } catch (error) {
    if (!settled) {
      result.status = "error";
      result.error = message(error);
    }
  } finally {
    settled = true;
    clear();
    cleanup();
    result.durationMs = Math.round(performance.now() - start);
  }
  return result;
}

function closeFence(text: string) {
  let open = "";
  for (const line of text.split(/\r?\n/)) {
    const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (!match) continue;
    const [, fence, rest] = match;
    if (open) {
      if (fence.startsWith(open) && !rest.trim()) open = "";
    } else if (fence[0] === "~" || !rest.includes("`")) {
      open = fence;
    }
  }
  return open ? text + (text.endsWith("\n") ? "" : "\n") + open : text;
}

function report(members: CouncilMember[], results: LaneResult[], council: boolean) {
  const lines = [council ? "## 多角色协作评审" : "## 多订阅并发对比", "",
    `| ${council ? "角色 | " : ""}后端 | 状态 | 耗时 | Token |`,
    council ? "| --- | --- | --- | --- | --- |" : "| --- | --- | --- | --- |"];
  const sections: string[] = [];
  results.forEach(({status, durationMs, usage, error, text}, i) => {
    const member = members[i];
    const labels = council ? [role(member, i), member.backendId] : [member.backendId];
    const cells = labels.map(label => label.replace(/[\r\n]+/g, " ").replace(/\|/g, "\\|"));
    const tokens = usage.inputTokens === undefined && usage.outputTokens === undefined
      ? "—" : (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
    lines.push(`| ${cells.join(" | ")} | ${status} | ${durationMs} ms | ${tokens} |`);
    sections.push("", `### ${i + 1}. ${cells.join(" · ")}`, "");
    if (error) sections.push(closeFence(`错误：${error}`), "");
    sections.push(text.trim() ? closeFence(text) : "(空回复)");
  });
  return [...lines, ...sections].join("\n");
}

export default {
  name: "user:multi-opinion",
  description: "多订阅并发对比与自定义多角色评审",
  setup(ctx) {
    const {members, timeoutMs, invalidConfig} = parseConfig(ctx.getConfig<MultiOpinionConfig>());
    const pluginController = new AbortController();
    const pendingRuns = new Map<symbol, {runCtx: RunHookContext; cmdName: string; rawArgs: string; normalizedArgs: string}>();
    const requestIds = new WeakMap<RunRequest, symbol>();
    // Keep only an ID in the async chain, never the turn history or signal.
    const activeHandoff = new AsyncLocalStorage<symbol>();
    function pendingId({request, metadata}: Pick<RunHookContext, "request" | "metadata">) {
      const id = metadata.multiOpinionRun;
      return typeof id === "symbol" ? id : requestIds.get(request);
    }
    const unloaded = "插件 user:multi-opinion 已卸载，本次命令已取消。";
    ctx.effect(() => () => {
      pluginController.abort(new Error("Plugin unloaded"));
      for (const {runCtx} of pendingRuns.values()) runCtx.shortCircuitResponse ??= unloaded;
      activeHandoff.disable();
      pendingRuns.clear();
    });

    // Preserve whitespace and turn context while leaving dispatch to slash-commands.
    ctx.onBeforeRun(runCtx => {
      const match = /^\/(compare|council|workflows)(?:\s+([\s\S]*))?$/i.exec(runCtx.request.prompt.trim());
      if (!match) return;
      if (pluginController.signal.aborted) {
        runCtx.shortCircuitResponse ??= unloaded;
        return;
      }
      const id = Symbol();
      runCtx.metadata.multiOpinionRun = id;
      requestIds.set(runCtx.request, id);
      const rawArgs = match[2] ?? "";
      pendingRuns.set(id, {runCtx, cmdName: match[1].toLowerCase(), rawArgs, normalizedArgs: rawArgs.replace(/\s+/g, " ")});
    }, 5);
    ctx.onBeforeRun(runCtx => {
      const id = pendingId(runCtx);
      if (id && pendingRuns.has(id) && runCtx.shortCircuitResponse === undefined) activeHandoff.enterWith(id);
    }, 9);
    ctx.onAfterRun(run => {
      const id = pendingId(run);
      if (!id) return;
      pendingRuns.delete(id);
      requestIds.delete(run.request);
      delete run.metadata.multiOpinionRun;
    });

    function consume(name: string, args: string, sessionId: string, cwd: string) {
      const handoff = activeHandoff.getStore();
      if (!handoff) return;
      const entry = pendingRuns.get(handoff);
      if (!entry || entry.cmdName !== name || entry.normalizedArgs !== args) return;
      const {request} = entry.runCtx;
      if (request.sessionId !== sessionId || request.cwd !== cwd) return;
      pendingRuns.delete(handoff);
      return {request, rawArgs: entry.rawArgs};
    }

    for (const name of ["compare", "council"]) {
      const council = name === "council";
      ctx.registerCommand({
        name,
        description: council ? "并发征集各评审角色的独立意见" : "并发对比多个订阅后端的回复",
        async run(args, {sessionId, cwd, kernel}) {
          try {
            const entry = consume(name, args, sessionId, cwd);
            const parent = entry?.request;
            let targets = members;
            let prompt = (entry?.rawArgs ?? args).trim();
            if (council) {
              if (!members.length) return [guide, ...invalidConfig].join("\n\n");
              if (!prompt) return councilUsage;
            } else {
              const match = /^(\S+)\s+([\s\S]+)$/.exec(prompt);
              if (!match) return compareUsage;
              const ids = new Set(match[1].split(",").map(id => id.trim()).filter(Boolean));
              if (ids.size < 2) return "请指定至少两个不同的后端。";
              targets = [...ids].map(backendId => ({backendId}));
              prompt = match[2];
            }
            const signals = [pluginController.signal];
            if (parent) signals.push(parent.signal);
            const {backends, missing, unavailable} = await preflightBackends(kernel, targets, signals, timeoutMs);
            if (signals.some(s => s.aborted)) return "请求已取消。";
            if (missing.length) return "未注册的后端：" + missing.join(", ");
            if (unavailable.size) return "不可用的后端：" + [...unavailable].map(([id, reason]) =>
              reason === "不可用" ? id : `${id}（${reason}）`).join(", ");

            const results = await Promise.all(targets.map(member => {
              const backend = backends.get(member.backendId)!;
              return executeLane(backend, {
                sessionId, cwd, prompt, backendId: backend.id, branch: structuredClone(parent?.branch),
                history: parent ? structuredClone(parent.history) : [],
                systemPrompt: member.instructions?.trim() || parent?.systemPrompt || "",
                model: member.model?.trim() || undefined,
              }, signals, timeoutMs);
            }));
            return report(targets, results, council);
          } catch (error) {
            return `/${name} 执行失败：${message(error)}`;
          }
        },
      });
    }

    ctx.registerCommand({
      name: "workflows",
      description: "查看多角色配置、超时和后端状态",
      async run(args, {sessionId, cwd, kernel}) {
        try {
          const parent = consume("workflows", args, sessionId, cwd)?.request;
          const signals = [pluginController.signal];
          if (parent) signals.push(parent.signal);
          const lines = [compareUsage, councilUsage, `timeoutMs = ${timeoutMs}`];
          if (!members.length) return [...lines, guide, ...invalidConfig].join("\n\n");
          const {backends, unavailable} = await preflightBackends(kernel, members, signals, timeoutMs, true);
          if (signals.some(s => s.aborted)) return "请求已取消。";
          members.forEach((member, i) => {
            const state = !backends.has(member.backendId) ? "未注册" : "已注册，" + (unavailable.get(member.backendId) ?? "可用");
            const instructions = member.instructions?.trim().replace(/\s+/g, " ");
            lines.push([`- ${role(member, i)}`, member.backendId, state,
              member.model?.trim(), instructions?.slice(0, 100)].filter(Boolean).join(" · "));
          });
          return [...lines, ...invalidConfig].join("\n\n");
        } catch (error) {
          return "工作流查询失败：" + message(error);
        }
      },
    });
  },
} satisfies VidecyPlugin;
