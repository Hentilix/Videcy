import {isPathInside} from "./process";
import {realpathSync,statSync,readFileSync} from "node:fs";
import {resolve} from "node:path";
import {publicBackendId} from "./settings";
import {parseNewChatModelSpec} from "./settings-schema";
import {buildSessionContext,estimateTokens} from "./context";
import type {BackgroundRun, BackgroundGuardService, AgentSource, SessionRecord,CompactSessionOptions,UnifiedEvent} from "./types";
import type {SettingsManager} from "./settings";
import { createDeltaRedactor, omitImageData, redactText, redactToolFields, snapshotToolInput } from "./redaction";
import { AsyncLocalStorage } from "node:async_hooks";
import type { HookRunner } from "./hooks";
import { boundedRedactedText, initialSessionTitle, normalizeImageAttachments, redactMessage, resolveCompactedHistory, resolveSessionSystemPrompt } from "./context";
import type { VidecyKernel } from "./kernel";
import { usageCost,type SessionStore } from "./store";
import type {
  ActiveRunSummary, Disposable, ImageAttachment, QueuedTurn, RunManagerEventMap, RunStreamEvent, SessionRunSnapshot,
} from "./types";

type PendingTurn = QueuedTurn & { background?:boolean; backgroundSource?:AgentSource; allowTools?:boolean; scheduled?: boolean; allowedMcpServers?: string[]; attachments?: ImageAttachment[] };

export const MAX_KEEP_WORKING_ROUNDS = 3;

export interface RunSubmitInput {
  background?:boolean;
  backgroundSource?:AgentSource;
  allowTools?:boolean;
  scheduled?: boolean;
  allowedMcpServers?: string[];
  reasoningEffort?: QueuedTurn["reasoningEffort"];
  attachments?: ImageAttachment[];
  sessionId: string;
  prompt: string;
  backendId?: string;
  model?: string;
  presetId?: string;
  enqueue?: boolean;
  steer?: boolean;
}

type StreamResult = { kind: "stream"; runId: string; stream: ReadableStream<Uint8Array> };
type SubmitError = { kind: "error"; status: 400 | 404 | 409; error: string };
export type SubmitRunResult =
  | StreamResult
  | { kind: "queued"; item: QueuedTurn; queue: QueuedTurn[] }
  | { kind: "steered"; item: QueuedTurn; queue: QueuedTurn[]; cancelledRunId: string | null }
  | SubmitError;

async function checkAvailability(probe: boolean | Promise<boolean> | undefined, signal: AbortSignal) {
  const stop = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
  const interrupted = Promise.withResolvers<false>();
  const finish = () => interrupted.resolve(false);
  if (stop.aborted) finish();
  else stop.addEventListener("abort", finish, {once:true});
  try {
    const available = await Promise.race([probe, interrupted.promise]);
    signal.throwIfAborted();
    return available;
  } finally {
    stop.removeEventListener("abort", finish);
  }
}

interface ActiveRun {
  hasBackend: (id: string) => boolean;
  summary: ActiveRunSummary;
  abortController: AbortController;
  events: RunStreamEvent[];
  subscribers: Set<{ send: (event: RunStreamEvent) => void; close: () => void }>;
  secrets: Set<string>;
  getRedactionValues?: () => readonly string[];
  finished: boolean;
  done: Promise<void>;
}

const encoder = new TextEncoder();
const encode = (event: RunStreamEvent) => encoder.encode(`data: ${JSON.stringify(event)}\n\n`);

function refreshSecrets(run: ActiveRun) {
  for (const value of run.getRedactionValues?.() ?? []) run.secrets.add(value);
}

function broadcast(run: ActiveRun, event: RunStreamEvent) {
  refreshSecrets(run);
  if (event.type === "error" || event.type === "status") event = {...event,message:omitImageData(event.message)};
  if (event.type === "status") run.summary.statusLine = event.message;
  if (event.type === "source") {
    event = {...event,backendId:publicBackendId(event.backendId, [...run.secrets], run.hasBackend),
      model:event.model && redactText(event.model,run.secrets)};
    run.summary.backendId = event.backendId;
    run.summary.model = event.model;
  }
  const last = run.events.at(-1);
  if ((event.type === "text_delta" || event.type === "thinking_delta") && last?.type === event.type) {
    last.text += event.text;
  } else {
    run.events.push({ ...event });
  }
  for (const subscriber of run.subscribers) subscriber.send(event);
}

export function redactQueue(queue: QueuedTurn[], values: readonly string[], hasBackend: (id: string) => boolean) {
  return queue.map(item => !values.length && !item.attachments ? {...item} : ({
    ...item, backendId:publicBackendId(item.backendId, values, hasBackend), prompt:redactText(item.prompt,values),
    model:item.model && redactText(item.model,values),
    ...(item.attachments && {attachments:item.attachments.map(({id,name,mimeType,size}) => ({
      id:redactText(id,values), name:redactText(name,values), mimeType, size,
    }))}),
  }));
}

// Replay and live deltas share a buffer per subscriber. A secret may span their boundary.
function subscriberOutput({secrets, hasBackend}: ActiveRun, send: (data: Uint8Array) => void) {
  const deltas = createDeltaRedactor(secrets,(type,text)=>send(encode({type,text})));
  function write(event: RunStreamEvent) {
    if (!secrets.size) return send(encode(event));
    const values = [...secrets];
    switch (event.type) {
      case "user_message":
      case "assistant_message":
        send(encode({...event,message:redactMessage(event.message,values,hasBackend)}));
        break;
      case "text_delta":
      case "thinking_delta":
        deltas.write(event.type,event.text);
        break;
      case "status":
      case "error":
        send(encode({...event,message:redactText(event.message,values)}));
        break;
      case "tool_call":
      case "tool_result":
        send(encode(redactToolFields(event,values)));
        break;
      case "source":
        send(encode({...event,backendId:publicBackendId(event.backendId, values, hasBackend),
          model:event.model && redactText(event.model,values)}));
        break;
      case "done":
        deltas.flush();
        send(encode({...event,finishReason:event.finishReason && redactText(event.finishReason,values)}));
        break;
      case "usage":
        send(encode(snapshotToolInput(event,values) as RunStreamEvent));
    }
  }
  return {write,flush:deltas.flush};
}

function connect(run: ActiveRun, signal?: AbortSignal): StreamResult {
  refreshSecrets(run);
  let detach: () => void;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const output = subscriberOutput(run,data=>controller.enqueue(data));
      const subscriber = {
        send: output.write,
        close: () => {
          detach();
          if (run.finished) output.flush();
          controller.close();
        },
      };
      detach = () => {
        run.subscribers.delete(subscriber);
        signal?.removeEventListener("abort", subscriber.close);
      };
      for (const event of run.events) subscriber.send(event);
      if (run.finished || signal?.aborted) return subscriber.close();
      run.subscribers.add(subscriber);
      signal?.addEventListener("abort", subscriber.close, { once: true });
    },
    cancel() { detach(); },
  });
  return { kind: "stream", runId: run.summary.runId, stream };
}

export class RunManager {
  // Keep delegated calls (slash commands, web search, memory) under the same job policy.
  private readonly toolPolicy = new AsyncLocalStorage<{ background?:BackgroundRun; guard?:BackgroundGuardService; allowTools?:boolean; isolated?: boolean; servers?: string[] }>();
  currentToolPolicy(){return this.toolPolicy.getStore()}
  isMemoryIsolated() {
    return this.toolPolicy.getStore()?.isolated === true;
  }
  allowsMcp(name: string) {
    return this.toolPolicy.getStore()?.servers?.includes(name) ?? true;
  }

  private readonly turnContext = new AsyncLocalStorage<{sessionId: string; userMessageId: string; active: boolean;signal:AbortSignal}>();

  getActiveTurnContext() {
    const turn = this.turnContext.getStore();
    return turn?.active ? turn : undefined;
  }

  private readonly hasBackend = (id: string) => !!this.kernel.getBackend(id);
  private readonly activeRuns = new Map<string, ActiveRun>();
  // The FIFO also reserves the session between turns, without retaining a finished run.
  private readonly queues = new Map<string, PendingTurn[]>();
  // Keep the accepting guard through plugin teardown without exposing it in queue snapshots.
  private readonly queuedGuards = new WeakMap<PendingTurn, BackgroundGuardService>();
  // Reserved only while notifying synchronous listeners of a dequeue, before run:start.
  private readonly handoffs = new Map<string, PendingTurn>();
  private readonly listeners: {
    [K in keyof RunManagerEventMap]: Set<(payload: RunManagerEventMap[K]) => void>
  } = { "run:start": new Set(), "run:progress": new Set(), "run:end": new Set(), "queue:updated": new Set() };
  private closed = false;

  constructor(private readonly kernel: VidecyKernel, private readonly store: SessionStore,
    private readonly options: {
      getRedactionValues?: () => readonly string[];
      settings?:SettingsManager;
      minuteMs?:number;
      updateTitle?:(session:SessionRecord)=>void;
      runUtilityTurn?:(spec:string,session:SessionRecord,system:string,prompt:string,signal:AbortSignal,attachments?:ImageAttachment[])=>Promise<string>;
      compact?:(session:SessionRecord,opts:CompactSessionOptions,signal:AbortSignal,automatic:boolean)=>Promise<ReturnType<SessionStore["compactSession"]>>;
      hookRunner?: Pick<HookRunner,"runBeforeRun"|"trigger"|"waitForSession">;
    } = {}) {}

  on<K extends keyof RunManagerEventMap>(event: K, handler: (payload: RunManagerEventMap[K]) => void): Disposable {
    this.listeners[event].add(handler);
    return () => { this.listeners[event].delete(handler); };
  }

  private emit<K extends keyof RunManagerEventMap>(event: K, payload: RunManagerEventMap[K]) {
    const report = (error: unknown) => console.error(`RunManager ${event} listener failed:`, error);
    for (const handler of this.listeners[event]) {
      try {
        const result: unknown = handler(payload);
        if (result instanceof Promise) void result.catch(report);
      } catch (error) {
        report(error);
      }
    }
  }

  hasActiveRuns(){return this.activeRuns.size>0;}

  isRunning(sessionId: string) {
    return this.queues.has(sessionId);
  }

  listRuns(): SessionRunSnapshot[] {
    return Array.from(this.queues.keys(), id => this.getSessionRun(id)!).filter(s => s.running || s.queue.length);
  }

  getSessionRun(sessionId: string): SessionRunSnapshot | null {
    const run = this.activeRuns.get(sessionId);
    if (!run && !this.store.getSession(sessionId)) return null;
    const values = this.options.getRedactionValues?.() ?? [];
    const activeRun = run ? { ...run.summary } : null;
    if (activeRun && values.length) {
      activeRun.backendId = publicBackendId(activeRun.backendId, values, this.hasBackend);
      activeRun.statusLine = redactText(activeRun.statusLine,values);
      if (activeRun.model) activeRun.model = redactText(activeRun.model,values);
    }
    const queue = this.queues.get(sessionId) ?? [];
    return {sessionId, running:!!run, activeRun, queue:redactQueue(queue,values,this.hasBackend)};
  }

  private validate(input: RunSubmitInput) {
    const session = this.store.getSession(input.sessionId);
    if (!session) return { status: 404, error: "Session not found" } as const;
    let prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
    // Protect the queue, SSE replay, session title and user message before any of them see the command.
    const command = /^\/(?:remember|lead)(?=\s|$)/i.exec(prompt);
    const values = this.options.getRedactionValues?.() ?? [];
    if (
      (input.allowTools!==undefined&&typeof input.allowTools!=="boolean")||
      (input.background!==undefined&&typeof input.background!=="boolean")||
      (input.backgroundSource!==undefined&&!["scheduler","channel-route","personal-agent"].includes(input.backgroundSource))||
      (input.scheduled !== undefined && typeof input.scheduled !== "boolean") ||
      (input.allowedMcpServers !== undefined &&
        (!Array.isArray(input.allowedMcpServers) ||
          input.allowedMcpServers.some(
            (name) => typeof name !== "string" || !name.trim() || redactText(name, values) !== name,
          )))
    )
      return { status: 400, error: "无效的任务或 MCP 白名单" } as const;
    if (command?.[0].toLowerCase() === "/lead") {
      // Process only the option prefix. The task itself can contain literal "--role" text.
      const option = /\s+--(?:isolated(?=\s|$)|(role|backend)\s+(?!--)(\S+))/y;
      option.lastIndex = command[0].length;
      let match;
      while ((match = option.exec(prompt))) {
        if (match[1] !== "role") continue;
        const role = match[2];
        if (role.length > 64) return {status:400,error:"无效的 role"} as const;
        const safe = boundedRedactedText(redactText(role,values),64);
        const end = option.lastIndex;
        prompt = prompt.slice(0,end-role.length)+safe+prompt.slice(end);
        option.lastIndex = end-role.length+safe.length;
      }
    }
    if (values.length) {
      const prefix = command?.[0] ?? "";
      prompt = prefix + redactText(prompt.slice(prefix.length),values);
    }
    const normalized = normalizeImageAttachments(input.attachments,values);
    if (!normalized.ok) return {status:400,error:normalized.error} as const;
    if (!prompt && !normalized.attachments) return { status: 400, error: "Prompt is required" } as const;
    if (input.reasoningEffort !== undefined && !["low","medium","high"].includes(input.reasoningEffort))
      return {status:400,error:"无效的推理强度"} as const;
    if (input.model !== undefined && typeof input.model !== "string") {
      return { status: 400, error: "Invalid model" } as const;
    }
    const backendId = input.backendId === undefined ? session.backendId : input.backendId;
    if (typeof backendId !== "string" || publicBackendId(backendId,values,this.hasBackend) !== backendId)
      return {status:400,error:"无效的 backendId 或包含密钥"} as const;
    if (!this.kernel.getBackend(backendId)) return { status: 400, error: "后端已卸载" } as const;
    const preset = this.kernel.listPresets().find(p => p.id === input.presetId);
    if (input.presetId !== undefined && (!preset || (preset.backendId && preset.backendId !== backendId))) {
      return { status: 400, error: "预设已卸载或与此订阅不兼容，请重新选择" } as const;
    }
    const model = "model" in input ? input.model : backendId === session.backendId ? session.model : undefined;
    return { session, prompt, attachments:normalized.attachments, backendId, model:model && redactText(model,values), preset };
  }

  submit(input: RunSubmitInput, reqSignal?: AbortSignal): SubmitRunResult {
    const { sessionId } = input;
    if (this.closed) return { kind: "error", status: 409, error: "Run manager closed" };
    if ((input.enqueue !== undefined && typeof input.enqueue !== "boolean") ||
        (input.steer !== undefined && typeof input.steer !== "boolean") || (input.enqueue && input.steer)) {
      return { kind: "error", status: 400, error: "Invalid enqueue or steer" };
    }
    const queue = this.queues.get(sessionId);
    if (queue && !input.enqueue && !input.steer) return { kind: "error", status: 409, error: "会话正在运行" };
    const validated = this.validate(input);
    if (validated.error !== undefined) return { kind: "error", ...validated };
    const { prompt, backendId, model, preset } = validated;
    const item: PendingTurn = {
      ...(input.background&&{background:true,backgroundSource:input.backgroundSource}),
      ...(input.allowTools!==undefined&&{allowTools:input.allowTools}),
      ...(input.scheduled && { scheduled: true }),
      ...(input.allowedMcpServers && { allowedMcpServers: input.allowedMcpServers.slice() }),
      // A channel binding explicitly supplies undefined when restored to the backend default.
      reasoningEffort: validated.session.channelSource && Object.hasOwn(input, "reasoningEffort")
        ? input.reasoningEffort : input.reasoningEffort ?? validated.session.reasoningEffort,
      ...(validated.attachments && {attachments:validated.attachments}),
      id: crypto.randomUUID(), sessionId, prompt, backendId, model, presetId: preset?.id, enqueuedAt: Date.now(),
    };
    if (queue && (item.background || item.scheduled)) {
      const guard = this.kernel.getService<BackgroundGuardService>("background-guard");
      if (guard && (item.background || guard.enabled())) this.queuedGuards.set(item, guard);
    }
    if (queue && input.steer) {
      const reserved = this.handoffs.get(sessionId);
      if (reserved) {
        this.handoffs.delete(sessionId);
        queue.unshift(reserved);
      }
      queue.unshift(item);
      const updated = this.queueUpdated(sessionId, queue);
      const run = this.activeRuns.get(sessionId);
      if (run) {
        run.summary.cancelling = true;
        run.abortController.abort();
      }
      return { kind: "steered", item: updated[0]!, queue: updated, cancelledRunId: run?.summary.runId ?? null };
    }
    if (queue) {
      queue.push(item);
      const updated = this.queueUpdated(sessionId, queue);
      return { kind: "queued", item: updated.at(-1)!, queue: updated };
    }
    this.queues.set(sessionId, []);
    return connect(this.start(item), reqSignal);
  }

  subscribe(sessionId: string, reqSignal?: AbortSignal): StreamResult | { kind: "idle" } | { kind: "not_found" } {
    const run = this.activeRuns.get(sessionId);
    if (run) return connect(run, reqSignal);
    return this.store.getSession(sessionId) ? { kind: "idle" } : { kind: "not_found" };
  }

  private queueUpdated(sessionId: string, items: QueuedTurn[]) {
    const queue = redactQueue(items,this.options.getRedactionValues?.() ?? [],this.hasBackend);
    this.emit("queue:updated", { sessionId, queue });
    return queue;
  }

  private discardQueued(sessionId: string, matches: (item: PendingTurn) => boolean,
    status: "aborted" | "blocked_policy") {
    const queue = this.queues.get(sessionId);
    if (!queue) return;
    const audit = (item: PendingTurn) => {
      const source = item.scheduled ? "scheduler" : item.backgroundSource ?? "personal-agent";
      this.queuedGuards.get(item)?.removed(item, source, status);
    };
    // A synchronous queue:updated listener may remove the FIFO head before start().
    const reserved = this.handoffs.get(sessionId);
    let count = 0;
    if (reserved && matches(reserved)) {
      audit(reserved);
      this.handoffs.delete(sessionId);
      count++;
    }
    const before = queue.length;
    for (let i = before - 1; i >= 0; i--) {
      if (!matches(queue[i])) continue;
      audit(queue[i]);
      queue.splice(i, 1);
      count++;
    }
    if (!count) return;
    const snapshot = before !== queue.length ? this.queueUpdated(sessionId, queue)
      : redactQueue(queue, this.options.getRedactionValues?.() ?? [], this.hasBackend);
    return { count, queue: snapshot };
  }

  revokeQueuedBackground(scope: "all" | "channel-route", channel?: import("./types").ChannelName) {
    for (const sessionId of this.queues.keys()) {
      if (channel && !this.store.getSession(sessionId)?.channelSource?.startsWith(channel + ":")) continue;
      this.discardQueued(sessionId, item => this.queuedGuards.has(item) &&
        (scope === "all" || item.backgroundSource === scope), "blocked_policy");
    }
  }

  removeQueued(sessionId: string, itemId: string) {
    const removed = this.discardQueued(sessionId, item => item.id === itemId, "aborted");
    if (!removed) return { kind: "not_found" as const, error: "Queue item not found" };
    return { kind: "ok" as const, removedId: itemId, queue: removed.queue };
  }

  cancel(sessionId: string, opts?: { clearQueue?: boolean }) {
    if (!this.queues.has(sessionId) && !this.store.getSession(sessionId)) return { kind: "not_found" as const };
    const run = this.activeRuns.get(sessionId);
    const clearedQueueCount = opts?.clearQueue
      ? this.discardQueued(sessionId, () => true, "aborted")?.count ?? 0 : 0;
    if (run) {
      run.summary.cancelling = true;
      run.abortController.abort();
    }
    return { kind: "ok" as const, cancelled: !!run, runId: run?.summary.runId, clearedQueueCount };
  }

  private start(item: PendingTurn) {
    const { sessionId, backendId, model, presetId } = item;
    const start = { runId: crypto.randomUUID(), sessionId, backendId, model, presetId, startedAt: Date.now() };
    const done = Promise.withResolvers<void>();
    const run: ActiveRun = {
      hasBackend: this.hasBackend,
      summary: { ...start, cancelling: false, statusLine: "" },
      abortController: new AbortController(), events: [], subscribers: new Set(),
      secrets:new Set(), getRedactionValues:this.options.getRedactionValues,
      finished: false, done: done.promise,
    };
    this.activeRuns.set(sessionId, run);
    this.emit("run:start", start);
    // Scope preparatory utility calls and detached title generation to this turn as well.
    done.resolve(this.toolPolicy.run({}, () => this.execute(run, item)));
    return run;
  }

  private async execute(run: ActiveRun, item: PendingTurn) {
    const { sessionId, runId, startedAt } = run.summary;
    const { signal } = run.abortController;
    let error: string | undefined;
    let finishReason: string | undefined;
    let autoCompactedThisTurn=false;
    let limitReason: "time_limit" | "cost_limit" | "blocked_budget" | "blocked_policy" | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let spent = 0, terminalSaved = false, worker = false;
    const stop = (reason: NonNullable<typeof limitReason>) => {
      if (signal.aborted) return;
      limitReason = reason;
      run.abortController.abort();
    };
    let maxCost = 0, summary="";
    const guard=(item.background||item.scheduled)?this.kernel.getService<BackgroundGuardService>("background-guard"):undefined;
    let background:BackgroundRun|undefined;
    try {
      if(item.background || (item.scheduled&&guard?.enabled())){
        if(!guard||!guard.enabled())throw Error("个人代理未启用");
        background={id:runId,source:item.scheduled?"scheduler":item.backgroundSource??"personal-agent",sessionId,signal,block:stop};
        guard.start(background,item.prompt);
        if(!guard.checkBudget()){stop("blocked_budget");signal.throwIfAborted()}
      }
      for (let round = 0; round <= MAX_KEEP_WORKING_ROUNDS; round++) {
        const validated = this.validate(item);
        if (validated.error !== undefined) throw new Error(validated.error);
        const { session, backendId, model, preset, prompt, attachments } = validated;
        worker = Boolean(session.parentSessionId || session.workerRole);
        const allowTools=session.channelSource ? item.allowTools!==false && this.options.settings?.getChannels().allowTools===true : item.allowTools;
        const isolated = Boolean(session.isolated || preset?.isolated);
        if (background) Object.assign(this.currentToolPolicy()!, { background, guard, allowTools, isolated, servers:item.allowedMcpServers });
        if (session.keepWorking) {
          const remainingRounds = MAX_KEEP_WORKING_ROUNDS - round;
          run.summary.remainingRounds = remainingRounds;
          broadcast(run, { type: "status", message: round ? "继续工作" : "开始工作", remainingRounds });
          this.emit("run:progress", { sessionId, runId, remainingRounds });
        }
        const changeEffort = session.channelSource && item.reasoningEffort !== session.reasoningEffort;
        if (backendId !== session.backendId || model !== session.model || changeEffort) {
          this.store.updateSession(sessionId, { backendId, model,
            ...(changeEffort && { reasoningEffort: item.reasoningEffort ?? null }) });
        }
        const { settings, compact, runUtilityTurn } = this.options;
        const chat = settings?.getChat(),
          models = settings?.getModels();
        if (round === 0 && chat) {
          maxCost = chat.maxTurnCostUsd;
          if (chat.maxTurnMinutes)
            timer = setTimeout(() => stop("time_limit"), chat.maxTurnMinutes * (this.options.minuteMs ?? 60000));
        }
        const primaryModel = preset?.model ?? model ?? this.kernel.getBackend(backendId)?.defaultModel;
        const modelConfig = settings?.resolveProviderOverride(backendId)?.models?.find((m) => m.id === primaryModel);
        if (chat?.autoCompactEnabled && !autoCompactedThisTurn && compact && !/^\/compact\b/.test(prompt)) {
          const snapshot = buildSessionContext({
            messages: this.store.listMessages(sessionId),
            sessionId,
            backendId,
            systemPrompt: preset?.instructions ?? "",
            hasBeforeRunHooks: false,
          });
          const anchor = snapshot.lastContextAnchor;
          const limit = modelConfig?.contextWindow ?? anchor?.contextWindow;
          const projected =
            (anchor?.projectedContextTokens ?? snapshot.estimatedTokens) +
            estimateTokens(prompt) +
            256 * (attachments?.length ?? 0);
          if (limit && limit > 0 && (100 * projected) / limit >= chat.autoCompactThreshold) {
            autoCompactedThisTurn = true;
            const result = await compact(session, {}, signal, true);
            if (result.kind === "compacted")
              await this.options.hookRunner?.trigger("after_compact", { sessionId, workspacePath: session.cwd });
          }
        }
        const history = resolveCompactedHistory(this.store.listMessages(sessionId));
        refreshSecrets(run);
        const effectiveModel = preset?.model ?? model;
        const message = round === 0 ? this.store.appendMessage({
          sessionId, role: "user", content: prompt, backendId,
          model: effectiveModel && redactText(effectiveModel,run.secrets),
          meta: preset || attachments ? { ...(preset && {presetId:preset.id}), ...(attachments && {attachments}) } : undefined,
        }) : undefined;
        if (message && session.title === "New Session") {
          this.store.updateSession(sessionId, { title: initialSessionTitle(prompt,attachments) });
        }
        if (message) broadcast(run, { type: "user_message", message });
        const {hookRunner,getRedactionValues} = this.options;
        const ctx = {sessionId,workspacePath:session.cwd,prompt};
        const extra = hookRunner && await hookRunner.runBeforeRun({...ctx,signal});
        if (signal.aborted) {
          finishReason = limitReason??"aborted";
          broadcast(run, {type:"done",finishReason});
          return;
        }
        const values = getRedactionValues?.() ?? [];
        const memory = settings?.getMemory();
        if (message && preset) this.store.incrementPresetUseCount(preset.id);
        const recall = !(isolated || (memory && (!memory.enabled || !memory.autoRetrieve)));
        const remote = recall && memory?.source.startsWith("mcp:") ? memory.source.slice(4) : undefined;
        const memories = recall && !remote ? this.store.listMemories() : [];
        const enhancer = (remote || memories.length) ? this.kernel.getService<import("./types").MemoryEnhancerService>("memory-enhancer") : undefined;
        const query = enhancer && memory?.queryRewriting
          ? await enhancer.rewriteQuery(redactText(prompt,values),session,signal) : prompt;
        const vectorScores = enhancer && memory?.embeddingEnabled && memories.length
          ? await enhancer.scoreVectors(redactText(query,values),memories,signal) : undefined;
        let externalMemory = "";
        if (remote && memory && (!item.allowedMcpServers || item.allowedMcpServers.includes(remote))) {
          const mcp = this.kernel.getService<import("../../plugins/mcp-client").McpService>("mcp");
          if (!mcp) throw Error("MCP 记忆服务不可用");
          const result = await mcp.callTool(remote, "memory_search", {
            query: redactText(query, values),
            limit: memory.maxRetrievedMemories,
          }, signal);
          if (result.isError) throw Error("MCP 记忆检索失败");
          externalMemory = redactText(result.text, values).slice(0, memory.maxChars);
        }
        let safeHistory = values.length ? history.map((m) => redactMessage(m, values)) : history;
        let input = prompt,
          images = attachments;
        if (modelConfig?.capabilities?.vision === false && models?.visionFallbackModel && runUtilityTurn) {
          safeHistory = safeHistory.map((m) =>
            m.meta?.attachments ? { ...m, meta: { ...m.meta, attachments: undefined } } : m,
          );
          if (attachments?.length) {
            const description = await runUtilityTurn(
              models.visionFallbackModel,
              session,
              "描述所附图片，保留文字与细节。",
              prompt,
              signal,
              attachments,
            );
            input += "\n<image_descriptions>\n" + description + "\n</image_descriptions>";
            images = undefined;
          }
        }
        const { systemPrompt } = resolveSessionSystemPrompt({
          systemPrompt: preset?.instructions ?? "",
          query, vectorScores, minSimilarity:enhancer ? memory?.similarityThreshold : undefined,
          workspacePath: session.cwd,
          isolated: session.isolated,
          memories,
          memoryMaxItems: memory?.maxRetrievedMemories,
          memoryBudgetChars: memory?.maxChars,
          redactionValues: values,
        });
        const workspace = this.store.resolveProjectWorkspace(session.cwd);
        const pinned: string[] = [];
        if (workspace?.project.pinnedRefs.length) {
          const { project, root } = workspace;
          for (const ref of project.pinnedRefs) {
            if (ref.kind === "instruction") {
              pinned.push(ref.value);
              continue;
            }
            if (ref.kind === "skill" && !/^[\w-][\w.-]*$/.test(ref.value)) continue;
            const path =
              ref.kind === "skill" ? resolve(root, ".videcy/skills", ref.value, "SKILL.md") : resolve(root, ref.value);
            if (!isPathInside(root, path)) continue;
            const stat = statSync(path, { throwIfNoEntry: false });
            if (!stat?.isFile() || stat.size > 65536 || !isPathInside(root, realpathSync(path))) continue;
            pinned.push(readFileSync(path, "utf8"));
          }
        }
        const injected = extra && redactText(extra.injectedPrompt, values);
        let sawError = false;
        let doneReason: string | undefined;
        const backups = [...(chat?.fallbackModels ?? [])];
        let target = backendId,
          chosen = effectiveModel;
        let result: Awaited<ReturnType<VidecyKernel["runTurn"]>>;
        let fallbackFrom: string | undefined;
        const switchBackend = () => {
          signal.throwIfAborted();
          const next = parseNewChatModelSpec(backups.shift()!);
          fallbackFrom = backendId;
          target = next.backendId!;
          chosen = next.model;
          broadcast(run, { type: "status", message: "切换至备用模型 " + target + (chosen ? " · " + chosen : "") });
        };
        for (;;) {
          signal.throwIfAborted();
          if (
            chat?.fallbackModels.length &&
            !prompt.startsWith("/") &&
            !(await checkAvailability(this.kernel.getBackend(target)?.available(), signal))
          ) {
            if (!backups.length) throw new Error("后端不可用 " + target);
            switchBackend();
            continue;
          }
          signal.throwIfAborted();
          let visible = false;
          const pending: UnifiedEvent[] = [];
          result = await this.toolPolicy.run({background,guard,allowTools,isolated:preset?.isolated,servers:item.allowedMcpServers},()=>this.kernel.runTurn(
            {
              sessionId,
              allowTools,
              autoResumeRateLimit:settings?.getGeneral().autoResumeRateLimit,
              prompt: input,
              attachments: images,
              scheduled:item.scheduled,allowedMcpServers:item.allowedMcpServers,
              reasoningEffort: preset?.reasoningEffort??item.reasoningEffort,
              history: safeHistory,
              branch: session.branch,
              presetId: preset?.id,
              systemPrompt: [
                systemPrompt,
                pinned.length>0&&redactText("<project_pinned_references>\n"+pinned.join("\n")+"\n</project_pinned_references>",values),
                externalMemory,
                injected,
                session.keepWorking && "若已全部完成，请在回复最后单独一行写 DONE。",
              ]
                .filter(Boolean)
                .join("\n\n"),
              cwd: session.cwd,
              backendId: target,
              model: chosen && redactText(chosen, values),
              signal,
            },
            (event) => {
              if (event.type === "usage" && (maxCost||background)) {
                const price = settings
                  ?.resolveProviderOverride(target)
                  ?.models?.find((m) => m.id === (chosen ?? this.kernel.getBackend(target)?.defaultModel))?.pricing;
                const cost=usageCost(event,price);
                spent += cost;
                if(background&&guard){
                  guard.usage(runId,cost);
                  if(!guard.checkBudget())stop("blocked_budget");
                }
                if (maxCost&&spent >= maxCost) stop("cost_limit");
              }
              if (limitReason && event.type === "done") event = { type: "done", finishReason: limitReason };
              if (["text_delta", "thinking_delta", "tool_call", "tool_result"].includes(event.type)) visible = true;
              if (backups.length && !visible && (event.type === "error" || event.type === "done")) {
                pending.push(event);
                return;
              }
              if (event.type === "error") sawError = true;
              if (event.type === "done") {
                doneReason = event.finishReason;
                if (session.keepWorking) return;
              }
              broadcast(run, event);
            },
            message && /^\/compact(?:\s|$)/i.test(prompt)
              ? async (invoke) => {
                  const turn = { sessionId, userMessageId: message.id, active: true, signal };
                  try {
                    await this.turnContext.run(turn, invoke);
                  } finally {
                    // Callbacks spawned by a hook inherit ALS even after the hook has returned.
                    turn.active = false;
                  }
                }
              : undefined,
          ));
          const status = result.error?.match(/^HTTP (\d{3})\b/i)?.[1];
          const retry = status
            ? status === "429" || status.startsWith("5")
            : result.error &&
              /unavailable|not registered|disabled|^Configure |network|fetch failed|unable to connect|ECONN|ETIMEDOUT|ENOTFOUND|socket|不可用/i.test(
                result.error,
              );
          if (!backups.length || visible || !retry || signal.aborted || result.finishReason === "aborted") {
            if (signal.aborted && pending.length) broadcast(run, { type: "done", finishReason: limitReason??"aborted" });
            else
              for (const event of pending) {
                if (event.type === "error") sawError = true;
                if (event.type === "done") {
                  doneReason = event.finishReason;
                  if (session.keepWorking) continue;
                }
                broadcast(run, event);
              }
            break;
          }
          switchBackend();
        }

        // A hook or a tool may have registered a secret since the source event.
        refreshSecrets(run);
        const latest = [...run.secrets];
        error = result.error && redactText(omitImageData(result.error),latest);
        finishReason = signal.aborted ? limitReason??"aborted" : doneReason ?? result.finishReason ?? (sawError ? "error" : undefined);
        const { usage, durationMs } = result;
        const assistantText = redactText(result.assistantText,latest);
        summary=assistantText;
        const thinking = result.thinking && redactText(result.thinking,latest);
        const toolCalls = latest.length ? result.toolCalls?.map(t => redactToolFields(t,latest)) : result.toolCalls;
        if (limitReason||assistantText.trim() || thinking?.trim() || toolCalls?.length || (worker && (error || finishReason==="aborted"))) {
          const reply = this.store.appendMessage({
            sessionId, role: "assistant", content: assistantText, backendId: publicBackendId(result.backendId, latest, this.hasBackend),
            model: result.model && redactText(result.model,latest), meta: {
              ...(fallbackFrom && {fallbackFrom:publicBackendId(fallbackFrom, latest, this.hasBackend)}),
              presetId: preset?.id, isolated, durationMs, thinking, toolCalls, usage, error, finishReason },
          });
          terminalSaved = !!limitReason || finishReason === "aborted";
          broadcast(run, { type: "assistant_message", message: reply });
          if(models?.autoUpdateTitle&&!error&&!signal.aborted&&round===0&&history.some(m=>m.role==="assistant"))this.options.updateTitle?.(session);
        }
        if (hookRunner) {
          await hookRunner.waitForSession(sessionId);
          await hookRunner.trigger("after_run",ctx);
        }
        if (!session.keepWorking) break;
        if (round === MAX_KEEP_WORKING_ROUNDS || signal.aborted || sawError || finishReason === "error" ||
            finishReason === "plugin_short_circuit" ||
            finishReason === "aborted" || /(?:^|\n)[^\S\n]*DONE[.!。！]*\s*$/.test(assistantText) || !assistantText.trim() ||
            this.queues.get(sessionId)?.length || !this.store.getSession(sessionId)?.keepWorking) {
          broadcast(run,{type:"done",finishReason:signal.aborted ? limitReason??"aborted" : finishReason});
          break;
        }
        item = {...item, attachments:undefined, prompt:"继续完成上一轮未完成的任务。"};
      }

    } catch (cause) {
      if(signal.aborted){finishReason=limitReason??"aborted";broadcast(run,{type:"done",finishReason});return}
      error = redactText(omitImageData(cause instanceof Error ? cause.message : String(cause)),run.secrets);
      finishReason = "error";
      broadcast(run, { type: "error", message: error });
      broadcast(run, { type: "done", finishReason });
    } finally {
      clearTimeout(timer);
      if (!terminalSaved && (limitReason || (worker && signal.aborted))) {
        finishReason = limitReason ?? "aborted";
        const message = this.store.appendMessage({ sessionId, role: "assistant", content: "", meta: { finishReason } });
        broadcast(run, { type: "assistant_message", message });
      }
      if(background&&guard){
        try{
          guard.finish(runId,limitReason??(signal.aborted?"aborted":error||finishReason==="error"?"error":"completed"),summary,error);
        }catch(cause){
          error=redactText(String(cause),run.secrets);
          broadcast(run,{type:"error",message:error});
        }
      }
      run.finished = true;
      if (this.activeRuns.get(sessionId) === run) this.activeRuns.delete(sessionId);
      const queue = this.queues.get(sessionId)!;
      if (!queue.length) this.queues.delete(sessionId);
      for (const subscriber of run.subscribers) subscriber.close();
      this.emit("run:end", {
        sessionId, runId, backendId: publicBackendId(run.summary.backendId, [...run.secrets], this.hasBackend), durationMs: Date.now() - startedAt,
        error, finishReason, aborted: signal.aborted,
      });
      if (this.queues.get(sessionId) === queue) {
        // Invalidated turns can fail before the first await. Unwind before consuming another.
        const advance = () => {
          const next = queue.shift();
          if (!next) {
            this.queues.delete(sessionId);
            return;
          }
          this.handoffs.set(sessionId, next);
          this.queueUpdated(sessionId, queue);
          // A reentrant steer put the reserved turn back behind itself. Re-select the head.
          const stillReserved = this.handoffs.delete(sessionId);
          if (this.closed) this.queues.delete(sessionId);
          else if (stillReserved) this.start(next);
          else queueMicrotask(advance);
        };
        queueMicrotask(advance);
      }
    }
  }

  async close() {
    this.closed = true;
    const runs = [...this.activeRuns.values()];
    for (const id of this.queues.keys()) this.cancel(id, { clearQueue: true });
    await Promise.allSettled(runs.map(run => run.done));
  }
}
