import { resolve } from "node:path";
import { parseSshBackendId, boundedRedactedText, initialSessionTitle, redactHistoryText, redactMessage, redactSession } from "./context";
import type { HookRunner } from "./hooks";
import type { VidecyKernel } from "./kernel";
import { redactText } from "./redaction";
import type { RunManager, RunSubmitInput } from "./run-manager";
import type { SettingsManager } from "./settings";
import type { SessionStore } from "./store";
import type {
  BoardCardDispatchInput,
  BoardCardDispatchResult,
  BoardCardInput,
  BoardCardListFilter,
  BoardCardPatch,
  BoardCardRecord,
  LeadService,
  SessionRecord,
  SpawnWorkerInput,
  SpawnWorkerResult,
  WorkerRunDispatch,
  WorkerRunState,
} from "./types";

export const MAX_WORKERS_PER_LEAD = 8;
export const MAX_BOARD_CARDS = 500;
export const BOARD_STATUSES = ["todo", "in_progress", "review", "done"] as const;
export const BOARD_PRIORITIES = ["low", "medium", "high"] as const;

export class OrchestrationError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409 | 503 = 400,
  ) {
    super(message);
    this.name = "OrchestrationError";
  }
}

export interface BoardService {
  listCards(filter?: BoardCardListFilter): BoardCardRecord[];
  getCard(id: string): BoardCardRecord;
  createCard(input: BoardCardInput): BoardCardRecord;
  updateCard(id: string, patch: BoardCardPatch): BoardCardRecord;
  deleteCard(id: string): void;
  dispatchCard(id: string, input: BoardCardDispatchInput): BoardCardDispatchResult;
}

interface Dependencies {
  store: SessionStore;
  kernel: VidecyKernel;
  runManager: RunManager;
  hookRunner: HookRunner;
  settings: SettingsManager;
  defaultCwd: string;
  getRedactionValues(): readonly string[];
  isClosing(): boolean;
  validateCwdDirectory(raw: unknown): { ok: true; cwd: string } | { ok: false; error: string };
}

const runFields = ["prompt", "backendId", "model", "presetId"];
const cardFields = ["title", "description", "priority", "status", "workspacePath", "sessionId"];

function fields(input: object, allowed: string[]) {
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    Object.keys(input).some((k) => !allowed.includes(k))
  )
    throw new OrchestrationError("无效的请求字段");
}

function checkedText(value: unknown, name: string, max: number, singleLine = false) {
  if (
    typeof value !== "string" ||
    value.includes("\0") ||
    (singleLine && /[\r\n\u2028\u2029]/.test(value)) ||
    !value.trim() ||
    value.trim().length > max
  )
    throw new OrchestrationError("无效的 " + name);
  return value.trim();
}

function canonical(path: string) {
  const absolute = resolve(path);
  return process.platform === "win32" ? absolute.toLowerCase() : absolute;
}

export function createOrchestrationServices({
  store,
  kernel,
  runManager,
  hookRunner,
  settings,
  defaultCwd,
  getRedactionValues,
  isClosing,
  validateCwdDirectory,
}: Dependencies): { lead: LeadService; board: BoardService } {
  function available() {
    if (isClosing()) throw new OrchestrationError("Server closing", 503);
  }

  // Redact free text, preserving schema keys, opaque IDs, enums and numeric counters.
  function safe(text: string, values?: readonly string[]): string;
  function safe(text: string | undefined, values?: readonly string[]): string | undefined;
  function safe(text: string | undefined, values = getRedactionValues()) {
    return text === undefined ? undefined : redactText(text, values);
  }

  function publicSession(record: SessionRecord, values = getRedactionValues()): SessionRecord {
    return redactSession(record, values, values.length ? store.firstUserPrompt(record.id) : undefined);
  }

  function publicCard(card: BoardCardRecord, values = getRedactionValues()): BoardCardRecord {
    return {
      ...card,
      title: boundedRedactedText(safe(card.title, values), 200),
      description: boundedRedactedText(safe(card.description, values), 8000),
      workspacePath: safe(card.workspacePath, values),
    };
  }

  function workspace(raw: string) {
    const values = getRedactionValues();
    if (typeof raw !== "string" || raw.includes("\0") || redactText(raw, values) !== raw)
      throw new OrchestrationError("无效的工作目录");
    const result = validateCwdDirectory(raw);
    if (!result.ok) throw new OrchestrationError(redactText(result.error, values));
    if (redactText(result.cwd, values) !== result.cwd) throw new OrchestrationError("工作目录含有密钥");
    return result.cwd;
  }

  function session(id: string) {
    const record = typeof id === "string" && store.getSession(id);
    if (!record) throw new OrchestrationError("Session not found", 404);
    return record;
  }

  function ownedWorker(parentId: string, id: string) {
    session(parentId);
    const worker = session(id);
    if (worker.parentSessionId !== parentId) throw new OrchestrationError("Worker not found", 404);
    return worker;
  }

  function turn(input: Pick<SpawnWorkerInput, "prompt" | "model" | "presetId" | "backendId">, fallback: string) {
    const { backendId = fallback, model, presetId } = input;
    const ssh = typeof backendId === "string" && parseSshBackendId(backendId);
    if (ssh && !store.remoteHosts.get(ssh.hostId)) throw new OrchestrationError("远程主机不存在", 404);
    if (typeof backendId !== "string" || !kernel.getBackend(backendId)) throw new OrchestrationError("后端未注册");
    if (safe(backendId) !== backendId) throw new OrchestrationError("backendId 含有密钥");
    if (model !== undefined && typeof model !== "string") throw new OrchestrationError("无效的 model");
    if (
      presetId !== undefined &&
      !kernel.listPresets().some((p) => p.id === presetId && (!p.backendId || p.backendId === backendId))
    )
      throw new OrchestrationError("预设不存在或与后端不兼容");
    const prompt = redactText(checkedText(input.prompt, "prompt", 32000), getRedactionValues());
    return { prompt, backendId, model: safe(model), presetId };
  }

  function submit(input: RunSubmitInput, newlyCreated = false): WorkerRunDispatch {
    const result = runManager.submit(input);
    if (result.kind === "error") {
      if (newlyCreated) store.deleteSession(input.sessionId);
      throw new OrchestrationError(safe(result.error), result.status);
    }
    if (result.kind === "stream") {
      void result.stream.cancel().catch(() => {});
      return { kind: "started", runId: result.runId };
    }
    const item = { ...result.item, prompt: safe(result.item.prompt), model: safe(result.item.model) };
    const queued = { item, queueLength: result.queue.length };
    return result.kind === "queued"
      ? { kind: "queued", ...queued }
      : { kind: "steered", ...queued, cancelledRunId: result.cancelledRunId };
  }

  function start(input: SpawnWorkerInput, fallback: string, cwd: string, parentSessionId?: string): SpawnWorkerResult {
    const policy = settings.getAgents();
    if (!policy.enabled || !policy.subAgentsEnabled) throw new OrchestrationError("智能体团队已禁用");
    const preset = kernel.listPresets().find((p) => p.id === input.presetId);
    const request = turn(input, preset?.backendId || policy.codingAgentBackendId || fallback);
    const effort = policy.workerReasoningEffort;
    const title =
      input.title === undefined ? initialSessionTitle(request.prompt) : checkedText(input.title, "title", 200, true);
    const role = input.role === undefined ? undefined : checkedText(input.role, "role", 64, true);
    if (input.isolated !== undefined && typeof input.isolated !== "boolean")
      throw new OrchestrationError("无效的 isolated");
    const parent = parentSessionId ? session(parentSessionId) : undefined;
    const ssh = parseSshBackendId(request.backendId);
    const host = ssh && store.remoteHosts.get(ssh.hostId);
    const worker = store.createSession({
      remoteHostId: host?.id ?? parent?.remoteHostId,
      remoteCwd: host ? (parent?.remoteHostId === host.id ? parent.remoteCwd : undefined) ?? host.defaultCwd : parent?.remoteCwd,
      title: safe(title),
      workerRole: role && boundedRedactedText(safe(role),64),
      parentSessionId,
      isolated: preset?.isolated || input.isolated,
      reasoningEffort:
        preset?.reasoningEffort ??
        (effort === "inherit" ? parent?.reasoningEffort : effort),
      cwd,
      backendId: request.backendId,
      model: request.model,
    });
    const run = submit({ ...request, sessionId: worker.id, enqueue: true }, true);
    if (run.kind === "steered") throw new Error("Unexpected steer on new session");
    hookRunner.triggerAsync("session_created", { sessionId: worker.id, workspacePath: cwd });
    return { worker: publicSession(worker), run };
  }

  function inspect(worker: SessionRecord, values: readonly string[]) {
    const { activeRun, queue } = runManager.getSessionRun(worker.id)!;
    const { messageCount, latestReply, lastError } = store.workerActivity(worker.id);
    const status: WorkerRunState = activeRun ? "running" : queue.length ? "queued" : lastError ? "error" : "idle";
    return {
      activeRun,
      queueLength: queue.length,
      status,
      messageCount,
      latestReply: latestReply && redactHistoryText(latestReply, values),
      lastError: safe(lastError, values),
    };
  }

  const lead: LeadService = {
    get maxWorkersPerLead() {
      return Math.max(1, Math.min(16, settings.getAgents().maxWorkersPerLead));
    },
    listWorkers(leadSessionId) {
      available();
      const parent = session(leadSessionId);
      const values = getRedactionValues();
      const workers = store.listWorkers(leadSessionId).map((session) => {
        const { latestReply, ...state } = inspect(session, values);
        return { session: publicSession(session, values), ...state, lastAssistantPreview: latestReply?.slice(0, 200) };
      });
      return {
        leadSessionId,
        maxWorkers: lead.maxWorkersPerLead,
        workers,
        canSpawn:
          settings.getAgents().enabled &&
          settings.getAgents().subAgentsEnabled &&
          !parent.parentSessionId &&
          workers.length < lead.maxWorkersPerLead,
      };
    },
    spawnWorker(leadSessionId, input) {
      available();
      const parent = session(leadSessionId);
      if (parent.parentSessionId) throw new OrchestrationError("子会话禁止再派生子会话（禁止递归套娃）");
      if (store.countWorkers(leadSessionId) >= lead.maxWorkersPerLead)
        throw new OrchestrationError(`单个 Lead 会话最多创建 ${lead.maxWorkersPerLead} 个 Worker`);
      fields(input, [...runFields, "role", "title", "cwd", "isolated"]);
      return start(input, parent.backendId, workspace(input.cwd === undefined ? parent.cwd : input.cwd), leadSessionId);
    },
    sendToWorker(leadSessionId, workerId, input) {
      available();
      const worker = ownedWorker(leadSessionId, workerId);
      fields(input, [...runFields, "steer"]);
      const { steer = false } = input;
      if (typeof steer !== "boolean") throw new OrchestrationError("无效的 steer");
      const request = turn(input, worker.backendId);
      if (input.model === undefined && request.backendId === worker.backendId) request.model = safe(worker.model);
      return submit({ ...request, sessionId: workerId, enqueue: !steer, steer });
    },
    readWorker(leadSessionId, workerId, { limit = 20 } = {}) {
      available();
      const worker = ownedWorker(leadSessionId, workerId);
      if (!Number.isInteger(limit) || limit < 1 || limit > 100)
        throw new OrchestrationError("limit 须为 1..100 的整数");
      const values = getRedactionValues();
      const { status, activeRun, queueLength, latestReply } = inspect(worker, values);
      const messages = store.listMessages(worker.id, limit).map(m => {
        const {meta,...message} = redactMessage(m, values);
        if (!meta) return message;
        const {attachments,...rest} = meta;
        const images = attachments?.map(({id,mimeType,name,size}) => ({id,type:"image" as const,mimeType,name,size}));
        return {...message,meta:images ? {...rest,attachments:images} : rest};
      });
      return { worker: publicSession(worker, values), status, activeRun, queueLength, messages, latestReply };
    },
  };

  function cardById(id: string) {
    const card = store.getBoardCard(id);
    if (!card) throw new OrchestrationError("卡片不存在", 404);
    return card;
  }

  function cardData(input: BoardCardPatch, current?: BoardCardRecord) {
    fields(input, cardFields);
    const {
      title,
      description = "",
      status = "todo",
      priority = "medium",
      workspacePath = defaultCwd,
      sessionId = null,
    } = { ...current, ...input };
    if (typeof description !== "string" || description.length > 8000 || description.includes("\0"))
      throw new OrchestrationError("无效的 description");
    if (!BOARD_STATUSES.includes(status) || !BOARD_PRIORITIES.includes(priority))
      throw new OrchestrationError("无效的状态或优先级");
    if (sessionId !== null && (typeof sessionId !== "string" || !store.getSession(sessionId)))
      throw new OrchestrationError("关联会话不存在");
    return {
      title: boundedRedactedText(safe(checkedText(title, "title", 200, true)), 200),
      description: boundedRedactedText(safe(description), 8000),
      status,
      priority,
      workspacePath: workspace(workspacePath),
      sessionId,
    };
  }

  const board: BoardService = {
    listCards(filter = {}) {
      fields(filter, ["status", "workspacePath"]);
      const { status, workspacePath } = filter;
      if (status !== undefined && !BOARD_STATUSES.includes(status)) throw new OrchestrationError("无效的状态");
      const cwd = workspacePath === undefined ? undefined : canonical(workspace(workspacePath));
      const values = getRedactionValues();
      return store
        .listBoardCards({ status })
        .filter((card) => cwd === undefined || canonical(card.workspacePath) === cwd)
        .map((card) => publicCard(card, values));
    },
    getCard(id) {
      return publicCard(cardById(id));
    },
    createCard(input) {
      if (store.countBoardCards() >= MAX_BOARD_CARDS) throw new OrchestrationError("最多创建 500 张卡片");
      return publicCard(store.createBoardCard(cardData(input)));
    },
    updateCard(id, patch) {
      const data = cardData(patch, cardById(id));
      return publicCard(store.updateBoardCard(id, data)!);
    },
    deleteCard(id) {
      if (!store.deleteBoardCard(id)) throw new OrchestrationError("卡片不存在", 404);
    },
    dispatchCard(id, input) {
      available();
      const stored = cardById(id);
      const card = publicCard(stored);
      if (card.sessionId && runManager.isRunning(card.sessionId))
        throw new OrchestrationError("该卡片关联会话正在运行", 409);
      fields(input, [...runFields, "leadSessionId", "role", "isolated"]);
      const {
        leadSessionId,
        role,
        isolated,
        backendId,
        model,
        presetId,
        prompt = card.description ? "# " + card.title + "\n\n" + card.description : card.title,
      } = input;
      if (leadSessionId !== undefined && (typeof leadSessionId !== "string" || !leadSessionId.trim()))
        throw new OrchestrationError("无效的 leadSessionId");
      if (role !== undefined) checkedText(role, "role", 64, true);
      const cwd = workspace(stored.workspacePath);
      const request = { prompt, title: card.title, isolated, backendId, model, presetId };
      const { worker: created, run } = leadSessionId
        ? lead.spawnWorker(leadSessionId, { ...request, role: role ?? "board", cwd })
        : start(
            request,
            settings.resolveDefaultBackendId((id) => !!kernel.getBackend(id)),
            cwd,
          );
      const updated = store.updateBoardCard(id, {
        ...card,
        workspacePath: cwd,
        status: "in_progress",
        sessionId: created.id,
      })!;
      return { card: publicCard(updated), session: created, run };
    },
  };
  return { lead, board };
}
