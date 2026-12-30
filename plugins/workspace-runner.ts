import { realpath, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { createStreamRedactor } from "../src/core/redaction";
import { resolveShellCommand, isPathInside, isWindows, terminateProcessTree } from "../src/core/process";
import type {
  PluginRouteContext,
  SecretsService,
  ToolExecutionResult,
  VidecyPlugin,
} from "../src/core/types";

export interface WorkspaceRunnerConfig {
  maxConcurrent?: number;
  defaultTimeoutMs?: number;
  maxTimeoutMs?: number;
  maxHistory?: number;
  maxOutputBytes?: number;
  enableTool?: boolean;
  toolAllowedPrefixes?: string[];
}

export type RunnerStatus = "running" | "exited" | "stopped" | "timed_out" | "error";

export type RunnerStreamEvent =
  | { type: "start"; runId: string; command: string; cwd: string; startedAt: number }
  | { type: "stdout"; text: string; ts: number }
  | { type: "stderr"; text: string; ts: number }
  | { type: "preview_url"; url: string; ts: number }
  | {
      type: "exit";
      runId: string;
      status: Exclude<RunnerStatus, "running">;
      exitCode: number | null;
      durationMs: number;
      previewUrls: string[];
    };

export interface RunnerRunSummary {
  runId: string;
  sessionId?: string;
  cwd: string;
  command: string;
  status: RunnerStatus;
  exitCode: number | null;
  startedAt: number;
  finishedAt?: number;
  durationMs?: number;
  timeoutMs: number;
  previewUrls: string[];
  truncated: boolean;
}

interface BufferedChunk {
  stream: "stdout" | "stderr";
  text: string;
  ts: number;
  bytes: number;
}

interface Subscriber {
  send: (event: RunnerStreamEvent) => void;
  close: () => void;
}

interface InternalRun {
  runId: string;
  sessionId?: string;
  cwd: string;
  command: string;
  status: RunnerStatus;
  pendingStatus?: Exclude<RunnerStatus, "running">;
  exitCode: number | null;
  startedAt: number;
  finishedAt?: number;
  durationMs?: number;
  timeoutMs: number;
  truncated: boolean;
  previewUrls: string[];
  previewUrlSet: Set<string>;
  chunks: BufferedChunk[];
  bufferedBytes: number;
  subscribers: Set<Subscriber>;
  proc?: ReturnType<typeof Bun.spawn>;
  timeoutTimer?: ReturnType<typeof setTimeout>;
  forceKillTimer?: ReturnType<typeof setTimeout>;
  done: Promise<void>;
}

const PRIVATE_ENV_KEYS = new Set([
  "DEEPSEEK_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY",
  "GOOGLE_API_KEY", "OPENROUTER_API_KEY", "VIDECY_INSTANCE_TOKEN",
]);

const DEFAULT_TOOL_PREFIXES = [
  "bun test",
  "bun run typecheck",
  "bun run build",
  "git status",
  "git diff",
];

const PREVIEW_URL_RE =
  /\bhttp:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):(\d{1,5})(?:\/[^\s"'<>)\]]*)?/gi;

const TOOL_FORBIDDEN_CHAR_RE = /[;&|`$<>()\n\r"'*?~%\\^]/;
const SAFE_TOOL_FLAGS = new Set([
  "--stat",
  "--name-only",
  "--name-status",
  "--short",
  "-s",
  "--porcelain",
  "--cached",
  "--staged",
  "--bail",
  "--noEmit",
]);
const MAX_COMMAND_LEN = 4096;
const MAX_PENDING_LINE_LEN = 2048;
const MAX_PREVIEW_URLS = 20;

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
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

export function extractPreviewUrls(text: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  PREVIEW_URL_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PREVIEW_URL_RE.exec(text)) !== null) {
    const raw = match[0];
    const portNum = Number.parseInt(match[1] ?? "", 10);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) continue;
    const normalized = raw
      .replace(/^http:\/\/(?:0\.0\.0\.0|\[::1\]):/i, "http://127.0.0.1:")
      .replace(/[.,;:!?]+$/, "");
    try {
      const parsed = new URL(normalized);
      if (
        parsed.protocol !== "http:" ||
        (parsed.hostname !== "localhost" && parsed.hostname !== "127.0.0.1")
      ) {
        continue;
      }
      const clean = parsed.toString().replace(/\/$/, "") === normalized ? normalized : parsed.href;
      if (!seen.has(clean)) {
        seen.add(clean);
        found.push(clean);
      }
    } catch {
      // Ignore malformed candidate
    }
  }
  return found;
}

async function resolveWorkspaceRoot(
  ctx: PluginRouteContext,
  input?: { sessionId?: string; cwd?: string },
): Promise<{ ok: true; realRoot: string; sessionId?: string } | { ok: false; response: Response }> {
  const sessionId = (input?.sessionId ?? ctx.url.searchParams.get("sessionId"))?.trim() || undefined;
  const requestedCwd = (input?.cwd ?? ctx.url.searchParams.get("cwd"))?.trim() || undefined;

  let candidate: string;
  if (sessionId) {
    const sessionCwd = ctx.resolveSessionCwd(sessionId);
    if (!sessionCwd) {
      return { ok: false, response: json({ error: "Session not found" }, 404) };
    }
    if (requestedCwd && resolve(requestedCwd) !== resolve(sessionCwd)) {
      return {
        ok: false,
        response: json({ error: "Requested cwd does not match session workspace" }, 403),
      };
    }
    candidate = sessionCwd;
  } else {
    candidate = requestedCwd || ctx.cwd;
  }

  try {
    const abs = resolve(candidate);
    const st = await stat(abs);
    if (!st.isDirectory()) {
      return { ok: false, response: json({ error: "Invalid workspace directory" }, 400) };
    }
    const realRoot = await realpath(abs);
    if (!sessionId && requestedCwd) {
      const baseReal = await resolveDirRealpath(ctx.cwd);
      if (!isPathInside(baseReal, realRoot)) {
        return {
          ok: false,
          response: json({ error: "Requested cwd escapes workspace root" }, 403),
        };
      }
    }
    return { ok: true, realRoot, sessionId };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "EACCES" || code === "EPERM") {
      return { ok: false, response: json({ error: "Invalid workspace directory" }, 400) };
    }
    throw err;
  }
}

async function resolveDirRealpath(dir: string): Promise<string> {
  try {
    return await realpath(resolve(dir));
  } catch {
    return resolve(dir);
  }
}

function toSummary(run: InternalRun): RunnerRunSummary {
  return {
    runId: run.runId,
    sessionId: run.sessionId,
    cwd: run.cwd,
    command: run.command,
    status: run.status,
    exitCode: run.exitCode,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    durationMs: run.durationMs,
    timeoutMs: run.timeoutMs,
    previewUrls: [...run.previewUrls],
    truncated: run.truncated,
  };
}

function sseEncode(event: RunnerStreamEvent): Uint8Array {
  return new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`);
}

export function parseToolCommandArgv(
  command: string,
  prefixes: string[],
): { ok: true; argv: string[] } | { ok: false; error: string } {
  const trimmed = command.trim();
  if (!trimmed || trimmed.includes("\0") || TOOL_FORBIDDEN_CHAR_RE.test(trimmed)) {
    return {
      ok: false,
      error: "Command contains forbidden shell/metacharacter syntax.",
    };
  }
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) {
    return { ok: false, error: "Empty command" };
  }
  let matchedPrefixLen = -1;
  for (const rawPrefix of prefixes) {
    const pTokens = rawPrefix.trim().split(/\s+/).filter(Boolean);
    if (pTokens.length === 0 || tokens.length < pTokens.length) continue;
    let matches = true;
    for (let i = 0; i < pTokens.length; i++) {
      if (tokens[i] !== pTokens[i]) {
        matches = false;
        break;
      }
    }
    if (matches) {
      matchedPrefixLen = Math.max(matchedPrefixLen, pTokens.length);
    }
  }
  if (matchedPrefixLen < 0) {
    return {
      ok: false,
      error: `Command rejected by whitelist. Allowed prefixes: ${prefixes.join(", ")}.`,
    };
  }
  for (let i = matchedPrefixLen; i < tokens.length; i++) {
    const arg = tokens[i]!;
    if (arg.startsWith("-") && !SAFE_TOOL_FLAGS.has(arg)) {
      return {
        ok: false,
        error: `Flag "${arg}" is not allowed in workspace_run_command tool mode.`,
      };
    }
  }
  return { ok: true, argv: tokens };
}

const workspaceRunnerPlugin: VidecyPlugin = {
  name: "workspace-runner",
  description: "Controlled workspace command runner with live SSE terminal streaming and process-tree cleanup.",
  setup(ctx) {
    const cfg = ctx.getConfig<WorkspaceRunnerConfig>() ?? {};
    const maxConcurrent = clampInt(cfg.maxConcurrent, 3, 1, 10);
    const maxTimeoutMs = clampInt(cfg.maxTimeoutMs, 300_000, 1_000, 600_000);
    const defaultTimeoutMs = Math.min(
      clampInt(cfg.defaultTimeoutMs, 60_000, 1_000, 600_000),
      maxTimeoutMs,
    );
    const maxHistory = clampInt(cfg.maxHistory, 30, 5, 100);
    const maxOutputBytes = clampInt(cfg.maxOutputBytes, 262_144, 4096, 4_194_304);
    const enableTool = cfg.enableTool === true;
    const toolAllowedPrefixes =
      Array.isArray(cfg.toolAllowedPrefixes) && cfg.toolAllowedPrefixes.length > 0
        ? cfg.toolAllowedPrefixes.filter((p): p is string => typeof p === "string" && p.trim().length > 0)
        : DEFAULT_TOOL_PREFIXES;

    const runs = new Map<string, InternalRun>();
    let disposed = false;

    function activeCount(): number {
      let count = 0;
      for (const run of runs.values()) {
        if (run.status === "running") count++;
      }
      return count;
    }

    function pruneHistory(): void {
      if (runs.size <= maxHistory) return;
      for (const [id, run] of runs) {
        if (runs.size <= maxHistory) break;
        if (run.status === "running") continue;
        runs.delete(id);
      }
    }

    function broadcast(run: InternalRun, event: RunnerStreamEvent): void {
      for (const sub of [...run.subscribers]) {
        try {
          sub.send(event);
        } catch {
          run.subscribers.delete(sub);
        }
      }
    }

    function closeSubscribers(run: InternalRun): void {
      for (const sub of [...run.subscribers]) {
        try {
          sub.close();
        } catch {
          // Ignore already closed stream
        }
      }
      run.subscribers.clear();
    }

    function appendChunk(run: InternalRun, stream: "stdout" | "stderr", text: string): void {
      if (!text) return;
      const ts = Date.now();
      const encoder = new TextEncoder();
      let storedText = text;
      let bytes = encoder.encode(storedText).byteLength;
      if (bytes > maxOutputBytes) {
        // Keep only the tail within maxOutputBytes
        const encoded = encoder.encode(storedText);
        const sliced = encoded.subarray(encoded.byteLength - maxOutputBytes);
        storedText = new TextDecoder().decode(sliced);
        bytes = sliced.byteLength;
        run.chunks.length = 0;
        run.bufferedBytes = 0;
        run.truncated = true;
      }
      run.chunks.push({ stream, text: storedText, ts, bytes });
      run.bufferedBytes += bytes;
      while (run.bufferedBytes > maxOutputBytes && run.chunks.length > 1) {
        const dropped = run.chunks.shift()!;
        run.bufferedBytes -= dropped.bytes;
        run.truncated = true;
      }
      broadcast(run, { type: stream, text, ts });
    }

    function recordPreviewUrls(run: InternalRun, candidateText: string, secrets: readonly string[]): void {
      if (run.previewUrls.length >= MAX_PREVIEW_URLS) return;
      const urls = extractPreviewUrls(candidateText);
      const ts = Date.now();
      for (const url of urls) {
        if (run.previewUrls.length >= MAX_PREVIEW_URLS) break;
        // Normalization can itself introduce a secret (e.g. 0.0.0.0 -> 127.0.0.1).
        if (run.previewUrlSet.has(url) || secrets.some(value => url.includes(value))) continue;
        run.previewUrlSet.add(url);
        run.previewUrls.push(url);
        broadcast(run, { type: "preview_url", url, ts });
      }
    }

    function killTree(proc: ReturnType<typeof Bun.spawn>, force: boolean): boolean {
      let signalled = false;
      try {
        signalled = terminateProcessTree(proc.pid, force);
      } catch {
        signalled = false;
      }
      if (!signalled) {
        try {
          proc.kill(force ? "SIGKILL" : "SIGTERM");
          signalled = true;
        } catch {
          // Process may have already exited
        }
      }
      return signalled;
    }

    function killRun(
      run: InternalRun,
      force: boolean,
      targetStatus: Exclude<RunnerStatus, "running"> = "stopped",
    ): boolean {
      if (run.status !== "running" || !run.proc) return false;
      if (!run.pendingStatus) run.pendingStatus = targetStatus;
      const signalled = killTree(run.proc, force);
      if (!force && !run.forceKillTimer) {
        const proc = run.proc;
        run.forceKillTimer = setTimeout(() => {
          run.forceKillTimer = undefined;
          if (run.status === "running") {
            killTree(proc, true);
          }
        }, 300);
      }
      return signalled;
    }

    function startCommand(opts: {
      command: string;
      argv?: string[];
      injectedEnv?: Record<string, string>;
      cwd: string;
      sessionId?: string;
      timeoutMs: number;
    }): InternalRun {
      const runId = crypto.randomUUID();
      const startedAt = Date.now();
      const doneDeferred = Promise.withResolvers<void>();

      const privateNames = new Set(PRIVATE_ENV_KEYS);
      const secrets = ctx.kernel.getService<SecretsService>("secrets");
      if (secrets) {
        for (const { key } of secrets.listKeys()) privateNames.add(key);
      }
      const env = { ...process.env };
      for (const name of Object.keys(env)) {
        if (privateNames.has(name.toUpperCase())) delete env[name];
      }
      // Filter all stored values, even when the process receives no secrets.
      const values = [...new Set(secrets?.getRedactionValues() ?? [])].sort((a, b) => b.length - a.length);
      const redact = (text: string) => {
        for (const value of values) text = text.replaceAll(value, "•");
        return text;
      };
      const run: InternalRun = {
        runId,
        sessionId: opts.sessionId,
        cwd: opts.cwd,
        command: redact(opts.command),
        status: "running",
        exitCode: null,
        startedAt,
        timeoutMs: opts.timeoutMs,
        truncated: false,
        previewUrls: [],
        previewUrlSet: new Set(),
        chunks: [],
        bufferedBytes: 0,
        subscribers: new Set(),
        done: doneDeferred.promise,
      };
      runs.set(runId, run);
      pruneHistory();

      let proc: ReturnType<typeof Bun.spawn>;
      try {
        const cmd = opts.argv ?? resolveShellCommand(opts.command,ctx.getService<import("../src/core/types").RuntimeService>("runtime")?.settings?.getSystem());
        proc = Bun.spawn(cmd, {
          cwd: opts.cwd,
          env: { ...env, ...opts.injectedEnv },
          stdout: "pipe",
          stderr: "pipe",
          stdin: "ignore",
          detached: !isWindows,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        appendChunk(run, "stderr", redact(msg) + "\n");
        run.status = "error";
        run.finishedAt = Date.now();
        run.durationMs = run.finishedAt - run.startedAt;
        broadcast(run, {
          type: "exit",
          runId: run.runId,
          status: "error",
          exitCode: null,
          durationMs: run.durationMs,
          previewUrls: [...run.previewUrls],
        });
        closeSubscribers(run);
        doneDeferred.resolve();
        pruneHistory();
        return run;
      }

      run.proc = proc;
      run.timeoutTimer = setTimeout(() => {
        run.timeoutTimer = undefined;
        killRun(run, false, "timed_out");
      }, opts.timeoutMs);

      const lines = { stdout: "", stderr: "" };
      // Final check in the merged order seen by subscribers and replay.
      const output = createStreamRedactor(values, (kind: keyof typeof lines, text) => {
        appendChunk(run, kind, text);
        let pendingLine = lines[kind] + text;
        const lastNl = pendingLine.lastIndexOf("\n");
        if (lastNl >= 0) {
          recordPreviewUrls(run, pendingLine.slice(0, lastNl + 1), values);
          pendingLine = pendingLine.slice(lastNl + 1);
        }
        if (pendingLine.length > MAX_PENDING_LINE_LEN) {
          const lastWs = pendingLine.lastIndexOf(" ");
          const cut = lastWs > 0 ? lastWs : pendingLine.length - 256;
          recordPreviewUrls(run, pendingLine.slice(0, cut), values);
          pendingLine = pendingLine.slice(cut);
        }
        lines[kind] = pendingLine;
      });

      const channels = {
        stdout: createStreamRedactor(values, output.write),
        stderr: createStreamRedactor(values, output.write),
      };
      // Protect the original read order too: a channel may hold a partial
      // match while the other channel receives the rest of that secret.
      const incoming = createStreamRedactor(values, (kind: keyof typeof lines, text) => {
        channels[kind].write(kind, text);
      });

      const pumpStream = async (
        stream: ReadableStream<Uint8Array> | number | undefined,
        kind: "stdout" | "stderr",
      ) => {
        if (!stream || typeof stream === "number") return;
        const reader = stream.getReader();
        const decoder = new TextDecoder();
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            incoming.write(kind, decoder.decode(value, { stream: true }));
          }
          incoming.write(kind, decoder.decode());
        } finally {
          reader.releaseLock();
        }
      };

      void (async () => {
        let exitCode: number | null = null;
        try {
          const results = await Promise.allSettled([
            pumpStream(proc.stdout, "stdout"),
            pumpStream(proc.stderr, "stderr"),
            proc.exited,
          ]);
          incoming.flush();
          channels.stdout.flush();
          channels.stderr.flush();
          output.flush();
          for (const line of Object.values(lines)) if (line) recordPreviewUrls(run, line, values);
          if (results[2].status === "fulfilled") exitCode = results[2].value;
          if (results.some(r => r.status === "rejected") && !run.pendingStatus) run.pendingStatus = "error";
        } catch {
          if (!run.pendingStatus) run.pendingStatus = "error";
        } finally {
          if (run.timeoutTimer) {
            clearTimeout(run.timeoutTimer);
            run.timeoutTimer = undefined;
          }
          if (run.forceKillTimer) {
            clearTimeout(run.forceKillTimer);
            run.forceKillTimer = undefined;
          }
          run.exitCode = exitCode;
          run.finishedAt = Date.now();
          run.durationMs = run.finishedAt - run.startedAt;
          const finalStatus: Exclude<RunnerStatus, "running"> = run.pendingStatus ?? "exited";
          run.status = finalStatus;
          broadcast(run, {
            type: "exit",
            runId: run.runId,
            status: finalStatus,
            exitCode: run.exitCode,
            durationMs: run.durationMs,
            previewUrls: [...run.previewUrls],
          });
          closeSubscribers(run);
          pruneHistory();
          doneDeferred.resolve();
        }
      })();

      return run;
    }

    ctx.effect(() => {
      return async () => {
        disposed = true;
        const waiting: Promise<void>[] = [];
        for (const run of runs.values()) {
          if (run.timeoutTimer) {
            clearTimeout(run.timeoutTimer);
            run.timeoutTimer = undefined;
          }
          closeSubscribers(run);
          if (run.status === "running") {
            killRun(run, false, "stopped");
            waiting.push(run.done);
          }
        }
        if (waiting.length > 0) {
          await Promise.race([
            Promise.allSettled(waiting),
            Bun.sleep(2000),
          ]);
        }
        for (const run of runs.values()) {
          if (run.forceKillTimer) {
            clearTimeout(run.forceKillTimer);
            run.forceKillTimer = undefined;
          }
          if (run.status === "running" && run.proc) {
            killTree(run.proc, true);
          }
        }
      };
    });

    ctx.registerRoute({
      method: "POST",
      path: "/run",
      async handler(routeCtx) {
        if (disposed) return json({ error: "workspace-runner is shutting down" }, 503);
        const body = await readObjectBody<{
          command?: unknown;
          sessionId?: unknown;
          cwd?: unknown;
          timeoutMs?: unknown;
          secretKeys?: unknown;
        }>(routeCtx.req);
        if (!body) return json({ error: "Invalid JSON body" }, 400);

        const command = typeof body.command === "string" ? body.command.trim() : "";
        if (!command || command.includes("\0") || command.length > MAX_COMMAND_LEN) {
          return json({ error: `command must be a non-empty string (<= ${MAX_COMMAND_LEN} chars)` }, 400);
        }
        if (body.sessionId !== undefined && typeof body.sessionId !== "string") {
          return json({ error: "Invalid sessionId" }, 400);
        }
        if (body.cwd !== undefined && typeof body.cwd !== "string") {
          return json({ error: "Invalid cwd" }, 400);
        }

        const ws = await resolveWorkspaceRoot(routeCtx, {
          sessionId: typeof body.sessionId === "string" ? body.sessionId : undefined,
          cwd: typeof body.cwd === "string" ? body.cwd : undefined,
        });
        if (!ws.ok) return ws.response;
        if (disposed) return json({ error: "workspace-runner is shutting down" }, 503);

        if (activeCount() >= maxConcurrent) {
          return json(
            { error: `Maximum concurrent commands (${maxConcurrent}) reached` },
            429,
          );
        }

        const timeoutMs =
          body.timeoutMs !== undefined
            ? clampInt(body.timeoutMs, defaultTimeoutMs, 1_000, maxTimeoutMs)
            : defaultTimeoutMs;

        let injectedEnv: Record<string, string> | undefined;
        if (body.secretKeys !== undefined) {
          if (!Array.isArray(body.secretKeys) || !body.secretKeys.every(k => typeof k === "string")) {
            return json({ error: "secretKeys must be a string array" }, 400);
          }
          const keys = [...new Set(body.secretKeys)];
          if (keys.length > 32) return json({ error: "At most 32 distinct secrets allowed" }, 400);
          if (keys.length) {
            const secrets = routeCtx.kernel.getService<SecretsService>("secrets");
            if (!secrets) return json({ error: "Secrets service unavailable" }, 503);
            const known = new Set(secrets.listKeys().map(item => item.key));
            if (!keys.every(key => known.has(key))) return json({ error: "Invalid or missing secret" }, 400);
            injectedEnv = secrets.resolveEnv(keys);
          }
        }
        const run = startCommand({
          command,
          injectedEnv,
          cwd: ws.realRoot,
          sessionId: ws.sessionId,
          timeoutMs,
        });

        return json(
          {
            runId: run.runId,
            sessionId: run.sessionId,
            cwd: run.cwd,
            command: run.command,
            status: run.status,
            startedAt: run.startedAt,
            timeoutMs: run.timeoutMs,
          },
          201,
        );
      },
    });

    ctx.registerRoute({
      method: "GET",
      path: "/stream",
      async handler(routeCtx) {
        const runId = routeCtx.url.searchParams.get("runId")?.trim();
        if (!runId) return json({ error: "runId is required" }, 400);
        const run = runs.get(runId);
        if (!run) return json({ error: "Run not found" }, 404);

        const sessionId = routeCtx.url.searchParams.get("sessionId")?.trim() || undefined;
        const requestedCwd = routeCtx.url.searchParams.get("cwd")?.trim() || undefined;
        if (run.sessionId && run.sessionId !== sessionId) {
          return json({ error: "Run does not belong to session" }, 403);
        }
        if (requestedCwd) {
          const reqReal = await resolveDirRealpath(requestedCwd);
          if (reqReal !== run.cwd) {
            return json({ error: "Run does not belong to requested cwd" }, 403);
          }
        }

        let subscriber: Subscriber | undefined;
        let onAbort: (() => void) | undefined;

        const cleanup = () => {
          if (subscriber) {
            run.subscribers.delete(subscriber);
            subscriber = undefined;
          }
          if (onAbort) {
            routeCtx.req.signal.removeEventListener("abort", onAbort);
            onAbort = undefined;
          }
        };

        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            let closed = false;
            const push = (event: RunnerStreamEvent) => {
              if (closed) return;
              try {
                controller.enqueue(sseEncode(event));
              } catch {
                closed = true;
                cleanup();
              }
            };
            const close = () => {
              if (closed) return;
              closed = true;
              cleanup();
              try {
                controller.close();
              } catch {
                // Already closed
              }
            };

            push({
              type: "start",
              runId: run.runId,
              command: run.command,
              cwd: run.cwd,
              startedAt: run.startedAt,
            });
            for (const chunk of run.chunks) {
              push({ type: chunk.stream, text: chunk.text, ts: chunk.ts });
            }
            for (const url of run.previewUrls) {
              push({ type: "preview_url", url, ts: run.startedAt });
            }

            if (run.status !== "running") {
              push({
                type: "exit",
                runId: run.runId,
                status: run.status,
                exitCode: run.exitCode,
                durationMs: run.durationMs ?? 0,
                previewUrls: [...run.previewUrls],
              });
              close();
              return;
            }

            subscriber = { send: push, close };
            run.subscribers.add(subscriber);
            onAbort = () => close();
            if (routeCtx.req.signal.aborted) {
              close();
            } else {
              routeCtx.req.signal.addEventListener("abort", onAbort, { once: true });
            }
          },
          cancel() {
            cleanup();
          },
        });

        return new Response(stream, {
          headers: {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
          },
        });
      },
    });

    ctx.registerRoute({
      method: "POST",
      path: "/stop",
      async handler(routeCtx) {
        const body = await readObjectBody<{
          runId?: unknown;
          force?: unknown;
          sessionId?: unknown;
        }>(routeCtx.req);
        if (!body || typeof body.runId !== "string" || !body.runId.trim()) {
          return json({ error: "runId is required" }, 400);
        }
        const run = runs.get(body.runId.trim());
        if (!run) return json({ error: "Run not found" }, 404);

        const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : undefined;
        if (run.sessionId && run.sessionId !== sessionId) {
          return json({ error: "Run does not belong to session" }, 403);
        }

        const force = body.force === true;
        const stopped = killRun(run, force, "stopped");
        return json({
          ok: true,
          runId: run.runId,
          stopped,
          status: run.status,
        });
      },
    });

    ctx.registerRoute({
      method: "GET",
      path: "/list",
      async handler(routeCtx) {
        const ws = await resolveWorkspaceRoot(routeCtx);
        if (!ws.ok) return ws.response;
        const matched = [...runs.values()]
          .filter((r) => {
            if (r.cwd !== ws.realRoot) return false;
            if (ws.sessionId) return r.sessionId === ws.sessionId;
            return !r.sessionId;
          })
          .sort((a, b) => b.startedAt - a.startedAt)
          .map(toSummary);

        return json({
          cwd: ws.realRoot,
          runs: matched,
        });
      },
    });

    if (enableTool) {
      ctx.registerTool({
        name: "workspace_run_command",
        description:
          "Run a whitelisted non-interactive command inside the current session workspace and return its output.",
        parameters: {
          type: "object",
          properties: {
            command: {
              type: "string",
              description: `Command to run (must start with an allowed prefix: ${toolAllowedPrefixes.join(", ")})`,
            },
            timeoutMs: {
              type: "number",
              description: "Optional timeout in milliseconds",
            },
          },
          required: ["command"],
        },
        async execute(args, execCtx): Promise<ToolExecutionResult> {
          if (disposed) {
            return { output: "workspace-runner is shutting down", isError: true };
          }
          if ("secretKeys" in args) return { output: "secretKeys is not allowed in tool mode", isError: true };
          const command = typeof args.command === "string" ? args.command.trim() : "";
          if (!command || command.includes("\0") || command.length > MAX_COMMAND_LEN) {
            return { output: "Invalid command", isError: true };
          }
          const parsedCmd = parseToolCommandArgv(command, toolAllowedPrefixes);
          if (!parsedCmd.ok) {
            return { output: parsedCmd.error, isError: true };
          }
          if (activeCount() >= maxConcurrent) {
            return {
              output: `Maximum concurrent commands (${maxConcurrent}) reached`,
              isError: true,
            };
          }
          const realRoot = await resolveDirRealpath(execCtx.cwd);
          if (disposed) {
            return { output: "workspace-runner is shutting down", isError: true };
          }
          const timeoutMs = clampInt(
            args.timeoutMs ?? execCtx.timeoutMs,
            defaultTimeoutMs,
            1_000,
            maxTimeoutMs,
          );
          const run = startCommand({
            command,
            argv: parsedCmd.argv,
            cwd: realRoot,
            sessionId: execCtx.sessionId,
            timeoutMs,
          });
          const onAbort = () => {
            killRun(run, false, "stopped");
          };
          if (execCtx.signal.aborted) {
            onAbort();
          } else {
            execCtx.signal.addEventListener("abort", onAbort, { once: true });
          }
          try {
            await run.done;
          } finally {
            execCtx.signal.removeEventListener("abort", onAbort);
          }
          const combinedOutput = run.chunks.map((c) => c.text).join("");
          return {
            output: JSON.stringify(
              {
                runId: run.runId,
                status: run.status,
                exitCode: run.exitCode,
                durationMs: run.durationMs,
                previewUrls: run.previewUrls,
                truncated: run.truncated,
                output: ctx.getService<import("../src/core/types").CommandCompactorService>("command-compactor")?.compact(command,combinedOutput).output ?? combinedOutput,
              },
              null,
              2,
            ),
            isError: run.status !== "exited" || run.exitCode !== 0,
          };
        },
      });
    }
  },
};

export default workspaceRunnerPlugin;
