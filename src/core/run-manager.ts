import { redactText, redactToolFields, snapshotToolInput } from "./redaction";
import { AsyncLocalStorage } from "node:async_hooks";
import type { HookRunner } from "./hooks";
import { initialSessionTitle, resolveCompactedHistory, resolveSessionSystemPrompt } from "./context";
import type { VidecyKernel } from "./kernel";
import type { SessionStore } from "./store";
import type {
  ActiveRunSummary, Disposable, QueuedTurn, RunManagerEventMap, RunStreamEvent, SessionRunSnapshot,
} from "./types";

export interface RunSubmitInput {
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

interface ActiveRun {
  summary: ActiveRunSummary;
  abortController: AbortController;
  events: RunStreamEvent[];
  subscribers: Set<{ send: (data: Uint8Array) => void; close: () => void }>;
  finished: boolean;
  done: Promise<void>;
}

const encoder = new TextEncoder();
const encode = (event: RunStreamEvent) => encoder.encode(`data: ${JSON.stringify(event)}\n\n`);

function broadcast(run: ActiveRun, event: RunStreamEvent) {
  if (event.type === "status") run.summary.statusLine = event.message;
  if (event.type === "source") {
    run.summary.backendId = event.backendId;
    run.summary.model = event.model;
  }
  const last = run.events.at(-1);
  if ((event.type === "text_delta" || event.type === "thinking_delta") && last?.type === event.type) {
    last.text += event.text;
  } else {
    run.events.push({ ...event });
  }
  const data = encode(event);
  for (const subscriber of run.subscribers) subscriber.send(data);
}

function connect(run: ActiveRun, signal?: AbortSignal): StreamResult {
  let detach: () => void;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const subscriber = {
        send: (data: Uint8Array) => controller.enqueue(data),
        close: () => {
          detach();
          controller.close();
        },
      };
      detach = () => {
        run.subscribers.delete(subscriber);
        signal?.removeEventListener("abort", subscriber.close);
      };
      for (const event of run.events) subscriber.send(encode(event));
      if (run.finished || signal?.aborted) return subscriber.close();
      run.subscribers.add(subscriber);
      signal?.addEventListener("abort", subscriber.close, { once: true });
    },
    cancel() { detach(); },
  });
  return { kind: "stream", runId: run.summary.runId, stream };
}

export class RunManager {
  private readonly turnContext = new AsyncLocalStorage<{sessionId: string; userMessageId: string; active: boolean}>();

  getActiveTurnContext() {
    const turn = this.turnContext.getStore();
    return turn?.active ? turn : undefined;
  }

  private readonly activeRuns = new Map<string, ActiveRun>();
  // The FIFO also reserves the session between turns, without retaining a finished run.
  private readonly queues = new Map<string, QueuedTurn[]>();
  // Reserved only while notifying synchronous listeners of a dequeue, before run:start.
  private readonly handoffs = new Map<string, QueuedTurn>();
  private readonly listeners: {
    [K in keyof RunManagerEventMap]: Set<(payload: RunManagerEventMap[K]) => void>
  } = { "run:start": new Set(), "run:end": new Set(), "queue:updated": new Set() };
  private closed = false;

  constructor(private readonly kernel: VidecyKernel, private readonly store: SessionStore,
    private readonly options: {
      getRedactionValues?: () => readonly string[];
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

  isRunning(sessionId: string) {
    return this.queues.has(sessionId);
  }

  listRuns(): SessionRunSnapshot[] {
    return Array.from(this.queues.keys(), id => this.getSessionRun(id)!).filter(s => s.running || s.queue.length);
  }

  getSessionRun(sessionId: string): SessionRunSnapshot | null {
    const run = this.activeRuns.get(sessionId);
    if (!run && !this.store.getSession(sessionId)) return null;
    return {
      sessionId, running: !!run, activeRun: run ? { ...run.summary } : null,
      queue: this.queues.get(sessionId)?.map(item => ({ ...item })) ?? [],
    };
  }

  private validate(input: RunSubmitInput) {
    const session = this.store.getSession(input.sessionId);
    if (!session) return { status: 404, error: "Session not found" } as const;
    let prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
    // Protect the queue, SSE replay, session title and user message before any of them see the command.
    const remember = /^\/remember(?=\s|$)/i.exec(prompt);
    if (remember && this.options.getRedactionValues) {
      prompt = remember[0] + redactText(prompt.slice(remember[0].length), this.options.getRedactionValues());
    }
    if (!prompt) return { status: 400, error: "Prompt is required" } as const;
    if (input.model !== undefined && typeof input.model !== "string") {
      return { status: 400, error: "Invalid model" } as const;
    }
    const backendId = input.backendId === undefined ? session.backendId : input.backendId;
    if (!this.kernel.getBackend(backendId)) return { status: 400, error: "后端已卸载" } as const;
    const preset = this.kernel.listPresets().find(p => p.id === input.presetId);
    if (input.presetId !== undefined && (!preset || (preset.backendId && preset.backendId !== backendId))) {
      return { status: 400, error: "预设已卸载或与此订阅不兼容，请重新选择" } as const;
    }
    const model = "model" in input ? input.model : backendId === session.backendId ? session.model : undefined;
    return { session, prompt, backendId, model, preset };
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
    const item: QueuedTurn = {
      id: crypto.randomUUID(), sessionId, prompt, backendId, model, presetId: preset?.id, enqueuedAt: Date.now(),
    };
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
      return { kind: "steered", item: { ...item }, queue: updated, cancelledRunId: run?.summary.runId ?? null };
    }
    if (queue) {
      queue.push(item);
      return { kind: "queued", item: { ...item }, queue: this.queueUpdated(sessionId, queue) };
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
    const queue = items.map(item => ({ ...item }));
    this.emit("queue:updated", { sessionId, queue });
    return queue;
  }

  removeQueued(sessionId: string, itemId: string) {
    const queue = this.queues.get(sessionId);
    const index = queue?.findIndex(item => item.id === itemId) ?? -1;
    if (!queue || index < 0) return { kind: "not_found" as const, error: "Queue item not found" };
    queue.splice(index, 1);
    return { kind: "ok" as const, removedId: itemId, queue: this.queueUpdated(sessionId, queue) };
  }

  cancel(sessionId: string, opts?: { clearQueue?: boolean }) {
    if (!this.store.getSession(sessionId)) return { kind: "not_found" as const };
    const run = this.activeRuns.get(sessionId);
    const queue = this.queues.get(sessionId);
    const clearedQueueCount = opts?.clearQueue && queue ? queue.length : 0;
    if (queue && clearedQueueCount) {
      queue.length = 0;
      this.queueUpdated(sessionId, queue);
    }
    if (run) {
      run.summary.cancelling = true;
      run.abortController.abort();
    }
    return { kind: "ok" as const, cancelled: !!run, runId: run?.summary.runId, clearedQueueCount };
  }

  private start(item: QueuedTurn) {
    const { sessionId, backendId, model, presetId } = item;
    const start = { runId: crypto.randomUUID(), sessionId, backendId, model, presetId, startedAt: Date.now() };
    const done = Promise.withResolvers<void>();
    const run: ActiveRun = {
      summary: { ...start, cancelling: false, statusLine: "" },
      abortController: new AbortController(), events: [], subscribers: new Set(),
      finished: false, done: done.promise,
    };
    this.activeRuns.set(sessionId, run);
    this.emit("run:start", start);
    done.resolve(this.execute(run, item));
    return run;
  }

  private async execute(run: ActiveRun, item: QueuedTurn) {
    const { sessionId, runId, startedAt } = run.summary;
    const { signal } = run.abortController;
    let error: string | undefined;
    let finishReason: string | undefined;
    try {
      const validated = this.validate(item);
      if (validated.error !== undefined) throw new Error(validated.error);
      const { session, backendId, model, preset, prompt } = validated;
      if (backendId !== session.backendId || model !== session.model) {
        this.store.updateSession(sessionId, { backendId, model });
      }
      const history = resolveCompactedHistory(this.store.listMessages(sessionId));
      const message = this.store.appendMessage({
        sessionId, role: "user", content: prompt, backendId, model: preset?.model ?? model,
        meta: preset ? { presetId: preset.id } : undefined,
      });
      if (session.title === "New Session") {
        this.store.updateSession(sessionId, { title: initialSessionTitle(prompt) });
      }
      broadcast(run, { type: "user_message", message });
      const {hookRunner,getRedactionValues} = this.options;
      const ctx = {sessionId,workspacePath:session.cwd};
      const extra = hookRunner && await hookRunner.runBeforeRun({...ctx,signal});
      if (signal.aborted) {
        finishReason = "aborted";
        broadcast(run, {type:"done",finishReason});
        return;
      }
      const memories = this.store.listMemories();
      const values = getRedactionValues?.() ?? [];
      const safeHistory = values.length ? history.map(m => ({
        ...m, content:redactText(m.content,values),
        ...(m.meta && {meta:snapshotToolInput(m.meta,values) as typeof m.meta}),
      })) : history;
      const {systemPrompt} = resolveSessionSystemPrompt({systemPrompt:preset?.instructions ?? "",query:prompt,
        workspacePath:session.cwd,memories,redactionValues:values});
      const injected = extra && redactText(extra.injectedPrompt,values);
      const result = await this.kernel.runTurn({
        sessionId, prompt, history:safeHistory, branch: session.branch, presetId: preset?.id,
        systemPrompt: [systemPrompt,injected].filter(Boolean).join("\n\n"), cwd: session.cwd,
        backendId, model: preset?.model ?? model, signal,
      }, event => broadcast(run, event), /^\/compact(?:\s|$)/i.test(prompt) ? async invoke => {
        const turn = {sessionId, userMessageId: message.id, active: true};
        try {
          await this.turnContext.run(turn, invoke);
        } finally {
          // Callbacks spawned by a hook inherit ALS even after the hook has returned.
          turn.active = false;
        }
      } : undefined);
      error = result.error;
      finishReason = signal.aborted ? "aborted" : result.finishReason;
      const { assistantText, thinking, usage, durationMs } = result;
      // A tool or plugin may register a new secret after the original event was emitted.
      const latest = result.toolCalls?.length ? getRedactionValues?.() ?? [] : [];
      const toolCalls = latest.length ? result.toolCalls?.map(t => redactToolFields(t,latest)) : result.toolCalls;
      if (assistantText.trim() || thinking?.trim() || toolCalls?.length) {
        const reply = this.store.appendMessage({
          sessionId, role: "assistant", content: assistantText, backendId: result.backendId,
          model: result.model, meta: { presetId: preset?.id, durationMs, thinking, toolCalls, usage, error, finishReason },
        });
        broadcast(run, { type: "assistant_message", message: reply });
      }
      if (hookRunner) {
        await hookRunner.waitForSession(sessionId);
        await hookRunner.trigger("after_run",ctx);
      }
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause);
      finishReason = "error";
      broadcast(run, { type: "error", message: error });
      broadcast(run, { type: "done", finishReason });
    } finally {
      run.finished = true;
      if (this.activeRuns.get(sessionId) === run) this.activeRuns.delete(sessionId);
      const queue = this.queues.get(sessionId)!;
      if (!queue.length) this.queues.delete(sessionId);
      for (const subscriber of run.subscribers) subscriber.close();
      this.emit("run:end", {
        sessionId, runId, backendId: run.summary.backendId, durationMs: Date.now() - startedAt,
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
