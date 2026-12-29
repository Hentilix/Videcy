import { existsSync, readFileSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { RuntimeService, VidecyPlugin } from "../src/core/types";

export interface SchedulerConfig {
  storePath?: string;
  maxJobs?: number;
}

export interface ScheduledJob {
  scheduleMode?: "daily" | "weekdays" | "interval" | "once" | "cron";
  runAt?: number | string;
  sessionStrategy?: "fixed" | "new";
  reasoningEffort?: "high" | "medium" | "low";
  mcpServers?: string[];
  lastSessionId?: string;
  history?: { at: number; sessionId: string; status: string; error?: string }[];
  id: string;
  name: string;
  sessionId: string;
  prompt: string;
  intervalSeconds?: number;
  cron?: string;
  backendId?: string;
  model?: string;
  presetId?: string;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
  nextRunAt: number | null;
  lastRunAt: number | null;
  lastRunStatus: "started" | "queued" | "error" | null;
  lastError: string | null;
  runCount: number;
}

export interface ParsedCron {
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
  domWildcard: boolean;
  dowWildcard: boolean;
}

const MAX_INTERVAL_SECONDS = 2_592_000;
const MAX_TIMEOUT_DELAY_MS = 2_147_483_647;

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

async function readObjectBody<T = Record<string, unknown>>(req: Request): Promise<T | null> {
  const text = await req.text();
  try {
    const parsed = text ? JSON.parse(text) : {};
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as T) : null;
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

function parseCronField(
  raw: string,
  min: number,
  max: number,
  normalizeSevenToZero = false,
): { ok: true; values: Set<number>; isWildcard: boolean } | { ok: false; error: string } {
  const field = raw.trim();
  if (!field) return { ok: false, error: "Empty cron field" };
  const values = new Set<number>();
  const isWildcard = field === "*";

  for (const part of field.split(",")) {
    const seg = part.trim();
    if (!seg) return { ok: false, error: `Empty segment in cron field "${raw}"` };
    const slashParts = seg.split("/");
    if (slashParts.length > 2) {
      return { ok: false, error: `Invalid step syntax in "${seg}"` };
    }
    const base = slashParts[0]!;
    let step = 1;
    if (slashParts.length === 2) {
      if (!/^\d+$/.test(slashParts[1]!)) {
        return { ok: false, error: `Invalid step value in "${seg}"` };
      }
      step = Number.parseInt(slashParts[1]!, 10);
      if (step < 1) return { ok: false, error: `Step must be >= 1 in "${seg}"` };
    }

    let rangeStart: number;
    let rangeEnd: number;
    if (base === "*") {
      rangeStart = min;
      rangeEnd = max;
    } else if (base.includes("-")) {
      const bounds = base.split("-");
      if (bounds.length !== 2 || !/^\d+$/.test(bounds[0]!) || !/^\d+$/.test(bounds[1]!)) {
        return { ok: false, error: `Invalid range "${base}"` };
      }
      rangeStart = Number.parseInt(bounds[0]!, 10);
      rangeEnd = Number.parseInt(bounds[1]!, 10);
      if (rangeStart > rangeEnd) {
        return { ok: false, error: `Range start > end in "${base}"` };
      }
    } else {
      if (!/^\d+$/.test(base)) {
        return { ok: false, error: `Invalid number "${base}"` };
      }
      rangeStart = Number.parseInt(base, 10);
      rangeEnd = slashParts.length === 2 ? max : rangeStart;
    }

    const allowedMax = normalizeSevenToZero ? 7 : max;
    if (rangeStart < min || rangeEnd > allowedMax) {
      return { ok: false, error: `Value out of range [${min}, ${allowedMax}] in "${seg}"` };
    }

    for (let v = rangeStart; v <= rangeEnd; v += step) {
      values.add(normalizeSevenToZero && v === 7 ? 0 : v);
    }
  }

  if (values.size === 0) {
    return { ok: false, error: `Cron field "${raw}" matched no values` };
  }
  return { ok: true, values, isWildcard };
}

export function validateCron(
  expr: string,
): { ok: true; parsed: ParsedCron } | { ok: false; error: string } {
  if (typeof expr !== "string") {
    return { ok: false, error: "Cron expression must be a string" };
  }
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) {
    return { ok: false, error: "Cron expression must have exactly 5 fields: min hour dom month dow" };
  }
  const minRes = parseCronField(fields[0]!, 0, 59);
  if (!minRes.ok) return { ok: false, error: `minute: ${minRes.error}` };
  const hourRes = parseCronField(fields[1]!, 0, 23);
  if (!hourRes.ok) return { ok: false, error: `hour: ${hourRes.error}` };
  const domRes = parseCronField(fields[2]!, 1, 31);
  if (!domRes.ok) return { ok: false, error: `day-of-month: ${domRes.error}` };
  const monthRes = parseCronField(fields[3]!, 1, 12);
  if (!monthRes.ok) return { ok: false, error: `month: ${monthRes.error}` };
  const dowRes = parseCronField(fields[4]!, 0, 6, true);
  if (!dowRes.ok) return { ok: false, error: `day-of-week: ${dowRes.error}` };

  return {
    ok: true,
    parsed: {
      minutes: minRes.values,
      hours: hourRes.values,
      daysOfMonth: domRes.values,
      months: monthRes.values,
      daysOfWeek: dowRes.values,
      domWildcard: domRes.isWildcard,
      dowWildcard: dowRes.isWildcard,
    },
  };
}

export function nextCronTime(expr: string, fromMs: number): number | null {
  const validated = validateCron(expr);
  if (!validated.ok) return null;
  const { minutes, hours, daysOfMonth, months, daysOfWeek, domWildcard, dowWildcard } =
    validated.parsed;

  const start = new Date(fromMs);
  start.setSeconds(0, 0);
  start.setMinutes(start.getMinutes() + 1);

  const maxYear = start.getFullYear() + 5;
  const cursor = new Date(start.getTime());

  while (cursor.getFullYear() <= maxYear) {
    const month = cursor.getMonth() + 1;
    if (!months.has(month)) {
      cursor.setMonth(cursor.getMonth() + 1, 1);
      cursor.setHours(0, 0, 0, 0);
      continue;
    }

    const dom = cursor.getDate();
    const dow = cursor.getDay();
    const domMatch = daysOfMonth.has(dom);
    const dowMatch = daysOfWeek.has(dow);
    const dayMatches =
      domWildcard && dowWildcard
        ? true
        : domWildcard
          ? dowMatch
          : dowWildcard
            ? domMatch
            : domMatch || dowMatch;

    if (!dayMatches) {
      cursor.setDate(cursor.getDate() + 1);
      cursor.setHours(0, 0, 0, 0);
      continue;
    }

    const hour = cursor.getHours();
    if (!hours.has(hour)) {
      cursor.setHours(hour + 1, 0, 0, 0);
      continue;
    }

    const minute = cursor.getMinutes();
    if (!minutes.has(minute)) {
      cursor.setMinutes(minute + 1, 0, 0);
      continue;
    }

    return cursor.getTime();
  }

  return null;
}

function computeNextRunAt(
  job: Pick<ScheduledJob, "intervalSeconds" | "cron" | "scheduleMode" | "runAt">,
  fromMs: number,
): number | null {
  if (job.scheduleMode === "once") return Number(job.runAt);
  if (typeof job.intervalSeconds === "number") {
    return fromMs + job.intervalSeconds * 1000;
  }
  if (typeof job.cron === "string") {
    return nextCronTime(job.cron, fromMs);
  }
  return null;
}

function formatScheduleSpec(job: ScheduledJob): string {
  if (typeof job.intervalSeconds === "number") return `every ${job.intervalSeconds}s`;
  if (typeof job.cron === "string") return `cron \`${job.cron}\``;
  return "unknown";
}

function formatTimestamp(ms: number | null): string {
  if (!ms) return "—";
  return new Date(ms).toISOString().replace("T", " ").slice(0, 19) + "Z";
}

function isValidPersistedJob(raw: unknown): raw is ScheduledJob {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const r = raw as Record<string, unknown>;
  if (
    typeof r.id !== "string" ||
    !r.id ||
    typeof r.name !== "string" ||
    typeof r.sessionId !== "string" ||
    !r.sessionId ||
    typeof r.prompt !== "string" ||
    !r.prompt ||
    typeof r.enabled !== "boolean"
  ) {
    return false;
  }
  const hasInterval =
    typeof r.intervalSeconds === "number" &&
    Number.isInteger(r.intervalSeconds) &&
    r.intervalSeconds >= 1 &&
    r.intervalSeconds <= MAX_INTERVAL_SECONDS;
  const hasCron = typeof r.cron === "string" && validateCron(r.cron).ok;
  if (r.scheduleMode === "once") return typeof r.runAt === "number" && Number.isFinite(r.runAt);
  return hasInterval !== hasCron;
}

const schedulerPlugin: VidecyPlugin = {
  name: "scheduler",
  configSchema: [{ key: "maxJobs", label: "任务上限", type: "number", min: 1, max: 200, default: 50 }],
  description: "Background interval and 5-field cron job scheduler that submits turns into session queues.",
  setup(ctx) {
    const cfg = ctx.getConfig<SchedulerConfig>() ?? {};
    const secrets = ctx.getService<import("../src/core/types").SecretsService>("secrets");
    function json(data: unknown, status = 200) {
      const keys = secrets?.getRedactionValues() ?? [];
      return new Response(
        JSON.stringify(data, (_, v) =>
          typeof v === "string" ? keys.reduce((s, k) => s.replaceAll(k, "[REDACTED]"), v) : v,
        ),
        { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } },
      );
    }
    const maxJobs = clampInt(cfg.maxJobs, 50, 1, 200);
    const runtime = ctx.getService<RuntimeService>("runtime");
    const persistedPath =
      typeof cfg.storePath === "string" && cfg.storePath.trim()
        ? resolve(cfg.storePath.trim())
        : runtime?.dataDir
          ? join(runtime.dataDir, "scheduler.json")
          : null;

    const jobs = new Map<string, ScheduledJob>();
    const timers = new Map<string, ReturnType<typeof setTimeout>>();
    let disposed = false;
    let persistChain: Promise<void> = Promise.resolve();

    // Serialize the read, snapshot write and publication together, including timer firings.
    async function change<T>(apply: () => Promise<T>): Promise<T> {
      const previous = persistChain;
      const gate = Promise.withResolvers<void>();
      persistChain = gate.promise;
      await previous;
      try {
        return await apply();
      } finally {
        gate.resolve();
      }
    }

    async function persistJobs(state = jobs) {
      if (!persistedPath) return;
      const snapshot = JSON.stringify({ version: 1, jobs: [...state.values()] }, null, 2);
      await mkdir(dirname(persistedPath), { recursive: true });
      const tmpPath = `${persistedPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
      try {
        await writeFile(tmpPath, snapshot, "utf8");
        await rename(tmpPath, persistedPath);
      } catch (err) {
        await rm(tmpPath, { force: true });
        throw err;
      }
    }

    async function commitJob(id: string, job?: ScheduledJob) {
      const next = new Map(jobs);
      if (job) next.set(id, job);
      else next.delete(id);
      await persistJobs(next);
      if (job) {
        jobs.set(id, job);
        armJobTimer(job);
      } else {
        jobs.delete(id);
        clearJobTimer(id);
      }
    }

    async function setEnabled(job: ScheduledJob, enabled: boolean) {
      const updatedAt = Date.now();
      const next = { ...job, enabled, updatedAt, nextRunAt: enabled ? computeNextRunAt(job, updatedAt) : null };
      await commitJob(job.id, next);
      return next;
    }

    function clearJobTimer(jobId: string): void {
      const existing = timers.get(jobId);
      if (existing !== undefined) {
        clearTimeout(existing);
        timers.delete(jobId);
      }
    }

    function armJobTimer(job: ScheduledJob): void {
      clearJobTimer(job.id);
      if (disposed || !job.enabled) {
        job.nextRunAt = null;
        return;
      }
      const now = Date.now();
      if (!job.nextRunAt || job.nextRunAt <= now) {
        job.nextRunAt = computeNextRunAt(job, now);
      }
      if (!job.nextRunAt) return;
      const scheduledAt = job.nextRunAt;
      const delay = Math.max(1, scheduledAt - now);
      if (delay > MAX_TIMEOUT_DELAY_MS) {
        const handle = setTimeout(() => {
          timers.delete(job.id);
          if (disposed || !job.enabled || !jobs.has(job.id)) return;
          armJobTimer(job);
        }, MAX_TIMEOUT_DELAY_MS);
        timers.set(job.id, handle);
        return;
      }
      const handle = setTimeout(() => {
        timers.delete(job.id);
        if (disposed || !job.enabled || !jobs.has(job.id)) return;
        const firedAt = Date.now();
        if (firedAt < scheduledAt) {
          armJobTimer(job);
          return;
        }
        void change(async () => {
          if (disposed || jobs.get(job.id) !== job || !job.enabled) return;
          executeJob(job, false, scheduledAt);
          await persistJobs();
        }).catch((error) => console.error("Scheduler timer failed", job.id, error));
      }, delay);
      timers.set(job.id, handle);
    }

    function executeJob(
      job: ScheduledJob,
      isManual: boolean,
      scheduledAt?: number,
    ):
      | { kind: "started"; runId: string }
      | { kind: "queued"; itemId: string; queueLength: number }
      | { kind: "error"; status: number; error: string } {
      const now = Date.now();
      let result:
        | { kind: "started"; runId: string }
        | { kind: "queued"; itemId: string; queueLength: number }
        | { kind: "error"; status: number; error: string };

      if (!runtime) {
        result = { kind: "error", status: 503, error: "Runtime service unavailable" };
      } else {
        const base = runtime.getSession(job.sessionId);
        job.lastSessionId = job.sessionId;
        if (job.sessionStrategy === "new" && base) {
          if (!runtime.createSession) throw Error("无法创建任务会话");
          job.lastSessionId = runtime.createSession({
            title: job.name,
            cwd: base.cwd,
            isolated: base.isolated,
            backendId: job.backendId ?? base.backendId,
            model: job.model ?? (job.backendId ? undefined : base.model),
            reasoningEffort: job.reasoningEffort ?? base.reasoningEffort,
          }).id;
        }
        const submitted = runtime.submitTurn({
          sessionId: job.lastSessionId,
          scheduled: true,
          allowedMcpServers: job.mcpServers,
          reasoningEffort: job.reasoningEffort,
          prompt: job.prompt,
          backendId: job.backendId,
          model: job.model,
          presetId: job.presetId,
          enqueue: true,
        });
        if (submitted.kind === "started") {
          result = { kind: "started", runId: submitted.runId };
        } else if (submitted.kind === "queued" || submitted.kind === "steered") {
          result = {
            kind: "queued",
            itemId: submitted.item.id,
            queueLength: submitted.queueLength,
          };
        } else {
          result = { kind: "error", status: submitted.status, error: submitted.error };
        }
      }

      job.lastRunAt = now;
      job.updatedAt = now;
      job.runCount += 1;
      if (result.kind === "started") {
        job.lastRunStatus = "started";
        job.lastError = null;
      } else if (result.kind === "queued") {
        job.lastRunStatus = "queued";
        job.lastError = null;
      } else {
        job.lastRunStatus = "error";
        job.lastError = result.error;
      }

      job.history = [
        {
          at: now,
          sessionId: job.lastSessionId ?? job.sessionId,
          status: result.kind,
          error: job.lastError ?? undefined,
        },
        ...(job.history ?? []),
      ].slice(0, 10);
      if (job.scheduleMode === "once") {
        clearJobTimer(job.id);
        job.enabled = false;
        job.nextRunAt = null;
      } else if (!isManual) {
        if (job.enabled && !disposed) {
          const baseMs = Math.max(now, scheduledAt ?? now);
          job.nextRunAt = computeNextRunAt(job, baseMs);
          armJobTimer(job);
        } else {
          job.nextRunAt = null;
        }
      }
      return result;
    }

    // Load persisted jobs synchronously on setup so state is immediately ready
    if (persistedPath && existsSync(persistedPath)) {
      try {
        const raw = JSON.parse(readFileSync(persistedPath, "utf8")) as { jobs?: unknown[] };
        if (Array.isArray(raw?.jobs)) {
          for (const item of raw.jobs) {
            if (!isValidPersistedJob(item)) continue;
            const restored: ScheduledJob = {
              scheduleMode: item.scheduleMode ?? (item.cron ? "cron" : "interval"),
              runAt: item.runAt,
              sessionStrategy: item.sessionStrategy ?? "fixed",
              reasoningEffort: item.reasoningEffort,
              mcpServers: item.mcpServers,
              history: item.history?.slice(0, 10) ?? [],
              lastSessionId: item.lastSessionId,
              id: item.id,
              name: item.name,
              sessionId: item.sessionId,
              prompt: item.prompt,
              ...(typeof item.intervalSeconds === "number"
                ? { intervalSeconds: item.intervalSeconds }
                : {}),
              ...(typeof item.cron === "string" ? { cron: item.cron } : {}),
              ...(typeof item.backendId === "string" ? { backendId: item.backendId } : {}),
              ...(typeof item.model === "string" ? { model: item.model } : {}),
              ...(typeof item.presetId === "string" ? { presetId: item.presetId } : {}),
              enabled: item.enabled,
              createdAt: typeof item.createdAt === "number" ? item.createdAt : Date.now(),
              updatedAt: typeof item.updatedAt === "number" ? item.updatedAt : Date.now(),
              nextRunAt: typeof item.nextRunAt === "number" ? item.nextRunAt : null,
              lastRunAt: typeof item.lastRunAt === "number" ? item.lastRunAt : null,
              lastRunStatus:
                item.lastRunStatus === "started" ||
                item.lastRunStatus === "queued" ||
                item.lastRunStatus === "error"
                  ? item.lastRunStatus
                  : null,
              lastError: typeof item.lastError === "string" ? item.lastError : null,
              runCount: typeof item.runCount === "number" && item.runCount >= 0 ? item.runCount : 0,
            };
            jobs.set(restored.id, restored);
          }
        }
      } catch {
        // Ignore unreadable or corrupted persistence file on startup
      }
    }

    for (const job of jobs.values()) {
      if (job.enabled) {
        job.nextRunAt = computeNextRunAt(job, Date.now());
        armJobTimer(job);
      }
    }

    ctx.effect(() => {
      return async () => {
        disposed = true;
        for (const handle of timers.values()) {
          clearTimeout(handle);
        }
        timers.clear();
        await persistChain;
      };
    });

    function createJob(input: {
      scheduleMode?:unknown;runAt?:unknown;sessionStrategy?:unknown;reasoningEffort?:unknown;mcpServers?:unknown;
      name?: unknown;
      sessionId?: unknown;
      prompt?: unknown;
      intervalSeconds?: unknown;
      cron?: unknown;
      backendId?: unknown;
      model?: unknown;
      presetId?: unknown;
      enabled?: unknown;
    },old?:ScheduledJob): { ok: true; job: ScheduledJob } | { ok: false; status: number; error: string } {
      if (!old && jobs.size >= maxJobs) {
        return { ok: false, status: 400, error: `Maximum scheduled jobs (${maxJobs}) reached` };
      }
      const sessionId = typeof input.sessionId === "string" ? input.sessionId.trim() : "";
      if (!sessionId) {
        return { ok: false, status: 400, error: "sessionId is required" };
      }
      if (!runtime) {
        return { ok: false, status: 503, error: "Runtime service unavailable" };
      }
      if (!runtime.getSession(sessionId)) {
        return { ok: false, status: 404, error: "Session not found" };
      }
      const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
      if (!prompt) {
        return { ok: false, status: 400, error: "prompt is required" };
      }

      const values = secrets?.getRedactionValues() ?? [];
      if (
        [
          input.name,
          input.prompt,
          input.backendId,
          input.model,
          input.presetId,
          ...(Array.isArray(input.mcpServers) ? input.mcpServers : []),
        ].some((v) => typeof v === "string" && values.some((k) => v.includes(k)))
      )
        return { ok: false, status: 400, error: "任务包含密钥" };
      const scheduleMode = input.scheduleMode ?? (input.cron ? "cron" : "interval");
      const sessionStrategy = input.sessionStrategy ?? "fixed";
      const mcpServers = input.mcpServers ?? undefined,
        reasoningEffort = input.reasoningEffort ?? undefined;
      const invalid = { ok: false, status: 400, error: "调度参数无效" } as const;
      if (
        !["daily", "weekdays", "once", "interval", "cron"].includes(scheduleMode as string) ||
        !["fixed", "new"].includes(sessionStrategy as string) ||
        (reasoningEffort !== undefined && !["low", "medium", "high"].includes(reasoningEffort as string)) ||
        (mcpServers !== undefined &&
          (!Array.isArray(mcpServers) || mcpServers.some((n) => typeof n !== "string" || !n.trim()))) ||
        (input.enabled !== undefined && typeof input.enabled !== "boolean")
      )
        return invalid;
      let runAt: number | string | undefined;
      if (scheduleMode === "daily" || scheduleMode === "weekdays") {
        if (typeof input.runAt !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(input.runAt)) return invalid;
        runAt = input.runAt;
        const [h, m] = runAt.split(":").map(Number);
        input.cron = m + " " + h + " * * " + (scheduleMode === "daily" ? "*" : "1-5");
      } else if (scheduleMode === "once") {
        runAt = typeof input.runAt === "number" ? input.runAt : Date.parse(String(input.runAt));
        if (!Number.isFinite(runAt) || runAt <= Date.now()) return invalid;
      }
      const hasInterval = input.intervalSeconds !== undefined && input.intervalSeconds !== null;
      const hasCron = input.cron !== undefined && input.cron !== null && input.cron !== "";
      if (
        scheduleMode === "once"
          ? hasInterval || hasCron
          : hasInterval === hasCron ||
            (scheduleMode === "interval" && !hasInterval) ||
            (scheduleMode === "cron" && !hasCron)
      ) {
        return {
          ok: false,
          status: 400,
          error: "Provide exactly one of intervalSeconds or cron",
        };
      }

      let intervalSeconds: number | undefined;
      let cron: string | undefined;
      if (hasInterval) {
        if (
          typeof input.intervalSeconds !== "number" ||
          !Number.isInteger(input.intervalSeconds) ||
          input.intervalSeconds < 1 ||
          input.intervalSeconds > MAX_INTERVAL_SECONDS
        ) {
          return {
            ok: false,
            status: 400,
            error: `intervalSeconds must be an integer between 1 and ${MAX_INTERVAL_SECONDS}`,
          };
        }
        intervalSeconds = input.intervalSeconds;
      } else if (hasCron) {
        if (typeof input.cron !== "string") {
          return { ok: false, status: 400, error: "cron must be a 5-field string" };
        }
        const checked = validateCron(input.cron);
        if (!checked.ok) {
          return { ok: false, status: 400, error: `Invalid cron: ${checked.error}` };
        }
        const trimmedCron = input.cron.trim();
        if (nextCronTime(trimmedCron, Date.now()) === null) {
          return {
            ok: false,
            status: 400,
            error: "Invalid cron: expression never matches any valid calendar date",
          };
        }
        cron = trimmedCron;
      }

      const enabled = input.enabled === undefined ? true : Boolean(input.enabled);
      const name =
        typeof input.name === "string" && input.name.trim()
          ? input.name.trim().slice(0, 80)
          : prompt.slice(0, 48);
      const now = Date.now();
      const job: ScheduledJob = {
        id: old?.id ?? crypto.randomUUID(),
        scheduleMode: scheduleMode as ScheduledJob["scheduleMode"],
        runAt,
        sessionStrategy: sessionStrategy as ScheduledJob["sessionStrategy"],
        reasoningEffort: reasoningEffort as ScheduledJob["reasoningEffort"],
        mcpServers: mcpServers as string[] | undefined,
        history: old?.history ?? [],
        lastSessionId: old?.lastSessionId,
        name,
        sessionId,
        prompt,
        ...(intervalSeconds !== undefined ? { intervalSeconds } : {}),
        ...(cron !== undefined ? { cron } : {}),
        ...(typeof input.backendId === "string" && input.backendId.trim()
          ? { backendId: input.backendId.trim() }
          : {}),
        ...(typeof input.model === "string" && input.model.trim()
          ? { model: input.model.trim() }
          : {}),
        ...(typeof input.presetId === "string" && input.presetId.trim()
          ? { presetId: input.presetId.trim() }
          : {}),
        enabled,
        createdAt: old?.createdAt ?? now,
        updatedAt: now,
        nextRunAt: null,
        lastRunAt: old?.lastRunAt ?? null,
        lastRunStatus: old?.lastRunStatus ?? null,
        lastError: old?.lastError ?? null,
        runCount: old?.runCount ?? 0,
      };
      if (enabled) job.nextRunAt = computeNextRunAt(job, now);
      return { ok: true, job };
    }

    function findJobByIdOrPrefix(rawId: string): { ok: true; job: ScheduledJob } | { ok: false; error: string } {
      const target = rawId.trim();
      if (!target) return { ok: false, error: "Job id is required" };
      const exact = jobs.get(target);
      if (exact) return { ok: true, job: exact };
      const matches = [...jobs.values()].filter((j) => j.id.startsWith(target));
      if (matches.length === 1) return { ok: true, job: matches[0]! };
      if (matches.length > 1) {
        return { ok: false, error: `Ambiguous job id prefix "${target}" (${matches.length} matches)` };
      }
      return { ok: false, error: `Scheduled job "${target}" not found` };
    }

    ctx.registerRoute({
      method: "PUT",
      path: "/jobs",
      async handler({ req }) {
        const body = await readObjectBody(req);
        if (!body || typeof body.id !== "string") return json({ error: "需要任务 ID" }, 400);
        const id = body.id;
        return change(async () => {
          const old = jobs.get(id);
          if (!old) return json({ error: "任务不存在" }, 404);
          const changed = body.scheduleMode !== undefined && body.scheduleMode !== old.scheduleMode;
          const result = createJob(
            { ...old, ...(changed && { intervalSeconds: undefined, cron: undefined, runAt: undefined }), ...body },
            old,
          );
          if (!result.ok) return json({ error: result.error }, result.status);
          await commitJob(result.job.id, result.job);
          return json({ job: result.job });
        });
      },
    });
    ctx.registerRoute({
      method: "GET",
      path: "/jobs",
      handler() {
        const list = [...jobs.values()].sort((a, b) => b.createdAt - a.createdAt);
        return json({ jobs: list, persistedPath });
      },
    });

    ctx.registerRoute({
      method: "POST",
      path: "/jobs",
      async handler(routeCtx) {
        const body = await readObjectBody(routeCtx.req);
        if (!body) return json({ error: "Invalid JSON body" }, 400);
        return change(async () => {
          const created = createJob(body);
          if (!created.ok) return json({ error: created.error }, created.status);
          await commitJob(created.job.id, created.job);
          return json({ job: created.job }, 201);
        });
      },
    });

    ctx.registerRoute({
      method: "POST",
      path: "/toggle",
      async handler(routeCtx) {
        const body = await readObjectBody<{ id?: unknown; enabled?: unknown }>(routeCtx.req);
        if (!body || typeof body.id !== "string" || typeof body.enabled !== "boolean") {
          return json({ error: "Expected string id and boolean enabled" }, 400);
        }
        const { id, enabled } = body;
        return change(async () => {
          const job = jobs.get(id.trim());
          if (!job) return json({ error: "Scheduled job not found" }, 404);
          return json({ job: await setEnabled(job, enabled) });
        });
      },
    });

    ctx.registerRoute({
      method: "POST",
      path: "/delete",
      async handler(routeCtx) {
        const body = await readObjectBody<{ id?: unknown }>(routeCtx.req);
        if (!body || typeof body.id !== "string" || !body.id.trim()) {
          return json({ error: "id is required" }, 400);
        }
        const id = body.id.trim();
        return change(async () => {
          if (!jobs.has(id)) return json({ error: "Scheduled job not found" }, 404);
          await commitJob(id);
          return json({ ok: true, id });
        });
      },
    });

    ctx.registerRoute({
      method: "POST",
      path: "/trigger",
      async handler(routeCtx) {
        const body = await readObjectBody<{ id?: unknown }>(routeCtx.req);
        if (!body || typeof body.id !== "string" || !body.id.trim()) {
          return json({ error: "id is required" }, 400);
        }
        const id = body.id;
        return change(async () => {
          const job = jobs.get(id.trim());
          if (!job) return json({ error: "Scheduled job not found" }, 404);
          const result = executeJob(job, true);
          await persistJobs();
          return json({ job, result });
        });
      },
    });

    ctx.registerCommand({
      name: "schedule",
      description:
        "Manage scheduled background tasks: /schedule [list | add <sec> <prompt> | add --cron \"<expr>\" <prompt> | pause|resume|run|remove <id>]",
      run: (rawArgs, cmdCtx) => change(async () => {
        const trimmed = rawArgs.trim();
        if (!trimmed || trimmed === "list") {
          if (jobs.size === 0) {
            return "暂无定时任务。示例：`/schedule add 60 总结当前进度` 或 `/schedule add --cron \"0 9 * * *\" 生成日报`";
          }
          const lines = [...jobs.values()]
            .sort((a, b) => b.createdAt - a.createdAt)
            .map(
              (j) =>
                `- \`${j.id.slice(0, 8)}\` [${j.enabled ? "ON" : "PAUSED"}] **${j.name}** (${formatScheduleSpec(j)}, runs: ${j.runCount}, next: ${formatTimestamp(j.nextRunAt)})`,
            );
          return `**定时任务（${jobs.size}）**\n${lines.join("\n")}`;
        }

        const spaceIdx = trimmed.search(/\s/);
        const sub = (spaceIdx < 0 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase();
        const rest = spaceIdx < 0 ? "" : trimmed.slice(spaceIdx).trim();

        if (sub === "add") {
          if (!rest) {
            return "用法：`/schedule add <intervalSeconds> <prompt>` 或 `/schedule add --cron \"<5-field>\" <prompt>`";
          }
          if (rest.startsWith("--cron")) {
            const afterFlag = rest.slice("--cron".length).trim();
            const match = afterFlag.match(/^(?:"([^"]+)"|'([^']+)')\s+([\s\S]+)$/);
            if (!match) {
              return "用法：`/schedule add --cron \"*/5 * * * *\" <prompt>`";
            }
            const cronExpr = (match[1] ?? match[2] ?? "").trim();
            const prompt = match[3]!.trim();
            const created = createJob({
              sessionId: cmdCtx.sessionId,
              cron: cronExpr,
              prompt,
            });
            if (!created.ok) return `创建定时任务失败：${created.error}`;
            await commitJob(created.job.id, created.job);
            return `已创建定时任务 \`${created.job.id.slice(0, 8)}\`（cron \`${cronExpr}\`，下次运行：${formatTimestamp(created.job.nextRunAt)}）`;
          }

          const match = rest.match(/^(\d+)\s+([\s\S]+)$/);
          if (!match) {
            return "用法：`/schedule add <intervalSeconds> <prompt>` 或 `/schedule add --cron \"<5-field>\" <prompt>`";
          }
          const intervalSeconds = Number.parseInt(match[1]!, 10);
          const prompt = match[2]!.trim();
          const created = createJob({
            sessionId: cmdCtx.sessionId,
            intervalSeconds,
            prompt,
          });
          if (!created.ok) return `创建定时任务失败：${created.error}`;
          await commitJob(created.job.id, created.job);
          return `已创建定时任务 \`${created.job.id.slice(0, 8)}\`（每 ${intervalSeconds}s，下次运行：${formatTimestamp(created.job.nextRunAt)}）`;
        }

        if (sub === "pause" || sub === "resume") {
          const found = findJobByIdOrPrefix(rest);
          if (!found.ok) return found.error;
          const enable = sub === "resume";
          await setEnabled(found.job, enable);
          return `${enable ? "已恢复" : "已暂停"}定时任务 \`${found.job.id.slice(0, 8)}\`（${found.job.name}）`;
        }

        if (sub === "run") {
          const found = findJobByIdOrPrefix(rest);
          if (!found.ok) return found.error;
          const result = executeJob(found.job, true);
          await persistJobs();
          if (result.kind === "error") {
            return `触发定时任务 \`${found.job.id.slice(0, 8)}\` 失败：${result.error}`;
          }
          return `已触发定时任务 \`${found.job.id.slice(0, 8)}\`（状态：${result.kind}）`;
        }

        if (sub === "remove" || sub === "delete") {
          const found = findJobByIdOrPrefix(rest);
          if (!found.ok) return found.error;
          await commitJob(found.job.id);
          return `已删除定时任务 \`${found.job.id.slice(0, 8)}\`（${found.job.name}）`;
        }

        return `未知子命令 "${sub}"。支持：list、add、pause、resume、run、remove。`;
      }),
    });

    ctx.registerWidget({
      id: "scheduler-status",
      title: "Scheduled Tasks",
      slot: "inspector",
      render() {
        const list = [...jobs.values()];
        const active = list.filter((j) => j.enabled);
        const totalRuns = list.reduce((acc, j) => acc + j.runCount, 0);
        const nextCandidates = active
          .map((j) => j.nextRunAt)
          .filter((t): t is number => typeof t === "number");
        const earliestNext = nextCandidates.length > 0 ? Math.min(...nextCandidates) : null;
        return {
          badge: `${active.length} active`,
          kv: [
            { label: "Active / Total", value: `${active.length} / ${list.length}` },
            { label: "Total Runs", value: String(totalRuns) },
            { label: "Next Run", value: formatTimestamp(earliestNext) },
          ],
          actions: [{ label: "查看定时任务", command: "schedule", args: "list" }],
        };
      },
    });
  },
};

export default schedulerPlugin;
