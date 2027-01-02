import { LanAuthManager, isLoopbackIp, isSameOriginMutation, isSecureContextRequest, resolveBindHost, type LanAuthOptions } from "../core/lan-auth";
import type { AuthStatusSnapshot } from "../core/types";
import {createGuardedFetch,testProxyConnectivity} from "../core/network";
import {parseMcpServersImportJson} from "../../plugins/mcp-client";
import {backupLimit,exportBackup,importBackup,syncBackup,diagnostics,checkUpdate} from "../core/data-transfer";
import {proxyVoiceTts,proxyVoiceTranscribe} from "../core/voice-proxy";
import {isValidGitRef} from "../core/settings-schema";
import type {ProjectRecord,ManagedWorktreeRecord,AgentPreset,AgentPresetService} from "../core/types";
import {SETTINGS_DEFAULTS,parseNewChatModelSpec,validateChatPatch,validateModelsPatch} from "../core/settings-schema";
import {publicModelSpec} from "../core/settings";
import {parseSshBackendId,validateRemoteCwd,estimateTokens,planSessionCompaction,initialSessionTitle} from "../core/context";
import type {ImageAttachment} from "../core/types";
import {fetchProviderModels} from "../backends/api-openai";
import {
  createAcpBackend,
  type AcpMcpServerInput,
  type AcpPermissionDecision,
  type AcpPermissionRequest,
  type AcpProbeResult,
} from "../backends/acp-backend";
import { clearAcpCache, resolveAcpLaunch } from "../backends/acp-launcher";
import { getAcpBinaryPlatform, getAcpBinBaseDir, getManagedBinaryStatus, installManagedBinary } from "../backends/acp-binary-manager";
import { loadAcpRegistry, toAcpProviderPatchFromRegistry } from "../backends/acp-registry";
import pkg from "../../package.json";
import type { SystemAboutInfo } from "../core/types";
import { hostname } from "node:os";
import {
  MAX_MEMORIES, MemoryValidationError, deriveMemoryTitle, normalizeMemoryInput, normalizeMemoryPatch, filterAndRankMemories,
  redactMemory, resolveSessionSystemPrompt,
  extractMergeSource, formatBranchMergeContent, MAX_MERGE_SUMMARY_CHARS, redactHistoryText,
  buildExportDisposition,
  buildSessionContext, buildSideChatSystemPrompt, redactSessionTitle, redactSession, redactMessage, contextHistory, parseCompactArgs, validateCompactOptions,
  formatSessionExportJson,
  formatSessionMarkdown,
  validateSessionImportPayload,
} from "../core/context";
import { HookRunner, HookError, hookEvent } from "../core/hooks";
import type { MemoryInput, MemoryService, MemoryListFilter, LifecycleHookRecord } from "../core/types";
import type { CompactSessionServiceResult,CompactSessionOptions, MessageRecord, UnifiedEvent, PluginHostService, RuntimeService, SecretsService, SessionUpdatePatch } from "../core/types";
import { createHmac, randomBytes } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import {realpathSync,lstatSync,mkdirSync, existsSync, statSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { publicBackendId, SettingsError, SettingsManager } from "../core/settings";
import { BUILTIN_API_PROVIDERS, createBuiltinBackendsPlugin } from "../backends/builtin-plugin";
import { toSafeError, VidecyKernel } from "../core/kernel";
import { BUILTIN_PLUGIN_FILES, isBuiltinPluginFile, PluginHost, PluginHostError } from "../core/plugin-host";
import { isPathInside } from "../core/process";
import { SessionStore, usageCost } from "../core/store";
import { validateOutboundEndpointUrl } from "../core/web-guard";
import { createDeltaRedactor, omitImageData, redactText } from "../core/redaction";
import { createOrchestrationServices, OrchestrationError } from "../core/orchestration";
import type { BoardCardInput, BoardCardListFilter, LeadService, SpawnWorkerInput, SessionRecord } from "../core/types";
import { RunManager, redactQueue } from "../core/run-manager";

export interface VidecyAppOptions {
  ownPort?: number;
  bindHost?: string;
  lanAuth?: LanAuthOptions;
  cwd: string;
  pluginsDir: string;
  userPluginsDir?: string;
  dbPath: string;
  staticDir?: string;
  watchPlugins?: boolean;
  secretKeyMaterial?:Uint8Array;
  updateCheckUrl?:string;
  acpRegistryUrl?: string;
}

export interface VidecyApp {
  kernel: VidecyKernel;
  runManager: RunManager;
  pluginHost: PluginHost;
  store: SessionStore;
  bindHost: string;
  remoteAccessActive: boolean;
  fetch: (req: Request, client?: string | { requestIP?: (req: Request) => { address?: string } | null }) => Promise<Response>;
  close: () => Promise<void>;
}

const MAX_RUN_BODY_BYTES = 12 * 1024 * 1024;

const MIME_TYPES: Record<string, string> = {
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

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
    const body = text ? JSON.parse(text) : {};
    return body && typeof body === "object" && !Array.isArray(body) ? body : null;
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

function validateCwdDirectory(raw: unknown): { ok: true; cwd: string } | { ok: false; error: string } {
  if (typeof raw !== "string" || !raw.trim()) return { ok: false, error: "工作目录不能为空" };
  const cwd = resolve(raw.trim());
  try {
    if (statSync(cwd).isDirectory()) return { ok: true, cwd };
    return { ok: false, error: "工作路径必须是目录" };
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return { ok: false, error: "无法访问工作目录 " + error.message };
  }
}

function decodeSessionId(encoded: string): string | null {
  try { return decodeURIComponent(encoded); }
  catch (error) {
    if (!(error instanceof URIError)) throw error;
    return null;
  }
}

function sseLine(data: unknown): string {
  return `data: ${JSON.stringify(data, (_, value) => typeof value === "string" ? omitImageData(value) : value)}\n\n`;
}

async function readTextWithByteLimit(
  req: Request,
  maxBytes: number,
): Promise<{ ok: true; text: string } | { ok: false; tooLarge: true }> {
  const rawLength = req.headers.get("content-length");
  if (rawLength !== null) {
    const contentLength = Number(rawLength);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      return { ok: false, tooLarge: true };
    }
  }
  if (!req.body) return { ok: true, text: "" };
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, tooLarge: true };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: new TextDecoder().decode(merged) };
}

async function waitForSideChat(task: Promise<void>, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([task, new Promise<void>(resolve => { timer = setTimeout(resolve, ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

export async function createVidecyApp(options: VidecyAppOptions): Promise<VidecyApp> {
  const conflict = () => json({ error: "会话正在运行" }, 409);
  const store = new SessionStore(options.dbPath);
  const sideChatTasks = new Map<Promise<void>, { sessionId:string; abort: AbortController; shutdownMs: number }>();
  let closing = false;
  const shutdown = new AbortController();
  const bgTasks = new Set<Promise<unknown>>();
  async function trackTask<T>(task: Promise<T>): Promise<T> {
    bgTasks.add(task);
    try {
      return await task;
    } finally {
      bgTasks.delete(task);
    }
  }
  const unavailable = () => json({ error: "Server closing" }, 503);
  const desktopStreams=new Set<()=>void>();
  const eventStreams = new Set<() => void>();

  const settings = new SettingsManager(store, BUILTIN_API_PROVIDERS,options.secretKeyMaterial);
  let bindState;
  try {
    bindState = resolveBindHost(options.bindHost, settings.getNetwork());
  } catch (error) {
    store.close();
    throw error;
  }
  const { activeBindHost: bindHost, remoteAccessActive, source } = bindState;
  const lanAuth = new LanAuthManager(store, options.lanAuth);
  const remoteEventStreams = new Map<() => void, string>();
  const dataDir=options.dbPath===":memory:" ? resolve(options.cwd,".videcy") : dirname(resolve(options.dbPath));
  const getRedactionValues = () => settings.collectRedactionValues();
  // Scope preview versions to this server without exposing a reusable digest of configured values.
  const redactionVersionKey = randomBytes(32);
  const redactionVersion = (values: readonly string[]) =>
    createHmac("sha256", redactionVersionKey).update(JSON.stringify(values)).digest("hex");
  // Concurrent side chats share a session ID but may have different context permissions.
  const isolatedSideChat = new AsyncLocalStorage<boolean>();
  type ApprovalSettlement = { approved: boolean; optionId?: string; decision?: string; cancelled?: boolean };
  const pendingApprovals = new Map<string, (result: ApprovalSettlement) => void>();
  settings.setAcpLaunchResolver((spec) => resolveAcpLaunch(spec, { dataDir }));

  async function requestAcpPermission({
    sessionId,
    title,
    summary,
    options,
    signal,
  }: AcpPermissionRequest): Promise<AcpPermissionDecision> {
    if (closing || !eventStreams.size || signal.aborted) return { outcome: "cancelled" };
    const id = crypto.randomUUID();
    const safeTitle = redactText(title, getRedactionValues());
    const safeSummary = redactText(summary, getRedactionValues());
    return new Promise<AcpPermissionDecision>((resolveDecision) => {
      const cancel = () => finish({ approved: false, cancelled: true });
      const timer = setTimeout(cancel, 120_000);
      function finish(settlement: ApprovalSettlement) {
        if (!pendingApprovals.delete(id)) return;
        clearTimeout(timer);
        signal.removeEventListener("abort", cancel);
        kernel.emitEvent("tool:approval_resolved", {
          id,
          sessionId,
          approved: settlement.approved,
          decision: settlement.decision,
        });
        if (settlement.cancelled) {
          resolveDecision({ outcome: "cancelled" });
          return;
        }
        if (settlement.optionId) {
          const matched = options.find((o) => o.optionId === settlement.optionId);
          if (matched) {
            resolveDecision({ outcome: "selected", optionId: matched.optionId, kind: matched.kind });
            return;
          }
        }
        if (settlement.decision) {
          const matched = options.find((o) => o.kind === settlement.decision);
          if (matched) {
            resolveDecision({ outcome: "selected", optionId: matched.optionId, kind: matched.kind });
            return;
          }
        }
        const fallbackKinds = settlement.approved
          ? ["allow_once", "allow_always"]
          : ["reject_once", "reject_always"];
        const picked = fallbackKinds.map((k) => options.find((o) => o.kind === k)).find(Boolean);
        resolveDecision(
          picked ? { outcome: "selected", optionId: picked.optionId, kind: picked.kind } : { outcome: "cancelled" },
        );
      }
      pendingApprovals.set(id, finish);
      signal.addEventListener("abort", cancel, { once: true });
      kernel.emitEvent("tool:approval_requested", {
        id,
        sessionId,
        toolName: safeTitle,
        inputSummary: safeSummary,
        kind: "acp",
        options,
      });
    });
  }

  function resolveAcpMcpServers(req: import("../core/types").RunRequest): AcpMcpServerInput[] {
    const cfg = pluginHost.getPluginConfig("user:mcp-client") as import("../../plugins/mcp-client").McpConfig | undefined;
    const servers = cfg?.servers;
    if (!servers || typeof servers !== "object") return [];
    const allowed = req.allowedMcpServers ? new Set(req.allowedMcpServers) : null;
    const out: AcpMcpServerInput[] = [];
    for (const [name, server] of Object.entries(servers)) {
      if (!server || typeof server !== "object" || server.enabled === false) continue;
      if (allowed && !allowed.has(name)) continue;
      let secretEnv: Record<string, string> = {};
      if (Array.isArray(server.secretKeys) && server.secretKeys.length && secrets.isReady?.() !== false) {
        try {
          secretEnv = secrets.resolveEnv(server.secretKeys);
        } catch {
          // Skip unresolvable secret keys rather than leaking or crashing.
        }
      }
      const rawType = server.type ?? (server.url ? "http" : "stdio");
      if (rawType === "stdio") {
        if (!server.command) continue;
        out.push({
          name,
          transport: "stdio",
          command: server.command,
          args: Array.isArray(server.args) ? server.args : [],
          env: { ...secretEnv, ...(server.env ?? {}) },
        });
      } else if (rawType === "http" || rawType === "streamable-http") {
        if (!server.url) continue;
        out.push({
          name,
          transport: "http",
          url: server.url,
          headers: { ...(server.headers ?? {}) },
        });
      } else if (rawType === "sse") {
        if (!server.url) continue;
        out.push({
          name,
          transport: "sse",
          url: server.url,
          headers: { ...(server.headers ?? {}) },
        });
      }
    }
    return out;
  }

  const hookRunner = new HookRunner({store,getSystemSettings:()=>settings.getSystem(),defaultCwd:options.cwd,getRedactionValues,
    getPrivateEnvKeys:() => settings.collectPrivateEnvKeys()});
  const kernel: VidecyKernel = new VidecyKernel({hookRunner,
    getRedactionValues,
    isWorkspaceUntrusted:cwd=>store.findProjectByPath(cwd)?.trusted===false,
    getToolPolicy:()=>runManager.currentToolPolicy(),
    getAgentsPolicy:()=>settings.getAgents(),
    getToolApprovalPolicy: () => settings.getSecurity(),
    async requestToolApproval({sessionId,toolName,inputSummary,signal}) {
      if (closing || !eventStreams.size || signal.aborted) return false;
      const id = crypto.randomUUID();
      return new Promise<boolean>(resolve => {
        const deny = () => finish({ approved: false, cancelled: true });
        const timer = setTimeout(deny, 120_000);
        function finish(result: ApprovalSettlement) {
          if (!pendingApprovals.delete(id)) return;
          clearTimeout(timer);
          signal.removeEventListener("abort", deny);
          kernel.emitEvent("tool:approval_resolved", { id, sessionId, approved: result.approved, decision: result.decision });
          resolve(result.approved);
        }
        pendingApprovals.set(id, finish);
        signal.addEventListener("abort", deny, { once:true });
        kernel.emitEvent("tool:approval_requested", { id, sessionId, toolName, inputSummary, kind: "tool" });
      });
    },
  });
  const resolvedUserPluginsDir =
    options.userPluginsDir ??
    (options.dbPath && options.dbPath !== ":memory:" ? join(dirname(resolve(options.dbPath)), "user-plugins") : undefined);
  const pluginHost = new PluginHost(kernel, options.pluginsDir, store, resolvedUserPluginsDir);
  async function runUtilityTurn(
    spec: string,
    session: Pick<SessionRecord, "backendId" | "model" | "cwd">,
    systemPrompt: string,
    prompt: string,
    parent: AbortSignal,
    attachments?: ImageAttachment[],
    effort = settings.getModels().toolModelReasoning,
  ) {
    const route = spec && spec !== "auto" ? parseNewChatModelSpec(spec) : session;
    const backendId = route.backendId!;
    const backend = kernel.getBackend(backendId);
    if (!backend) throw new Error("后端未注册");
    const policy = runManager.currentToolPolicy();
    const { background, guard } = policy ?? {};
    if (background && guard && !guard.checkBudget()) background.block("blocked_budget");
    const values = new Set(getRedactionValues());
    const safe = (s: string) => redactText(s, values);
    const signal = AbortSignal.any([parent, shutdown.signal, ...(background ? [background.signal] : []),
      AbortSignal.timeout(settings.getNetwork().toolModelTimeoutMs)]);
    signal.throwIfAborted();
    let output = "",
      failure = "";
    const task = isolatedSideChat.run(true, async () =>
      backend.run(
        {
          sessionId: "utility:" + crypto.randomUUID(),
          allowTools: policy?.allowTools,
          history: [],
          cwd: session.cwd,
          backendId,
          attachments,
          model: route.model && safe(route.model),
          signal,
          systemPrompt: safe(systemPrompt),
          prompt: safe(prompt),
          reasoningEffort: effort === "default" ? undefined : effort,
        },
        (event) => {
          if (event.type === "usage" && background && guard) {
            const price = settings.resolveProviderOverride(backendId)?.models?.find(
              m => m.id === (route.model ?? backend.defaultModel)
            )?.pricing;
            guard.usage(background.id, usageCost(event, price));
          }
          if (!closing) for (const v of getRedactionValues()) values.add(v);
          if (event.type === "text_delta") output += event.text;
          if (event.type === "error") failure = event.message;
          if (event.type === "done" && ["aborted", "error"].includes(event.finishReason ?? ""))
            failure ||= "工具模型未完成";
        },
      ),
    );
    const abort = Promise.withResolvers<never>();
    const stop = () => abort.reject(signal.reason);
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
    try {
      // Aborting the caller can finish before the backend releases its resources.
      await Promise.race([trackTask(task), abort.promise]);
      signal.throwIfAborted();
      if (failure || !output.trim()) throw new Error(failure || "工具模型未返回文本");
      for (const v of getRedactionValues()) values.add(v);
      return safe(omitImageData(output.trim()));
    } catch (error) {
      if (!closing) for (const v of getRedactionValues()) values.add(v);
      throw new Error(safe(omitImageData(toSafeError(error).message)));
    } finally {
      signal.removeEventListener("abort", stop);
    }
  }
  const titleVersions = new Map<string, { manualTitleVersion: number; autoTitleVersion: number }>();
  function versionsForTitle(id: string) {
    let versions = titleVersions.get(id);
    if (!versions) {
      versions = { manualTitleVersion: 0, autoTitleVersion: 0 };
      titleVersions.set(id, versions);
    }
    return versions;
  }

  async function updateTitle(session: SessionRecord, signal: AbortSignal) {
    const versions = versionsForTitle(session.id);
    const { manualTitleVersion } = versions;
    const autoTitleVersion = ++versions.autoTitleVersion;
    const messages = store.listMessages(session.id);
    const models = settings.getModels();
    const spec = models.toolModel;
    const local =
      (!spec || spec === "auto" ? session.backendId : parseNewChatModelSpec(spec).backendId) === "local:harness";
    const first = messages.find((m) => m.role === "user");
    const title = local
      ? initialSessionTitle(
          redactText(first?.content ?? session.title, getRedactionValues()),
          first?.meta?.attachments,
        )
      : (
          await runUtilityTurn(
            spec,
            session,
            "为对话生成简短标题，只输出一行标题。" + models.titleInstructions,
            messages
              .slice(-8)
              .map((m) => m.role + " " + m.content.slice(0, 1500))
              .join("\n"),
            signal,
          )
        )
          .split("\n")[0]
          .slice(0, 120);
    if (closing || signal.aborted) throw new Error("标题更新已取消");
    // A previous automatic title may have landed while the main reply was still running.
    if (versions.manualTitleVersion !== manualTitleVersion || versions.autoTitleVersion !== autoTitleVersion) return;
    const safe = redactText(title, getRedactionValues());
    const updated = store.updateSession(session.id, { title: safe });
    if (!updated) return;
    return {
      session: publicSession(updated),
      title: safe,
      source: local ? "heuristic" : "model",
    };
  }
  async function compact(
    session: SessionRecord,
    opts: CompactSessionOptions,
    signal: AbortSignal,
    automatic = false,
  ) {
    const chat = settings.getChat();
    const options = { ...opts, keepRecent: opts.keepRecent ?? chat.autoCompactKeepRecent };
    const spec = chat.autoCompactSummaryModel || settings.getModels().toolModel;
    const values = getRedactionValues();
    let summaryOverride: string | undefined;
    if (spec) {
      const messages = store.listMessages(session.id);
      const plan = planSessionCompaction(messages, options, values);
      if (plan.canCompact) {
        const summary = await runUtilityTurn(
          spec,
          session,
          "总结上下文，保留目标、结论、路径和未完成工作。" + (plan.meta.focus ?? ""),
          plan.toCompact.map((m) => m.role + " " + m.content).join("\n"),
          signal,
        ).catch((error) => {
          signal.throwIfAborted();
          if (closing) throw error;
          return undefined;
        });
        if (closing || signal.aborted) throw new Error("压缩已取消");
        if (store.listMessages(session.id).at(-1)?.id !== messages.at(-1)?.id)
          return { kind: "skipped" as const, reason: "会话已变更", stats: plan.stats };
        if (
          summary &&
          estimateTokens(summary) < plan.meta.summaryTokens + plan.stats.beforeTokens - plan.stats.afterTokens
        )
          summaryOverride = summary;
      }
    }
    return store.compactSession(
      session.id,
      { ...options, summaryOverride, requireReduction: automatic || !!spec },
      spec ? [...values, ...getRedactionValues()] : values,
    );
  }
  const runManager = new RunManager(kernel, store, {
    hookRunner,
    getRedactionValues,
    settings,
    compact,
    runUtilityTurn,
    updateTitle: (session) => {
      if (closing) return;
      void trackTask(updateTitle(session, shutdown.signal)).catch((error) => {
        if (!closing)
          console.warn("Title update failed", redactText(toSafeError(error).message, getRedactionValues()));
      });
    },
  });

  const hasBackend = (id: string) => Boolean(kernel.getBackend(id));
  const globalBackend = (id: string) => !id.startsWith("ssh:") && hasBackend(id);
  function mismatchedHost(id: string, hostId?: string | null) {
    return id.startsWith("ssh:") && (!hostId || parseSshBackendId(id)?.hostId !== hostId);
  }
  const wrongHost = () => json({error:"远端 Coding Agent 后端仅适用于绑定对应远程主机的会话"},400);
  function publicSession(session: SessionRecord, values = getRedactionValues()) {
    const first = values.length && session.title.endsWith("...") ? store.firstUserPrompt(session.id) : undefined;
    const view = redactSession(session, values, first);
    if (view.backendId !== session.backendId) view.backendId = publicBackendId(session.backendId, values, hasBackend);
    return view;
  }
  function remoteBinding(body: SessionUpdatePatch, current?: SessionRecord) {
    if (body.remoteHostId !== undefined || body.remoteCwd !== undefined) {
      if (Object.keys(body).some(key=>/^(password|passphrase|privateKey|privateKeyContent)$/i.test(key)))
        return json({error:"远程会话不接受凭据"},400);
    }
    const id = body.remoteHostId === undefined ? current?.remoteHostId : body.remoteHostId;
    if (id == null) {
      if (body.remoteCwd != null) return json({error:"请先选择远程主机"},400);
      return {remoteHostId:undefined, remoteCwd:undefined};
    }
    if (typeof id !== "string" || !id.trim()) return json({error:"无效的远程主机"},400);
    const host = store.remoteHosts.get(id);
    if (!host) return json({error:"远程主机不存在"},404);
    const cwd = body.remoteCwd ?? host.defaultCwd;
    if (!validateRemoteCwd(cwd) || redactText(cwd,getRedactionValues()) !== cwd)
      return json({error:"远程目录无效或含有密钥"},400);
    return {remoteHostId:id, remoteCwd:cwd};
  }
  function sessionDirectory(raw: unknown) {
    const values = getRedactionValues();
    const denied = {ok:false as const,error:"工作目录含有密钥"};
    if (typeof raw === "string" && redactText(raw,values)!==raw) return denied;
    const checked = validateCwdDirectory(raw);
    if (!checked.ok) return {ok:false as const,error:redactText(checked.error,values)};
    return redactText(checked.cwd,values) === checked.cwd ? checked : denied;
  }
  function publicPreset(p:AgentPreset):AgentPreset {return publicData(p)}
  function publicHook(h: LifecycleHookRecord) {
    const values = getRedactionValues();
    return {...h,matcher:h.matcher&&redactText(h.matcher,values),name:redactText(h.name,values),command:h.command && redactText(h.command,values),
      workspaceFilter:h.workspaceFilter && redactText(h.workspaceFilter,values),
      promptText:h.promptText && redactText(h.promptText,values)};
  }
  function recall(){
    const m=settings.getMemory();
    return {memories:m.source==="builtin"&&m.enabled&&m.autoRetrieve?store.listMemories():[],memoryMaxItems:m.maxRetrievedMemories,memoryBudgetChars:m.maxChars};
  }
  function sessionBusy(id:string){
    return runManager.isRunning(id)||Array.from(sideChatTasks.values()).some(t=>t.sessionId===id);
  }
  function archiveInactive() {
    if (closing || !settings.getSecretStorageStatus().ready) return;
    const chat=settings.getChat();
    const archived=store.archiveInactiveSessions(chat.autoArchiveInactiveDays,id=>runManager.isRunning(id));
    const pruned=store.pruneExpiredArchivedSessions(chat.historyRetentionDays,sessionBusy);
    if (archived||pruned.deletedCount)
      kernel.emitEvent("settings:updated", { namespaces: ["sessions"], updatedAt: Date.now() });
  }
  archiveInactive();
  const archiveTimer = setInterval(archiveInactive, 60000);
  const memory:MemoryService = {
    isEnabled:()=>settings.getMemory().enabled,
    clear:filter=>store.clearMemories(filter),
    isIsolated: id => runManager.isMemoryIsolated() || !!isolatedSideChat.getStore() || !!store.getSession(id.replace(/^sidechat:/,""))?.isolated,
    list(filter = {}) {
      const values = getRedactionValues();
      return filterAndRankMemories(store.listMemories(),filter,values);
    },
    create(input) {
      if (store.countMemories() >= MAX_MEMORIES) throw new MemoryValidationError("最多保存 500 条记忆");
      const values = getRedactionValues();
      const title = input.title === undefined && typeof input.content === "string"
        ? deriveMemoryTitle(input.content,values) : input.title;
      return store.createMemory(normalizeMemoryInput({...input,title},values));
    },
    update(id,patch) {
      const current = store.getMemory(id);
      if (!current) return null;
      const values = getRedactionValues();
      const updated = store.updateMemory(id,normalizeMemoryPatch(current,patch,values));
      return updated && redactMemory(updated,values);
    },
    delete:id=>store.deleteMemory(id),
  };
  await kernel.mountPlugin({
    name:"core:memory",
    setup(ctx) {ctx.provideService<MemoryService>("memory",memory);},
  });
  const secrets = settings.createSecretsService();
  await kernel.mountPlugin({
    name: "core:settings",
    setup(ctx) {
      ctx.provideService<SecretsService>("secrets", secrets);
    },
  });
  const guardedFetch=createGuardedFetch({settings:()=>settings.getNetwork(),secrets,dataDir});
  const builtin=createBuiltinBackendsPlugin({settings,guardedFetch,
    dataDir,
    acpSessionState: {
      get: (sessionId, backendId, cwd) => store.getAcpSessionId(sessionId, backendId, cwd),
      set: (sessionId, backendId, cwd, agentSessionId) => store.setAcpSessionId(sessionId, backendId, cwd, agentSessionId),
      clear: (sessionId, backendId, cwd) => { store.deleteAcpSessionId(sessionId, backendId, cwd); },
    },
    requestAcpPermission,
    isWorkspaceUntrusted: (cwd) => store.findProjectByPath(cwd)?.trusted === false,
    resolveMcpServers: resolveAcpMcpServers,
    selectTools:(req,prompt,signal)=>{
      const model=settings.getModels().toolModel;
      if(!model)return Promise.resolve(undefined);
      return runUtilityTurn(model,req,"从工具列表选择适用工具，只输出工具名 JSON 数组。",prompt,signal);
    },
    getRedactionValues,
    resolveChatSettings: () => settings.getChat(),
    resolveProviderOverride: id => settings.resolveProviderOverride(id,true),
  });
  await kernel.mountPlugin(builtin);
  await kernel.mountPlugin({
    name: "core:plugin-host",
    description: "Exposes minimal PluginHost capabilities via the plugin-host service.",
    setup(ctx) {
      ctx.provideService<PluginHostService>("plugin-host", {
        get pluginsDir() {
          return pluginHost.pluginsDir;
        },
        get userPluginsDir() {
          return pluginHost.userPluginsDir;
        },
        get builtinPluginFiles() {
          return [...BUILTIN_PLUGIN_FILES].sort();
        },
        isBuiltinPluginFile: (filename) => isBuiltinPluginFile(filename),
        listPluginFiles: () => pluginHost.listPluginFiles(),
        readPluginSource: (filename) => pluginHost.readPluginSource(filename),
        verifyPluginSource: (filename, source, opts) => pluginHost.verifyPluginSource(filename, source, opts),
        saveAndReloadPlugin: (filename, source, opts) => pluginHost.saveAndReloadPlugin(filename, source, opts),
        listDirectoryPlugins: () => pluginHost.listDirectoryPlugins(),
        readDirectoryPlugin: (slug) => pluginHost.readDirectoryPlugin(slug),
        verifyDirectoryPlugin: (slug, manifest, files, opts) =>
          pluginHost.verifyDirectoryPlugin(slug, manifest, files, opts),
        saveDirectoryPlugin: (slug, manifest, files, opts) =>
          pluginHost.saveDirectoryPlugin(slug, manifest, files, opts),
        deleteDirectoryPlugin: (slug) => pluginHost.deleteDirectoryPlugin(slug),
      });
    },
  });
  const presetListeners = new Set<() => void>();
  const runtimeDataDir = options.dbPath === ":memory:" ? undefined : dirname(resolve(options.dbPath));
  await kernel.mountPlugin({
    name: "core:runtime",
    description: "Exposes minimal session lookup and headless turn submission via the runtime service.",
    setup(ctx) {
      ctx.provideService<AgentPresetService>("agent-presets", {
        list: () => store.listPresets(),
        subscribe(fn) {
          presetListeners.add(fn);
          return () => {
            presetListeners.delete(fn);
          };
        },
      });
      ctx.provideService<RuntimeService>("runtime", {
        approvalUpdated:event=>kernel.emitEvent("agent:approval_updated",event),
        guardedFetch, ownPort:options.ownPort ?? Number(process.env.PORT || process.env.VIDECY_PORT || 3840), validateOutboundEndpointUrl,
        redactData: publicData,
        redact: text => redactText(text,getRedactionValues()),
        store: {
          background:store.background,
          appendMessage:input=>{
            const message=store.appendMessage(input);
            kernel.emitEvent("agent:report",{sessionId:input.sessionId});
            return message;
          },
          listProjects:()=>store.listProjects(),
          deleteSession:id=>!runManager.isRunning(id)&&store.deleteSession(id),
          listChannelSessions:(prefix="")=>store.listSessions({archived:"all"}).filter(s=>s.channelSource?.startsWith(prefix)),
          memoryArchives: store.memoryArchives, memoryEmbeddings: store.memoryEmbeddings,
          people: store.people,
          remoteHosts: {
            ...store.remoteHosts,
            delete: id => store.remoteHosts.delete(id, settings.resolveDefaultBackendId(globalBackend)),
          },
          listMessages: store.listMessages.bind(store),
          kv: {
            get: key => store.getSetting("plugin-private:" + key),
            set: (key,value) => store.setSetting("plugin-private:" + key,value),
            setMany: entries => store.setSettings(Object.fromEntries(
              Object.entries(entries).map(([key, value]) => ["plugin-private:" + key, value]),
            )),
          },
        },
        commandSavings:{
          record:entry=>store.recordSaving({...entry,commandPrefix:redactText(entry.commandPrefix,getRedactionValues()).slice(0,80)}),
          stats:limit=>{
            const result=store.savingsStats(limit);
            const values=getRedactionValues();
            for(const row of result.recent)row.commandPrefix=redactText(row.commandPrefix,values).slice(0,80);
            return result;
          },clear:()=>store.clearSavings()
        },
        settings:{getPersonalAgent:()=>settings.getPersonalAgent(),getChannels:()=>settings.getChannels(),getImageGen:()=>settings.getImageGen(),getGeneral:()=>settings.getGeneral(),getSkills:()=>settings.getSkills(),getSystem:()=>settings.getSystem(),getNetwork:()=>settings.getNetwork(),getTools:()=>settings.getTools(),getChat:()=>settings.getChat(),getMemory:()=>settings.getMemory(),getModels:()=>settings.getModels(),getGit:()=>settings.getGit(),getWebSearch:()=>settings.getWebSearch()},
        allowsMcp:name=>runManager.allowsMcp(name),
        runUtilityTurn,createSession:input=>store.createSession(input),
        get cwd() {
          return options.cwd;
        },
        get dataDir() {
          return runtimeDataDir;
        },
        getSession: (sessionId) => store.getSession(sessionId),
        listSessions: () => store.listSessions(),
        parseCompactArgs,
        compactSession(sessionId, options = {}) {
          const turn = runManager.getActiveTurnContext();
          if (closing || (runManager.isRunning(sessionId) && turn?.sessionId !== sessionId)) {
            return {ok:false, status:409, error: closing ? "Server closing" : "会话正在运行"};
          }
          const error = validateCompactOptions(options);
          if (error) return {ok:false, status:400, error};
          options={...options,keepRecent:options.keepRecent??settings.getChat().autoCompactKeepRecent};
          const request=turn?.sessionId===sessionId?{...options,excludeMessageIds:[turn.userMessageId]}:options;
          const session=store.getSession(sessionId);
          if(!session)return {ok:false,status:404,error:"Session not found"};
          if(settings.getChat().autoCompactSummaryModel||settings.getModels().toolModel)
            return compact(session,request,turn?.signal??shutdown.signal).then(finish);
          return finish(store.compactSession(sessionId,request,getRedactionValues()));
          function finish(result:ReturnType<SessionStore["compactSession"]>):CompactSessionServiceResult{
          if (result.kind === "not_found") return {ok:false, status:404, error:"Session not found"};
          if (result.kind === "compacted") hookRunner.triggerAsync("after_compact",{sessionId,workspacePath:store.getSession(sessionId)!.cwd});
          return result.kind === "skipped"
            ? {ok:true, compacted:false, reason:result.reason, stats:result.stats}
            : {ok:true, compacted:true, message:result.message, stats:result.stats};
          }
        },
        revokeQueuedBackground: (scope, channel) => runManager.revokeQueuedBackground(scope, channel),
        reportUpdated: sessionId => kernel.emitEvent("agent:report", {sessionId}),
        isRunning:id=>runManager.isRunning(id),
        async runReply(input) {
          const result = runManager.submit({ ...input, enqueue: false });
          if (result.kind !== "stream") throw Error(result.kind === "error" ? result.error : "会话忙");
          const events = await new Response(result.stream).text();
          let reply = "";
          for (const frame of events.split("\n\n")) {
            if (!frame.startsWith("data: ")) continue;
            const event = JSON.parse(frame.slice(6));
            if (
              event.type === "error" ||
              (event.type === "done" &&
                ["aborted", "error", "blocked_policy", "blocked_budget"].includes(event.finishReason))
            )
              throw Error("渠道运行失败");
            if (event.type === "assistant_message") reply = event.message.content;
          }
          return reply;
        },
        submitTurn: (input) => {
          const result = runManager.submit({ ...input, enqueue: input.enqueue === undefined ? !input.steer : input.enqueue });
          if (result.kind === "stream") {
            void result.stream.cancel().catch(() => {});
            return { kind: "started", runId: result.runId };
          }
          if (result.kind === "steered") {
            return { kind: "steered", item: result.item, queueLength: result.queue.length, cancelledRunId: result.cancelledRunId };
          }
          if (result.kind === "queued") {
            return { kind: "queued", item: result.item, queueLength: result.queue.length };
          }
          return { kind: "error", status: result.status, error: result.error };
        },
      });
    },
  });
  const {lead, board} = createOrchestrationServices({
    store, kernel, runManager, hookRunner, settings, defaultCwd:options.cwd,
    getRedactionValues, isClosing:()=>closing, validateCwdDirectory,
  });
  await kernel.mountPlugin({
    name:"core:lead",
    setup(ctx) { ctx.provideService<LeadService>("lead",lead); },
  });
  await pluginHost.init(options.watchPlugins ?? true);

  const staticDir = options.staticDir ? resolve(options.staticDir) : undefined;

  function git(cwd: string, ...args: string[]) {
    return Bun.spawnSync(["git", ...args], { cwd, timeout: 15000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  }
  function cleanupTrees(sessionId?: string) {
    const result = { removed: [] as string[], skippedDirty: [] as string[], skippedActive: [] as string[] };
    const active = store.listSessions({ archived: "all" }).filter((s) => !s.archivedAt || runManager.isRunning(s.id));
    for (const tree of store.listWorktrees()) {
      const { path, repoRoot } = tree;
      if (sessionId && sessionId !== tree.sessionId) continue;
      if (
        active.some((s) => isPathInside(path, existsSync(s.cwd) ? realpathSync(s.cwd) : s.cwd) || s.id === tree.sessionId)
      ) {
        result.skippedActive.push(path);
        continue;
      }
      if (
        !lstatSync(path, { throwIfNoEntry: false })?.isDirectory() ||
        realpathSync(path) !== path ||
        !existsSync(repoRoot)
      ) {
        result.skippedDirty.push(path);
        continue;
      }
      const status = git(path, "status", "--porcelain=v1", "-z", "-uall");
      const ignored = git(path, "ls-files", "--others", "--ignored", "--exclude-standard", "-z");
      const branch = git(path, "symbolic-ref", "--short", "HEAD");
      if (
        status.exitCode !== 0 ||
        status.stdout.length ||
        ignored.exitCode !== 0 ||
        ignored.stdout.length ||
        branch.exitCode !== 0 ||
        branch.stdout.toString().trim() !== tree.branch ||
        git(repoRoot, "worktree", "remove", "--", path).exitCode !== 0
      ) {
        result.skippedDirty.push(path);
        continue;
      }
      store.deleteWorktree(path);
      result.removed.push(path);
    }
    return result;
  }
  function mcpConfig(config: unknown, previous?: Record<string, unknown>) {
    if (!config || typeof config !== "object" || Array.isArray(config)) return config;
    const copy = structuredClone(config) as import("../../plugins/mcp-client").McpConfig;
    const old = previous as import("../../plugins/mcp-client").McpConfig | undefined;
    for (const [name, server] of Object.entries(copy.servers ?? {})) {
      if (!server || typeof server !== "object") continue;
      for (const kind of ["env", "headers"] as const) {
        const fields = server[kind];
        if (fields === undefined) continue;
        if (!fields || typeof fields !== "object" || Array.isArray(fields)) {
          if (old) throw new PluginHostError(400, "MCP 环境变量与请求头必须是字符串映射");
          delete server[kind];
          continue;
        }
        for (const [key, value] of Object.entries(fields)) {
          if (!old) fields[key] = "[REDACTED]";
          else if (typeof value !== "string") throw new PluginHostError(400, "MCP 凭据必须是字符串");
          else if (value === "[REDACTED]") {
            const saved = old.servers?.[name]?.[kind]?.[key];
            if (typeof saved !== "string") throw new PluginHostError(400, "无效的凭据占位符");
            fields[key] = saved;
          }
        }
      }
    }
    return copy;
  }
  function publicData(data: unknown) {
    const keys = getRedactionValues();
    return JSON.parse(JSON.stringify(data, (_, v) => (typeof v === "string" ? redactText(v, keys) : v)));
  }
  let latestRelease: Awaited<ReturnType<typeof checkUpdate>> | undefined;
  let nextUpdateAttempt = 0;
  async function checkRelease() {
    settings.requireUnlocked();
    const result = await checkUpdate(
      guardedFetch,
      options.updateCheckUrl ??
        process.env.VIDECY_UPDATE_URL ??
        "https://api.github.com/repos/Hentilix/Videcy/releases/latest",
      pkg.version,
      settings.getUpdates().skippedVersion,
      getRedactionValues(),
      shutdown.signal,
    );
    if (!closing) {
      settings.requireUnlocked();
      latestRelease = publicData(result);
      settings.updateNamespace("updates", { lastCheckedAt: result.checkedAt }, hasBackend);
      kernel.emitEvent("settings:updated", { namespaces: ["updates"], updatedAt: Date.now() });
    }
    return publicData(result);
  }
  function scheduledCheck() {
    if (closing || !settings.getSecretStorageStatus().ready) return;
    const { checkFrequency, lastCheckedAt } = settings.getUpdates();
    if (
      checkFrequency === "manual" ||
      Date.now() < nextUpdateAttempt ||
      Date.now() - (lastCheckedAt ?? 0) < 86400000 * (checkFrequency === "daily" ? 1 : 7)
    )
      return;
    nextUpdateAttempt = Date.now() + 3600000;
    void trackTask(checkRelease()).catch(() => {
      if (!closing) console.warn("自动检查更新失败");
    });
  }
  const updateTimer = setInterval(scheduledCheck, 60000);
  scheduledCheck();

  function disconnectDevices(id?: string) {
    for (const [close, deviceId] of remoteEventStreams) {
      if (id === undefined || deviceId === id) close();
    }
  }

  async function handleApi(req: Request, url: URL, clientIp?: string): Promise<Response> {
    if (closing) return unavailable();
    const { pathname } = url;
    const method = req.method;
    const isLoopbackClient = isLoopbackIp(clientIp);
    const device = lanAuth.authenticateCookie(req.headers.get("cookie"));
    const authenticated = !remoteAccessActive || isLoopbackClient || device !== null;
    if (remoteAccessActive && !isSameOriginMutation(req, url)) return json({ error: "跨站请求已被拒绝" }, 403);

    if (method === "GET" && pathname === "/api/auth/status") {
      if (!authenticated) return json({ remoteAccessActive, authenticated, isLoopbackClient });
      const network = settings.getNetwork();
      const { configuredBindHost } = resolveBindHost(undefined, network);
      const pairingExpiresAt = lanAuth.pairingExpiresAt;
      return json({
        remoteAccessActive, authenticated, isLoopbackClient, bindHost, configuredBindHost, source,
        remoteAccessEnabled: network.remoteAccessEnabled, restartRequired: bindHost !== configuredBindHost,
        currentDeviceId: device?.id ?? null, hasActivePairingCode: pairingExpiresAt !== null, pairingExpiresAt,
        pairedDevices: store.listPairedDevices(lanAuth.now()),
      } satisfies AuthStatusSnapshot);
    }
    function withCookie(response: Response, token = "") {
      response.headers.set("Set-Cookie", lanAuth.sessionCookie(token, isSecureContextRequest(req, url)));
      return response;
    }
    if (method === "POST" && pathname === "/api/auth/pair") {
      if (!remoteAccessActive) return json({ error: "远程访问未开启" }, 400);
      const body = await readObjectBody(req);
      if (closing) return unavailable();
      const result = lanAuth.consumePairingCode(body?.code, { clientIp, deviceName: body?.deviceName });
      if (!result.ok) {
        const response = json({ error: result.error }, result.status);
        if (result.status === 429) response.headers.set("Retry-After", String(result.retryAfterSec));
        return response;
      }
      return withCookie(json({ ok: true, device: result.device }), result.rawToken);
    }
    if (method === "POST" && pathname === "/api/auth/logout") {
      if (device) {
        store.deletePairedDevice(device.id);
        disconnectDevices(device.id);
      }
      return withCookie(json({ ok: true }));
    }
    if (!authenticated) return json({ error: "需要配对认证", code: "AUTH_REQUIRED" }, 401);
    if (method === "POST" && pathname === "/api/auth/pairing-code") {
      if (!remoteAccessActive) return json({ error: "远程访问未开启" }, 409);
      return json(lanAuth.generatePairingCode());
    }
    if (method === "POST" && pathname === "/api/auth/devices/revoke-all") {
      const revokedCount = lanAuth.revokeAll();
      disconnectDevices();
      const response = json({ ok: true, revokedCount });
      return device ? withCookie(response) : response;
    }
    const revoke = method === "DELETE" && /^\/api\/auth\/devices\/([^/]+)$/.exec(pathname);
    if (revoke) {
      const revokedCount = store.deletePairedDevice(revoke[1]);
      disconnectDevices(revoke[1]);
      const response = json({ ok: true, revokedCount });
      return device?.id === revoke[1] ? withCookie(response) : response;
    }
    const local = !remoteAccessActive || isLoopbackClient;
    const response = await handleAuthenticatedApi(req, url, local);
    if (local || !device || !response.body || !response.headers.get("content-type")?.startsWith("text/event-stream"))
      return response;
    // A run, side chat or plugin may have awaited a body while the device was revoked.
    if (!lanAuth.authenticateCookie(req.headers.get("cookie"))) {
      await response.body.cancel();
      return json({ error: "需要配对认证", code: "AUTH_REQUIRED" }, 401);
    }
    const reader = response.body.getReader();
    let close: () => void;
    function detach() {
      req.signal.removeEventListener("abort", close);
      return remoteEventStreams.delete(close);
    }
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        close = () => {
          if (!detach()) return;
          controller.close();
          void reader.cancel().catch(error => console.error("远端事件流关闭失败", toSafeError(error).message));
        };
        remoteEventStreams.set(close, device.id);
        if (req.signal.aborted) return close();
        req.signal.addEventListener("abort", close, { once: true });
      },
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (!remoteEventStreams.has(close)) return;
          if (done || lanAuth.now() >= device.expiresAt) close();
          else controller.enqueue(value);
        } catch (error) {
          detach();
          throw error;
        }
      },
      cancel() {
        detach();
        return reader.cancel();
      },
    }, { highWaterMark: 0 });
    return new Response(stream, { status: response.status, headers: response.headers });
  }

  async function handleAuthenticatedApi(req: Request, url: URL, local: boolean): Promise<Response> {
    const { pathname } = url;
    const method = req.method;
    // The shell and settings UI must be able to start even if credentials cannot be decrypted.
    let readOnly = false;
    if (pathname !== "/api/health") {
      const secretStorage = settings.getSecretStorageStatus();
      readOnly = !secretStorage.ready;
      if (method === "GET" && pathname === "/api/settings") return json(settings.getPublicSnapshot(hasBackend, secretStorage));
      if (method === "GET" && (pathname === "/api/data/storage" || pathname === "/api/data/stats"))
        return json(store.getStorageStats());
      if (readOnly) {
        if (method === "GET") {
          switch (pathname) {
            case "/api/settings/secrets": return json({ secrets: settings.listSecrets(secretStorage), secretStorage });
            case "/api/backends": return json({ backends: [] });
            case "/api/sessions": return json({ sessions: [], groups: [], archivedCount: store.countArchivedSessions(), readOnly });
            case "/api/runs": return json({ runs: [] });
            case "/api/widgets": return json({ widgets: [] });
            case "/api/plugins": return json({ plugins: [], presets: [], files: [], configs: {}, commands: [], routes: [], tools: [], widgets: [], hooks: [], appVersion: pkg.version });
          }
        }
        if (method !== "GET" || pathname !== "/api/events") settings.requireUnlocked(secretStorage);
      }
    }

    if (method === "POST" && ["/api/voice/tts", "/api/voice/tts/test", "/api/voice/transcribe"].includes(pathname)) {
      const test = pathname.endsWith("/test"),
        start = Date.now();
      const ctx = {
        guardedFetch,preferIpv4:settings.getNetwork().preferIpv4,
        settings: settings.getVoice(),
        secrets,
        values: new Set(getRedactionValues()),
        port: Number(url.port || (url.protocol === "https:" ? 443 : 80)),
        signal: AbortSignal.any([shutdown.signal, req.signal, AbortSignal.timeout(60000)]),
      };
      try {
        return await trackTask(
          pathname.endsWith("/transcribe") ? proxyVoiceTranscribe(req, ctx) : proxyVoiceTts(req, ctx, test),
        );
      } catch (err) {
        const invalid = err instanceof SettingsError || err instanceof SyntaxError;
        const error = err instanceof SettingsError ? err.message : invalid ? "请求格式错误" : "语音服务调用失败";
        return test ? json({ ok: false, error, latencyMs: Date.now() - start }) : json({ error }, invalid ? 400 : 502);
      }
    }
    if (method === "GET" && pathname === "/api/health") {
      const instanceToken = process.env.VIDECY_INSTANCE_TOKEN;
      return json({
        ok: true,
        cwd: options.cwd,
        pluginsDir: options.pluginsDir,
        hostname: hostname(),
        pluginsCount: kernel.listPlugins().length,
        ...(instanceToken && local ? { instanceToken } : {}),
      });
    }

    if(method==="POST"&&pathname==="/api/settings/tool-model/test"){
      const body=await readObjectBody(req);
      if(closing)return unavailable();
      if(!body||Object.keys(body).some(k=>!["toolModel","reasoningEffort"].includes(k)))return json({error:"无效的测试参数"},400);
      const preferences=settings.getModels();
      let spec,effort;
      try{
        const patch=validateModelsPatch({toolModel:body.toolModel===undefined?preferences.toolModel:body.toolModel,toolModelReasoning:body.reasoningEffort===undefined?preferences.toolModelReasoning:body.reasoningEffort});
        spec=patch.toolModel!;effort=patch.toolModelReasoning!;
      }catch(error){if(error instanceof SettingsError)return json({error:error.message},400);throw error}
      const session=store.latestNonWorkerSession()??{cwd:options.cwd,backendId:settings.resolveDefaultBackendId(hasBackend),model:undefined};
      const {backendId,model}=spec&&spec!=="auto"?parseNewChatModelSpec(spec):session;
      const start=Date.now();
      if(!backendId||!globalBackend(backendId)||publicModelSpec(backendId+(model?"::"+model:""),getRedactionValues(),hasBackend)!==backendId+(model?"::"+model:""))return json({error:"无效的工具模型"},400);
      try{
        const sample = await trackTask(runUtilityTurn(spec, session, "仅回复 OK", "测试", req.signal, undefined, effort));
        if (closing) return unavailable();
        return json({ok:true,backendId,model,latencyMs:Date.now()-start,sample:sample.slice(0,200)});
      }catch(error){return closing?unavailable():json({ok:false,latencyMs:Date.now()-start,backendId,model,error:toSafeError(error).message})}
    }
    const titleMatch=pathname.match(/^\/api\/sessions\/([^/]+)\/title$/);
    if(method==="POST"&&titleMatch){
      const session=store.getSession(decodeSessionId(titleMatch[1])??"");
      if(!session)return json({error:"Session not found"},404);
      try {
        const result = await trackTask(updateTitle(session, req.signal));
        return result ? json(result) : json({error:"标题已变更"}, 409);
      }
      catch(error){return closing?unavailable():json({error:redactText(toSafeError(error).message,getRedactionValues())},502)}
    }
    if (method === "POST" && pathname === "/api/prompts/optimize") {
      const secrets = new Set(getRedactionValues());
      const body = await readObjectBody(req);
      if (closing) return unavailable();
      if (!body || typeof body.sessionId !== "string" || typeof body.prompt !== "string" ||
          !body.prompt.trim() || body.prompt.length > 16000 ||
          (body.model !== undefined && typeof body.model !== "string") ||
          (body.backendId !== undefined && typeof body.backendId !== "string"))
        return json({error:"请输入 1 至 16000 个字符并选择有效的模型"},400);
      const session = store.getSession(body.sessionId);
      if (!session) return json({error:"Session not found"},404);
      const models=settings.getModels();
      const tool=models.toolModel&&models.toolModel!=="auto"&&!body.backendId?parseNewChatModelSpec(models.toolModel):undefined;
      const backendId = body.backendId ?? tool?.backendId??session.backendId;
      const backend = kernel.getBackend(backendId);
      function refreshSecrets() {
        for (const value of getRedactionValues()) secrets.add(value);
      }
      function safe(text:string) {
        refreshSecrets();
        return redactText(text,secrets);
      }
      if (!backend || safe(backendId) !== backendId) return json({error:"后端不可用"},400);
      if (req.signal.aborted) return json({error:"已取消优化"},499);
      const prompt = safe(body.prompt.trim());
      if (backendId === "local:harness") {
        const lines = prompt.split(/\n+/).map(line => line.trim()).filter(Boolean);
        const details = [...new Set(lines.slice(1))].map(line=>"- "+line.replace(/^[-*]\s+/,""));
        const optimized = "目标\n"+lines[0]+(details.length ? "\n\n具体要求\n"+details.join("\n") : "");
        return json({optimized:safe(optimized),mode:"local-heuristic",backendId});
      }
      const abort = new AbortController();
      const timeout = AbortSignal.timeout(25000);
      const signal = AbortSignal.any([req.signal, timeout, abort.signal]);
      const model = body.model ?? tool?.model?? (backendId === session.backendId ? session.model : undefined);
      let output = "", failure = "";
      let sawError = false;
      function fail(message: string) {
        sawError = true;
        failure ||= message.trim() || "提示词优化失败";
      }
      const task = isolatedSideChat.run(true, async () => backend.run({
        sessionId:"optimize:"+crypto.randomUUID(), history:[], cwd:session.cwd, backendId,
        model:model && safe(model), reasoningEffort:models.toolModelReasoning==="default"?undefined:models.toolModelReasoning, signal,
        systemPrompt:"只改写用户提供的提示词。保留原意与约束，明确目标和交付要求。不要执行任务或调用工具，只输出改写后的提示词。",
        prompt,
      },event=>{
        refreshSecrets();
        if (event.type === "text_delta") output += event.text;
        if (event.type === "error") fail(event.message);
        if (event.type === "done" && ["error","aborted"].includes(event.finishReason ?? "")) fail("优化未完成");
      })).finally(()=>sideChatTasks.delete(task));
      sideChatTasks.set(task,{sessionId:session.id,abort,shutdownMs:1000});
      try {
        await Promise.race([task,new Promise<void>(resolve=>signal.addEventListener("abort",()=>resolve(),{once:true}))]);
      } catch (error) {
        fail(toSafeError(error).message);
      }
      if (signal.aborted) return timeout.aborted ? json({error:"优化超时"},504) : json({error:"已取消优化"},499);
      if (sawError) return json({error:safe(failure)},502);
      if (safe(backendId) !== backendId) return json({error:"后端名称包含密钥"},400);
      if (!output.trim()) return json({error:safe("后端未返回提示词")},502);
      return json({optimized:safe(output.trim()),mode:"model",backendId});
    }

    if (method === "GET" && pathname === "/api/backends") {
      const backends = await kernel.listBackends();
      if(closing)return unavailable();
      const values=getRedactionValues();
      return json({ backends:backends.map(b=>({...b,id:publicBackendId(b.id,values,hasBackend),
        name:redactText(b.name,values),description:redactText(b.description,values),
        defaultModel:b.defaultModel&&redactText(b.defaultModel,values),models:b.models?.map(m=>redactText(m,values))})) });
    }

    if (method === "POST" && pathname.startsWith("/api/data/")) {
      const action = pathname.slice("/api/data/".length);
      const input = await readTextWithByteLimit(req, backupLimit);
      if (!input.ok) return json({ error: "导入上限 20 MiB" }, 413);
      if (closing) return unavailable();
      if (["import", "sync", "reclaim"].includes(action) && (runManager.hasActiveRuns() || sideChatTasks.size))
        return conflict();
      const ctx = { store, settings, cwd: options.cwd, hasBackend };
      try {
        const body = JSON.parse(input.text || "{}");
        if (!body || typeof body !== "object" || Array.isArray(body)) throw new SettingsError("无效请求");
        if (action === "reclaim") return json(store.reclaimSpace());
        if (action === "prune-history") {
          const days = body.days ?? settings.getChat().historyRetentionDays;
          validateChatPatch({ historyRetentionDays: days });
          if ("dryRun" in body && typeof body.dryRun !== "boolean")
            throw new SettingsError("无效的清理参数");
          const result = store.pruneExpiredArchivedSessions(days, sessionBusy, body.dryRun);
          if (result.deletedCount)
            kernel.emitEvent("settings:updated", { namespaces: ["sessions"], updatedAt: Date.now() });
          return json(result);
        }
        if (action === "export" || action === "diagnostics") {
          const response = json(
            action === "export"
              ? exportBackup(ctx, body)
              : diagnostics(ctx, kernel.listPlugins(), dataDir, pkg.version),
          );
          response.headers.set("Content-Disposition", 'attachment; filename="videcy-' + action + '.json"');
          return response;
        }
        if (action === "import" || action === "sync") {
          if (action === "import" && body.payload?.sections?.mcp !== undefined) {
            try {
              parseMcpServersImportJson(JSON.stringify({ mcpServers: body.payload.sections.mcp }));
            } catch {
              throw new SettingsError("MCP 配置无效");
            }
          }
          const result =
            action === "import" ? importBackup(ctx, body) : syncBackup(ctx, body.direction ?? "both");
          if (result.imported?.mcp) pluginHost.refreshConfigs();
          if (
            action === "import" &&
            (result.imported?.providers || result.imported?.secrets || result.imported?.settings)
          )
            builtin.syncProviders();
          kernel.emitEvent("settings:updated", {
            namespaces: ["sessions", "data", "providers", "prompts", "themes", "desktop"],
            updatedAt: Date.now(),
          });
          return json(result);
        }
      } catch (e) {
        if (e instanceof SyntaxError || e instanceof MemoryValidationError || e instanceof HookError)
          return json({ error: "备份数据格式错误" }, 400);
        throw e;
      }
    }
    if (method === "POST" && pathname === "/api/settings/test-proxy") {
      const body = await readObjectBody(req);
      if (!body || Object.keys(body).some((k) => !["targetUrl", "proxy"].includes(k)))
        throw new SettingsError("无效代理测试");
      const network = settings.testNetwork(body);
      return json(
        await testProxyConnectivity(
          body.targetUrl ?? "https://api.github.com/",
          network,
          secrets,
          url.port ? Number(url.port) : undefined,
          dataDir,
        ),
      );
    }
    if (method === "POST" && pathname === "/api/system/check-update") {
      try {
        return json(await trackTask(checkRelease()));
      } catch (e) {
        return json(
          { currentVersion: pkg.version, error: e instanceof SettingsError ? e.message : "更新检查失败" },
          502,
        );
      }
    }

    if (method === "GET" && pathname === "/api/system/about") {
      const repoUrl = "https://github.com/Hentilix/Videcy";
      return json({
        name: pkg.name, version: pkg.version, license: pkg.license, bunVersion: Bun.version,
        platform: process.platform, arch: process.arch, hostname: hostname(), mode: "local",
        latestRelease:latestRelease && publicData(latestRelease),repoUrl, issuesUrl: repoUrl + "/issues",
      } satisfies SystemAboutInfo);
    }

    if (method === "GET" && pathname === "/api/settings/secrets") return json({ secrets: settings.listSecrets() });

    const resource = pathname.match(/^\/api\/(memories|hooks)(?:\/([^/]+))?(\/test)?$/);
    if (resource) {
      const [,section,id,test] = resource;
      const params = url.searchParams;
      const missing = () => json({error:"记录不存在"},404);
      try {
        if (method === "GET") {
          if(!test&&id==="export"){
            const info={schemaVersion:1,exportedAt:Date.now()};
            if(section==="hooks")return json({...info,hooks:hookRunner.list().map(publicHook).map(({id,createdAt,updatedAt,...data})=>data)});
            return json({...info,memories:memory.list({scope:(params.get("scope")??"all") as MemoryListFilter["scope"],workspacePath:params.get("workspacePath")??undefined})});
          }
          const limit = params.has("limit") ? Number(params.get("limit")) : undefined;
          if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) return json({error:"无效的 limit"},400);
          if (section === "hooks" && id === "logs" && !test) {
            return json({logs:hookRunner.listLogs({hookId:params.get("hookId") ?? undefined,limit})});
          }
          if (id) return missing();
          if (section === "memories") {
            return json({memories:memory.list({q:params.get("q") ?? undefined,scope:(params.get("scope") ?? "all") as MemoryListFilter["scope"],
              workspacePath:params.get("workspacePath") ?? undefined,limit})});
          }
          const event = params.has("event") ? hookEvent(params.get("event")) : undefined;
          return json({hooks:hookRunner.list(event).map(publicHook)});
        }
        if (["POST","PUT","DELETE"].includes(method)) {
          const body = await readObjectBody(req);
          if (closing) return unavailable();
          if (!body) return json({error:"Invalid JSON"},400);
          if (test) {
            if (section !== "hooks" || !id || method !== "POST") return missing();
            const {sessionId,workspacePath} = body;
            if (sessionId != null && typeof sessionId !== "string") throw new HookError("无效的会话");
            const session = sessionId ? store.getSession(sessionId) : null;
            if (sessionId && !session) return missing();
            if (workspacePath != null && (typeof workspacePath !== "string" || !workspacePath.trim() || workspacePath.includes("\0")))
              throw new HookError("无效的工作区");
            const result = await hookRunner.testHook(id,{sessionId:sessionId ?? undefined,
              workspacePath:workspacePath ? resolve(workspacePath) : session?.cwd ?? options.cwd});
            if (closing) return unavailable();
            return result ? json(result) : missing();
          }
          if(method==="POST"&&section==="hooks"&&id==="import"){
            const imported=hookRunner.import(body.hooks).map(publicHook);
            return json({imported,count:imported.length},201);
          }
          if(method==="DELETE"&&!id&&section==="memories"){
            const scope=params.get("scope");
            if(scope!=="workspace"&&scope!=="global"&&scope!=="all")return json({error:"缺少有效范围"},400);
            const path=scope==="workspace"?validateCwdDirectory(params.get("workspacePath")):undefined;
            if(path&&!path.ok)return json({error:"无效工作区"},400);
            return json({ok:true,deleted:memory.clear({scope,workspacePath:path?.cwd})});
          }
          if (method === "DELETE" && id) {
            const ok = section === "memories" ? memory.delete(id) : hookRunner.delete(id);
            return ok ? json({ok}) : missing();
          }
          if (method === "POST" && !id) {
            if (section === "memories" && body.title === undefined) throw new MemoryValidationError("请填写记忆标题");
            return section === "memories" ? json({memory:memory.create(body as unknown as MemoryInput)},201)
              : json({hook:publicHook(hookRunner.create(body))},201);
          }
          if (method === "PUT" && id) {
            if (section === "memories") {
              const updated = memory.update(id,body);
              return updated ? json({memory:updated}) : missing();
            }
            const updated = hookRunner.update(id,body);
            return updated ? json({hook:publicHook(updated)}) : missing();
          }
        }
      } catch (error) {
        if (error instanceof MemoryValidationError || error instanceof HookError) return json({error:error.message},error.status);
        return json({error:redactText(toSafeError(error).message,settings.collectRedactionValues())},500);
      }
      return missing();
    }

    const approval = pathname.match(/^\/api\/approvals\/([^/]+)$/);
    if (method === "POST" && approval) {
      const body = await readObjectBody(req);
      if (closing) return unavailable();
      const allowedKeys = new Set(["approved", "optionId", "decision", "cancelled"]);
      const validDecision =
        body?.decision === undefined ||
        (typeof body.decision === "string" &&
          ["allow_once", "allow_always", "reject_once", "reject_always", "cancelled"].includes(body.decision));
      const validOptionId = body?.optionId === undefined || (typeof body.optionId === "string" && body.optionId.length <= 200);
      const validCancelled = body?.cancelled === undefined || typeof body.cancelled === "boolean";
      if (
        !body ||
        typeof body.approved !== "boolean" ||
        Object.keys(body).some((k) => !allowedKeys.has(k)) ||
        !validDecision ||
        !validOptionId ||
        !validCancelled
      )
        return json({error:"无效的审批结果"},400);
      const id = approval[1];
      const finish = pendingApprovals.get(id);
      if (!finish) return json({error:"审批已结束或不存在"},404);
      finish({
        approved: body.approved,
        optionId: body.optionId as string | undefined,
        decision: body.decision as string | undefined,
        cancelled: body.cancelled as boolean | undefined,
      });
      return json({
        ok: true,
        id,
        approved: body.approved,
        ...(body.optionId ? { optionId: body.optionId } : {}),
        ...(body.decision ? { decision: body.decision } : {}),
      });
    }

    if (method === "GET" && pathname === "/api/acp/registry") {
      if (closing) return unavailable();
      const refresh = url.searchParams.get("refresh") === "1" || url.searchParams.get("refresh") === "true";
      const configuredIds = new Set(settings.acpConfigs().map((p) => p.id));
      const signal = AbortSignal.any([shutdown.signal, req.signal, AbortSignal.timeout(15000)]);
      const registry = await trackTask(
        loadAcpRegistry({
          dataDir,
          refresh,
          allowNetwork: refresh || Boolean(options.acpRegistryUrl),
          registryUrl: options.acpRegistryUrl,
          guardedFetch,
          signal,
          configuredProviderIds: configuredIds,
        }),
      );
      return json(publicData(registry));
    }

    const registryInstall = pathname.match(/^\/api\/acp\/registry\/([^/]+)\/install$/);
    if (method === "POST" && registryInstall) {
      if (closing) return unavailable();
      const body = await readObjectBody(req);
      if (!body) return json({ error: "无效请求" }, 400);
      const decodedAgentId = decodeSessionId(registryInstall[1]);
      if (!decodedAgentId) return json({ error: "无效的 Agent ID" }, 400);
      const agentId = decodedAgentId.toLowerCase();
      const configuredIds = new Set(settings.acpConfigs().map((p) => p.id));
      const registry = await loadAcpRegistry({
        dataDir,
        refresh: false,
        allowNetwork: false,
        registryUrl: options.acpRegistryUrl,
        configuredProviderIds: configuredIds,
        includeBuiltins: true,
      });
      const entry = registry.agents.find((a) => a.id === agentId);
      if (!entry) return json({ error: `未在官方 ACP Registry 中找到 "${agentId}"` }, 404);
      const { providerId, patch } = toAcpProviderPatchFromRegistry(entry.agent);
      const platform = getAcpBinaryPlatform();
      const wantsBinary =
        Boolean(platform && entry.agent.distribution.binary?.[platform]) &&
        (body.mode === "binary" || (!entry.localDetected && entry.preferredDistribution === "binary"));
      let binaryStatus = entry.binaryStatus;
      if (wantsBinary && entry.agent.distribution.binary) {
        try {
          const signal = AbortSignal.any([shutdown.signal, req.signal, AbortSignal.timeout(90_000)]);
          await trackTask(
            installManagedBinary({
              agentId: entry.agent.id,
              version: entry.agent.version,
              binaryDistribution: entry.agent.distribution.binary,
              baseDir: getAcpBinBaseDir(dataDir),
              guardedFetch,
              signal,
            }),
          );
          binaryStatus = getManagedBinaryStatus({
            agentId: entry.agent.id,
            version: entry.agent.version,
            binaryDistribution: entry.agent.distribution.binary,
            baseDir: getAcpBinBaseDir(dataDir),
            platform,
          });
        } catch (error) {
          const msg = redactText(toSafeError(error).message, getRedactionValues());
          return json({ error: `下载托管二进制失败: ${msg}` }, 502);
        }
      }
      const exists = settings.acpConfigs().some((p) => p.id === providerId);
      settings.changeProvider(providerId, patch, exists ? "update" : "create");
      builtin.syncProviders(providerId);
      kernel.emitEvent("settings:updated", { namespaces: ["providers"], updatedAt: Date.now() });
      const providers = settings.listProviders();
      const acpProviders = settings.listAcpProviders();
      const provider = acpProviders.find((p) => p.id === providerId);
      return json({ ok: true, provider, binaryStatus, providers, acpProviders }, exists ? 200 : 201);
    }

    if (method === "POST" && pathname === "/api/acp/cache/clear") {
      if (closing) return unavailable();
      const body = await readObjectBody(req);
      if (!body || Object.keys(body).length) return json({ error: "无效请求" }, 400);
      const cleared = clearAcpCache(dataDir);
      return json({ ok: true, ...cleared });
    }

    const probe = pathname.match(/^\/api\/settings\/providers\/([^/]+)\/(test|models\/fetch)$/);
    if (probe && method === "POST") {
      const body = await readObjectBody(req);
      if (closing) return unavailable();
      if (!body || Object.keys(body).length) return json({ error: "无效请求" }, 400);
      const id = decodeSessionId(probe[1]);
      const api = settings.apiDescriptors().find((p) => p.id === id);
      const acp = settings.acpConfigs().find((p) => p.id === id);
      const test = probe[2] === "test";
      if (!api && !acp) return json({ error: "未知 Provider" }, 404);
      if (acp && !test) return json({ error: "ACP 不支持拉取模型" }, 400);
      const start = Date.now(),
        values = new Set(getRedactionValues());
      const acpLaunch = acp ? resolveAcpLaunch(acp, { dataDir }) : null;
      const acpTimeoutMs = acp
        ? acpLaunch?.isColdFallback || (!acpLaunch && acp.binaryDistribution)
          ? 90000
          : 25000
        : 15000;
      const signal = AbortSignal.any([shutdown.signal, req.signal, AbortSignal.timeout(acpTimeoutMs)]);
      try {
        if (acp) {
          const safe = (v?: string | null) =>
            typeof v === "string" ? redactText(v, [...values, ...getRedactionValues()]) : v;
          if (!acpLaunch && !acp.binaryDistribution) {
            const detail =
              acp.companionDetected && acp.companionCommand
                ? `已检测到本机 \`${acp.companionCommand}\`，但未找到 ACP 适配器 \`${acp.command}\`（且无法通过 npx/bunx 启动）。`
                : `未在本机 PATH 或常见安装目录中找到 \`${acp.command}\`，且未检测到可用的 npx/bunx 兜底。`;
            const hint = acp.installHint ? `请在终端执行: ${acp.installHint}` : "请先安装或在高级设置中指定命令路径。";
            return json({
              ok: false,
              installed: false,
              authenticated: false,
              latencyMs: Date.now() - start,
              resolvedCommand: null,
              launchMode: null,
              launchSource: null,
              companionDetected: acp.companionDetected,
              installHint: acp.installHint,
              loginCommand: acp.loginCommand,
              error: safe(`${detail} ${hint}`),
            });
          }
          let probeInfo: AcpProbeResult | undefined;
          const backend = createAcpBackend({
            ...acp,
            enabled: true,
            dataDir,
            handshakeTimeoutMs: acpTimeoutMs,
            resolveEnv: () => settings.acpEnv(acp),
            ensureManagedBinary: acp.binaryDistribution
              ? async () => {
                  await installManagedBinary({
                    agentId: acp.registryId ?? acp.id,
                    version: acp.registryVersion,
                    binaryDistribution: acp.binaryDistribution!,
                    baseDir: getAcpBinBaseDir(dataDir),
                    guardedFetch,
                    signal,
                  });
                }
              : undefined,
            probe: (info) => (probeInfo = info),
          });
          const handshake = backend.run(
            {
              sessionId: "probe",
              cwd: options.cwd,
              backendId: acp.id,
              signal,
              history: [],
              systemPrompt: "",
              prompt: "",
            },
            () => {},
          );
          await trackTask(handshake);
          signal.throwIfAborted();
          if (closing) return unavailable();
          for (const value of getRedactionValues()) values.add(value);
          const models = (probeInfo?.models ?? []).map((m) => safe(m) as string);
          if (models.length) builtin.setAcpModels(acp.id, models);
          const finalLaunchMode = probeInfo?.launchMode ?? acpLaunch?.launcher ?? null;
          const finalLaunchSource = safe(probeInfo?.launchSource ?? acpLaunch?.source ?? null);
          const finalResolved =
            finalLaunchMode === "local" || finalLaunchMode === "managed-binary" ? finalLaunchSource : null;
          if (probeInfo && !probeInfo.authenticated) {
            const loginGuide = acp.loginCommand
              ? `ACP 运行时已就绪但尚未登录，请在终端执行: ${acp.loginCommand}`
              : `ACP 运行时尚未完成登录认证（${probeInfo.authError ?? "Authentication required"}）`;
            return json({
              ok: false,
              installed: true,
              authenticated: false,
              latencyMs: Date.now() - start,
              protocolVersion: probeInfo.protocolVersion,
              resolvedCommand: finalResolved,
              launchMode: finalLaunchMode,
              launchSource: finalLaunchSource,
              diagnostics: probeInfo.diagnostics,
              agentName: safe(probeInfo.agentName),
              agentVersion: safe(probeInfo.agentVersion),
              loginCommand: acp.loginCommand,
              installHint: acp.installHint,
              error: safe(loginGuide),
            });
          }
          return json({
            ok: true,
            installed: true,
            authenticated: true,
            latencyMs: Date.now() - start,
            protocolVersion: probeInfo?.protocolVersion,
            resolvedCommand: finalResolved,
            launchMode: finalLaunchMode,
            launchSource: finalLaunchSource,
            diagnostics: probeInfo?.diagnostics,
            agentName: safe(probeInfo?.agentName),
            agentVersion: safe(probeInfo?.agentVersion),
            accountLabel: safe(probeInfo?.accountLabel),
            currentModel: safe(probeInfo?.currentModel),
            models,
            loginCommand: acp.loginCommand,
            installHint: acp.installHint,
          });
        }
        const list = await trackTask(
          fetchProviderModels(api!, settings.resolveProviderOverride(api!.id) ?? {}, signal,guardedFetch,values),
        );
        if (closing) return unavailable();
        for (const value of getRedactionValues()) values.add(value);
        return json(
          test
            ? { ok: true, status: 200, latencyMs: Date.now() - start, modelCount: list.length }
            : { models: list.map((m) => redactText(m, values)), fetchedAt: Date.now() },
        );
      } catch (error) {
        if (closing) return unavailable();
        const message = redactText(toSafeError(error).message, [...values, ...getRedactionValues()]).slice(0, 300);
        return json(
          test
            ? {
                ok: false,
                latencyMs: Date.now() - start,
                status: (error as { status?: number }).status,
                error: message,
              }
            : { error: message },
          test ? 200 : 502,
        );
      }
    }

    if (method === "POST" && pathname === "/api/system/open-editor") {
      const body = await readObjectBody(req);
      if(closing)return unavailable();
      if (!body) return json({ error: "请求无效" }, 400);
      let plugin: ReturnType<PluginHost["resolvePluginOpenTarget"]> | undefined;
      if (body.pluginName !== undefined) {
        if (typeof body.pluginName !== "string") return json({ error: "Invalid plugin name" }, 400);
        try {
          plugin = pluginHost.resolvePluginOpenTarget(body.pluginName);
        } catch (error) {
          if (error instanceof PluginHostError) return json({ error: error.message }, error.status);
          throw error;
        }
      }
      const directory = sessionDirectory(plugin ? plugin.dirPath :
        body.sessionId ? store.getSession(String(body.sessionId))?.cwd : (body.cwd ?? options.cwd),
      );
      if (!directory.ok) return json({ error: directory.error }, 400);
      const name = settings.getAgents().externalEditor;
      const editors = new Map([
        [
          "auto",
          Bun.which("code")
            ? "code"
            : process.platform === "darwin"
              ? "open"
              : process.platform === "win32"
                ? "explorer.exe"
                : "xdg-open",
        ],
        ["vscode", "code"],
        ["cursor", "cursor"],
        ["zed", "zed"],
      ]);
      const editor = editors.get(name) ?? name;
      const dry = body.dryRun === true || process.env.VIDECY_NO_OPEN === "1";
      if (redactText(editor, getRedactionValues()) !== editor || (!Bun.which(editor) && (!dry || !editors.has(name))))
        return json({ error: "找不到编辑器" }, 400);
      const target = plugin && !plugin.isDirectory && ["code", "cursor", "zed"].includes(editor)
        ? plugin.filePath : directory.cwd;
      if (!dry) Bun.spawn([editor, target], { stdout: "ignore", stderr: "ignore" }).unref();
      return json({ ok: true, editor, cwd: directory.cwd, target, spawned: !dry });
    }
    const presetRoute = pathname.match(/^\/api\/agents\/presets(?:\/([^/]+))?$/);
    if (presetRoute) {
      const id = presetRoute[1];
      const input = method === "PUT" || (method === "POST" && !id) ? await readObjectBody(req) : {};
      if (closing) return unavailable();
      const list = store.listPresets();
      if (!id && method === "GET") return json({ presets: list.map(publicPreset) });
      if (!input) return json({ error: "无效的预设" }, 400);
      const old = list.find((p) => p.id === id);
      let preset: AgentPreset | undefined;
      if(id==="restore-builtins"&&method==="POST"){
        if(list.filter(p=>!p.builtin).length>98)return json({error:"恢复后将超过 100 个预设"},400);
        store.restoreBuiltins();
      }
      else if (id && !old) return json({ error: "预设不存在" }, 404);
      else if (id && method === "DELETE") store.deletePreset(id);
      else if ((method === "POST" && !id) || (method === "PUT" && id)) {
        const key = id ?? input.id;
        if (
          typeof key !== "string" || redactText(key,getRedactionValues())!==key ||
          !/^[a-z0-9][a-z0-9_-]{0,47}$/.test(key) ||
          (!old &&
            (list.length >= 100 ||
              list.some((p) => p.id === key) ||
              kernel.listPresets().some((p) => p.id === key) ||
              ["plan", "review"].includes(key)))
        )
          return json({ error: "无效或重复的预设 ID" }, 400);
        const fields = ["name", "instructions", "backendId", "model", "role", "description", "goodAt", "reasoningEffort"];
        const values = getRedactionValues();
        for (const [k, v] of Object.entries(input)) {
          if (k === "id" && v === key) continue;
          if(k==="reasoningEffort"&&v===null){input[k]=undefined;continue}
          if (
            ["isolated", "enabled"].includes(k)
              ? typeof v !== "boolean"
              : !fields.includes(k) || typeof v !== "string" || v.includes("\0") || redactText(v, values) !== v
          )
            return json({ error: "无效的预设字段" }, 400);
        }
        preset = {
          enabled: true,
          builtin: false,
          useCount: 0,
          createdAt: Date.now(),
          ...old,
          ...input,
          id: key,
          updatedAt: Date.now(),
        } as AgentPreset;
        if (
          !preset.name?.trim() ||
          !preset.instructions?.trim() ||
          (preset.backendId && !hasBackend(preset.backendId)) ||
          (preset.model && !preset.backendId) ||
          (preset.reasoningEffort !== undefined && !["high", "medium", "low"].includes(preset.reasoningEffort))
        )
          return json({ error: "无效的预设配置" }, 400);
        store.savePreset(preset);
      } else return json({ error: "方法不支持" }, 405);
      for (const refresh of presetListeners) refresh();
      kernel.emitEvent("settings:updated", { namespaces: ["agents"], updatedAt: Date.now() });
      return json(
        { ok: true, preset: preset && publicPreset(preset), presets: store.listPresets().map(publicPreset) },
        preset && !old ? 201 : 200,
      );
    }
    if (pathname === "/api/projects/worktrees/cleanup" && method === "POST") return json(publicData(cleanupTrees()));
    const projectRoute = pathname.match(/^\/api\/projects(?:\/([^/]+)(?:\/(open|move-top))?)?$/);
    if (projectRoute) {
      const body = method === "GET" || method === "DELETE" ? {} : await readObjectBody(req);
      if (closing) return unavailable();
      if (!body) return json({ error: "项目参数无效" }, 400);
      const [, id, action] = projectRoute;
      const projects = store.listProjects();
      if (!id && method === "GET") {
        const q = url.searchParams.get("q")?.toLowerCase() ?? "";
        const worktrees = store.listWorktrees();
        const temporaryWorkspaces = settings.getProjects().showTemporaryProjects
          ? [...new Set(store.listSessions().map((s) => s.cwd))].filter(
              (path) =>
                path.toLowerCase().includes(q) &&
                !projects.some((p) => p.path === path) &&
                !worktrees.some((w) => w.path === path),
            )
          : [];
        return json(
          publicData({
            projects: projects
              .filter((p) => (p.name + " " + p.path).toLowerCase().includes(q))
              .map((p) => {
                const exists = statSync(p.path, { throwIfNoEntry: false })?.isDirectory() === true;
                return { ...p, exists, isGitRepo: exists && git(p.path, "rev-parse", "--show-toplevel").exitCode === 0 };
              }),
            worktrees,
            temporaryWorkspaces,
          }),
        );
      }
      const old = projects.find((p) => p.id === id);
      if (id && !old) return json({ error: "项目不存在" }, 404);
      if (old && action === "open" && method === "POST") {
        const checked = sessionDirectory(old.path);
        if (!checked.ok) return json({ error: checked.error }, 400);
        const spawned = body.dryRun !== true && process.env.VIDECY_NO_OPEN !== "1";
        if (spawned)
          Bun.spawn([
            process.platform === "win32" ? "explorer.exe" : process.platform === "darwin" ? "open" : "xdg-open",
            old.path,
          ]).unref();
        return json({ ok: true, path: old.path, spawned });
      }
      let project: ProjectRecord | undefined;
      if (old && action === "move-top" && method === "POST") store.moveProjectToTop(old.id);
      else if (old && !action && method === "DELETE") store.deleteProject(old.id);
      else if (!action && ((!id && method === "POST") || (old && method === "PUT"))) {
        const checked = sessionDirectory(old?.path ?? body.path);
        if (!checked.ok) return json({ error: checked.error }, 400);
        const path = realpathSync(checked.cwd);
        if (!old && projects.some((p) => p.path === path)) return json({ error: "项目已注册" }, 409);
        const allowed = ["name", "visible", "trusted", "baseBranch", "pinnedRefs", "isDefault", ...(!old ? ["path"] : [])];
        if (Object.keys(body).some((k) => !allowed.includes(k))) return json({ error: "未知的项目参数" }, 400);
        project = {
          id: crypto.randomUUID(),
          isDefault: false,
          name: basename(path),
          visible: true,
          trusted: false,
          sortOrder: 0,
          baseBranch: "",
          pinnedRefs: [],
          createdAt: Date.now(),
          ...old,
          ...body,
          path,
          updatedAt: Date.now(),
        } as ProjectRecord;
        if (
          typeof project.name !== "string" ||
          !project.name.trim() ||
          [project.trusted, project.visible, project.isDefault].some((v) => typeof v !== "boolean") ||
          (project.baseBranch !== "" && !isValidGitRef(project.baseBranch)) ||
          !Array.isArray(project.pinnedRefs) ||
          project.pinnedRefs.some(
            (r) =>
              !r || !["instruction", "file", "skill"].includes(r.kind) || typeof r.value !== "string" || !r.value.trim(),
          ) ||
          JSON.stringify(project) !== JSON.stringify(publicData(project)) ||
          JSON.stringify(project).includes("\\u0000")
        )
          return json({ error: "无效的项目配置或包含密钥" }, 400);
        store.saveProject(project);
      } else return json({ error: "不支持该操作" }, 405);
      kernel.emitEvent("settings:updated", { namespaces: ["projects"], updatedAt: Date.now() });
      return json({ ok: true, project }, old ? 200 : 201);
    }
    if (method === "POST" && pathname === "/api/system/open-log-folder") {
      const body = await readObjectBody(req);
      if (!body || ("dryRun" in body && typeof body.dryRun !== "boolean"))
        return json({ error: "无效操作" }, 400);
      const path = join(dataDir, "logs");
      mkdirSync(path, { recursive: true });
      const spawned = !body.dryRun && process.env.VIDECY_NO_OPEN !== "1";
      if (spawned)
        Bun.spawn(
          [
            process.platform === "win32" ? "explorer.exe" : process.platform === "darwin" ? "open" : "xdg-open",
            path,
          ],
          { stdin: "ignore" },
        ).unref();
      return json({ ok: true, path, spawned });
    }

    const setting = pathname.match(/^\/api\/settings\/(network|system|data|updates|desktop|custom-themes|keybindings|voice|tools|themes|agents|git|projects|webSearch|general|chat|models|memory|channels|personalAgent|imageGen|skills|ui|security|reset|providers|prompts|secrets)(?:\/([^/]+))?$/);
    if (setting && ["PUT", "POST", "DELETE"].includes(method)) {
      const body = await readObjectBody(req);
      if (closing) return unavailable();
      if (!body) return json({ error: "Invalid settings body" }, 400);
      const section = setting[1];
      try {
        const id = setting[2] && decodeURIComponent(setting[2]);
        function updated(data: unknown, status = 200, namespaces = [section]) {
          kernel.emitEvent("settings:updated", { namespaces, updatedAt: Date.now() });
          return json(data, status);
        }
        if(section==="secrets" && id==="migrate" && method==="POST")
          return updated({ok:true,migratedCount:settings.migratePlaintextSecrets(),secretStorage:settings.getSecretStorageStatus()});
        if(section==="custom-themes")return updated(settings.customTheme(method,id,body),method==="POST"?201:200,["customThemes","themes"]);
        if (method === "PUT" && !id && Object.hasOwn(SETTINGS_DEFAULTS, section)) {
          const result=settings.updateNamespace(section,body,["general","chat","models","memory"].includes(section)?globalBackend:hasBackend);
          if(section==="chat"&&"autoArchiveInactiveDays" in body)archiveInactive();
          if(section==="chat"&&Object.keys(body).some(k=>/^(acp|codex)/.test(k)))builtin.syncProviders();
          return updated({ [section]: result });
        }
        if (method === "POST" && !id && section === "reset") {
          const reset = settings.resetSettings(body);
          if(reset.includes("chat"))builtin.syncProviders();
          return updated({ reset, settings: settings.getPublicSnapshot(hasBackend) }, 200, reset);
        }
        if (section === "providers") {
          let target = id;
          if (!target && method === "POST") {
            const { kind = "api", id: raw, ...patch } = body;
            if (typeof raw !== "string" || (kind !== "api" && kind !== "acp") || !raw.startsWith(kind + ":"))
              throw new SettingsError("无效的提供商 ID");
            if (hasBackend(raw)) throw new SettingsError("Provider 已存在", 409);
            target = raw;
            settings.changeProvider(raw, patch, "create");
          } else if (target && method !== "POST")
            settings.changeProvider(target, body, method === "DELETE" ? "delete" : "update");
          else throw new SettingsError("无效操作");
          builtin.syncProviders(target);
          const providers = settings.listProviders(),
            acpProviders = settings.listAcpProviders();
          const provider = [...providers, ...acpProviders].find((p) => p.id === target);
          return updated(
            { provider, providers, acpProviders, ...(method === "DELETE" && { ok: true }) },
            method === "POST" ? 201 : 200,
          );
        }

        if (section === "prompts") {
          if (method === "POST" && !id) {
            const prompt = settings.createPrompt(body as Parameters<SettingsManager["createPrompt"]>[0]);
            return updated({ prompt, prompts: settings.listPrompts() }, 201);
          }
          if (method === "PUT" && id) {
            const prompt = settings.updatePrompt(id, body);
            return updated({ prompt, prompts: settings.listPrompts() });
          }
          if (method === "DELETE" && id) {
            if (!settings.deletePrompt(id)) throw new SettingsError("模板不存在", 404);
            return updated({ ok: true, prompts: settings.listPrompts() });
          }
        }
        if (section === "secrets" && id) {
          if (method === "PUT") {
            if (typeof body.value !== "string" || Object.keys(body).some(k => k !== "value" && k !== "note")) throw new SettingsError("无效的密钥");
            const secret = settings.setSecret(id, body.value, body.note);
            builtin.syncProviders();
            return updated({ secret, secrets: settings.listSecrets() });
          }
          if (method === "DELETE") {
            if (!settings.deleteSecret(id)) throw new SettingsError("密钥不存在", 404);
            builtin.syncProviders();
            return updated({ ok: true, secrets: settings.listSecrets() });
          }
        }
      } catch (error) {
        if (error instanceof SettingsError) return json({ error: error.message }, error.status);
        if (error instanceof URIError) return json({ error: "Invalid setting ID encoding" }, 400);
        throw error;
      }
    }

    if (method === "GET" && pathname === "/api/stats") {
      const range = url.searchParams.get("range") ?? "all";
      if (!["all", "today", "7d", "30d", "week", "month", "year"].includes(range))
        return json({ error: "无效的统计范围" }, 400);
      const prices = new Map(
        settings.listProviders().map((p) => [p.id, new Map(p.models.map((m) => [m.id, m.pricing]))]),
      );
      const stats = store.getDetailedUsageStats(
        { range: range as import("../core/types").UsageRange, model: url.searchParams.get("model") || undefined },
        (id, name) => prices.get(id)?.get(name),
      );
      const values = getRedactionValues();
      for (const row of [...stats.byBackend, ...stats.byModel, ...stats.unpricedModels])
        row.backendId = publicBackendId(row.backendId, values, hasBackend);
      for (const row of [...stats.byModel, ...stats.unpricedModels]) row.model = redactText(row.model, values);
      stats.availableModels = stats.availableModels.map((m) => redactText(m, values));
      if (stats.modelFilter) stats.modelFilter = redactText(stats.modelFilter, values);
      return json(stats);
    }

    const exportMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/export$/);
    if (method === "GET" && exportMatch) {
      const formatValues = url.searchParams.getAll("format");
      if (formatValues.length > 1 || (formatValues.length === 1 && formatValues[0] !== "md" && formatValues[0] !== "json")) {
        return json({ error: "Invalid format" }, 400);
      }
      const format = (formatValues[0] ?? "md") as "md" | "json";
      const values = url.searchParams.getAll("includeTrace");
      if (values.length > 1 || (values.length === 1 && values[0] !== "0" && values[0] !== "1")) {
        return json({error:"Invalid includeTrace"}, 400);
      }
      let sessionId: string;
      try {
        sessionId = decodeURIComponent(exportMatch[1]!);
      } catch (error) {
        if (!(error instanceof URIError)) throw error;
        return json({error:"Invalid session ID encoding"}, 400);
      }
      const record = store.getSession(sessionId);
      if (!record) return json({error:"Session not found"}, 404);
      const secrets = getRedactionValues();
      const session = publicSession(record,secrets);
      const messages = store.listMessages(sessionId).map(m=>redactMessage(m,secrets,hasBackend));
      if (format === "json") {
        const payload = formatSessionExportJson(session, messages, {
          includeTrace: values[0] !== "0",
        });
        return new Response(JSON.stringify(payload, null, 2), {
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Content-Disposition": buildExportDisposition(session, "json"),
            "Cache-Control": "no-store",
          },
        });
      }
      const parent = session.branch && store.getSession(session.branch.parentId);
      const parentTitle = parent ? publicSession(parent,secrets).title : undefined;
      const markdown = formatSessionMarkdown(session, messages, {
        includeTrace: values[0] !== "0", parentTitle,
      });
      return new Response(markdown, {headers:{
        "Content-Type": "text/markdown; charset=utf-8",
        "Content-Disposition": buildExportDisposition(session),
        "Cache-Control": "no-store",
      }});
    }

    const compactMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/compact$/);
    if (method === "POST" && compactMatch) {
      const sessionId = decodeSessionId(compactMatch[1]!);
      if (sessionId === null) return json({ error: "Invalid session ID" }, 400);
      if (runManager.isRunning(sessionId)) return conflict();
      const body = await readObjectBody<CompactSessionOptions>(req);
      if (!body) return json({error:"Invalid JSON"},400);
      const {keepRecent, focus} = body;
      const error = validateCompactOptions({keepRecent, focus});
      if (error) return json({error},400);
      if (closing) return unavailable();
      if (runManager.isRunning(sessionId)) return conflict();
      const session=store.getSession(sessionId);
      if(!session)return json({error:"Session not found"},404);
      const result = await compact(session, {keepRecent, focus},req.signal).catch(error=>{
        if(closing||req.signal.aborted)return null;
        throw error;
      });
      if(!result||closing)return unavailable();
      if (result.kind === "not_found") return json({error:"Session not found"},404);
      if (result.kind === "compacted") await hookRunner.trigger("after_compact",{sessionId,workspacePath:store.getSession(sessionId)!.cwd});
      if (result.kind === "compacted") {
        if (closing) return unavailable();
        return json({compacted:true, stats:result.stats, message:redactMessage(result.message, getRedactionValues())});
      }
      return json({compacted:false, stats:result.stats, reason:result.reason});
    }

    const workers = pathname.match(/^\/api\/sessions\/([^/]+)\/workers(?:\/([^/]+)\/send)?$/);
    const cards = pathname.match(/^\/api\/board\/cards(?:\/([^/]+)(\/dispatch)?)?$/);
    if (workers || cards) {
      try {
        const decode = (raw: string) => {
          const id = decodeSessionId(raw);
          if (!id) throw new OrchestrationError("Invalid ID");
          return id;
        };
        const body = method === "POST" || method === "PUT" || method === "DELETE"
          ? await readObjectBody<object>(req) : {};
        if (closing) return unavailable();
        if (!body) throw new OrchestrationError("Invalid JSON");
        if (workers) {
          const id = decode(workers[1]);
          if (workers[2] && method === "POST") {
            const workerId = decode(workers[2]);
            return json({workerId,run:lead.sendToWorker(id,workerId,body as SpawnWorkerInput)},202);
          }
          if (!workers[2] && method === "GET") return json(lead.listWorkers(id));
          if (!workers[2] && method === "POST") return json(lead.spawnWorker(id,body as SpawnWorkerInput),201);
        } else if (cards?.[1]) {
          const id = decode(cards[1]);
          if (cards[2] && method === "POST") return json(board.dispatchCard(id,body),201);
          if (!cards[2] && method === "PUT") return json({card:board.updateCard(id,body)});
          if (!cards[2] && method === "DELETE") {
            if (Object.keys(body).length) throw new OrchestrationError("删除卡片不接受额外字段");
            board.deleteCard(id);
            return json({ok:true});
          }
        } else {
          if (method === "GET") return json({cards:board.listCards(Object.fromEntries(url.searchParams) as BoardCardListFilter)});
          if (method === "POST") return json({card:board.createCard(body as BoardCardInput)},201);
        }
        return json({error:"Method not allowed"},405);
      } catch (error) {
        const status = error instanceof OrchestrationError ? error.status : 500;
        return json({error:redactText(toSafeError(error).message,getRedactionValues())},status);
      }
    }

    const contextMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/context$/);
    if (method === "GET" && contextMatch) {
      const sessionId = decodeURIComponent(contextMatch[1]!);
      const session = store.getSession(sessionId);
      if (!session) return json({ error: "Session not found" }, 404);
      const presetId = url.searchParams.get("presetId");
      const preset = kernel.listPresets().find(p => p.id === presetId && (!p.backendId || p.backendId === session.backendId));
      const values = getRedactionValues();
      return json(buildSessionContext({keepRecent:settings.getChat().autoCompactKeepRecent,
        sessionId, backendId: session.backendId, messages: store.listMessages(sessionId).map(m=>redactMessage(m,values,hasBackend)),
        inheritedCount: session.branch?.inheritedCount, systemPrompt: preset?.instructions ?? "",
        isolated:Boolean(session.isolated), ...recall(),workspacePath:session.cwd,query:url.searchParams.get("q") ?? undefined,
        redactionValues:values,hasBeforeRunHooks: kernel.hasBeforeRunHooks || hookRunner.hasActiveBeforeRun(session.cwd),
      }));
    }

    const returnAction = pathname.match(/^\/api\/sessions\/([^/]+)\/(read|recap)$/);
    if (method === "POST" && returnAction) {
      const id = decodeURIComponent(returnAction[1]);
      const session = store.getSession(id);
      if (!session) return json({error:"Session not found"},404);
      if (returnAction[2] === "read") {
        const body = await readObjectBody(req);
        if (body?.upToCreatedAt === 0 && body.upToMessageId === undefined) return json({session:publicSession(session)});
        const updated = typeof body?.upToMessageId === "string" && store.markSessionRead(id, body.upToMessageId);
        return updated ? json({session:publicSession(updated)}) : json({error:"无效的已读消息"},400);
      }
      if (!settings.getGeneral().recapOnReturn) return json({enabled:false,recap:null});
      const values = getRedactionValues();
      const recap = store.listMessages(id,8).filter(m=>m.role!=="system").slice(-4)
        .map(m => (m.role==="user"?"任务":"进展")+" · "+redactMessage(m,values,hasBackend).content.slice(0,240)).join("\n");
      return json({enabled:true,recap:recap || null});
    }
    if (method === "GET" && pathname === "/api/sessions") {
      const includeChildren = settings.getUi().showLeadChildrenInUnread;
      const archived = url.searchParams.get("archived") ?? "active";
      if (archived !== "active" && archived !== "archived" && archived !== "all") {
        return json({error: "Invalid archived filter"}, 400);
      }
      const q = url.searchParams.get("q") ?? undefined;
      const group = url.searchParams.get("group") ?? undefined;
      const rawFavorite = url.searchParams.get("favorite");
      const favorite = rawFavorite === "1" || rawFavorite === "true" ? true : undefined;
      const values = getRedactionValues();
      const includeChannel=url.searchParams.get("includeChannel")==="1"||settings.getChannels().showInSidebar;
      return json({archivedCount:store.countArchivedSessions(),sessions: store.listSessions({q, archived, group, favorite, remoteHostId:url.searchParams.get("remoteHostId") ?? undefined}).filter(s=>includeChannel||!s.channelSource).map(s=>publicSession(!includeChildren && (s.parentSessionId || s.workerRole) ? {...s,unread:false} : s,values)),
        groups: store.listGroups(archived).map(group=>redactText(group,values))});
    }

    if (method === "GET" && pathname === "/api/sessions/search") {
      const q = (url.searchParams.get("q") ?? "").trim();
      if (q.length > 200) {
        return json({ error: "Search query too long (max 200 characters)" }, 400);
      }
      const archived = url.searchParams.get("archived") ?? "all";
      if (archived !== "active" && archived !== "archived" && archived !== "all") {
        return json({ error: "Invalid archived filter" }, 400);
      }
      const rawLimit = url.searchParams.get("limit");
      let limit = 20;
      if (rawLimit !== null) {
        if (!/^\d+$/.test(rawLimit) || Number(rawLimit) < 1) {
          return json({ error: "Invalid limit" }, 400);
        }
        limit = Math.min(50, Number(rawLimit));
      }
      if (!q) {
        return json({ query: "", hits: [] });
      }
      const rawCwd = url.searchParams.get("cwd")?.trim();
      const cwd = rawCwd ? resolve(rawCwd) : undefined;
      const values = getRedactionValues();
      return json({ query: redactText(q,values), hits: store.searchSessions({ q, cwd, archived, limit },values) });
    }

    if (method === "POST" && pathname === "/api/sessions") {
      const body = await readObjectBody<SessionUpdatePatch & {useWorktree?:boolean}>(req);
      if (closing) return unavailable();
      if (!body || body.remoteHostId === null || body.remoteCwd === null) return json({error:"Invalid session"}, 400);
      const binding = remoteBinding(body);
      if (binding instanceof Response) return binding;
      if (binding.remoteHostId && body.useWorktree) return json({error:"远程会话不支持本机 Worktree"},400);
      const projects=settings.getProjects();
      if(body.useWorktree!==undefined&&typeof body.useWorktree!=="boolean")return json({error:"无效的 Worktree 选项"},400);
      const directory = sessionDirectory(body.cwd === undefined ? store.listProjects().find(p=>p.isDefault)?.path??(projects.defaultCwd||options.cwd) : body.cwd);
      if (!directory.ok) return json({error: directory.error}, 400);
      if (body.groupName != null && typeof body.groupName !== "string") return json({error:"Invalid groupName"}, 400);
      if ((body.title !== undefined && typeof body.title !== "string") ||
          (body.model !== undefined && typeof body.model !== "string")) return json({error:"Invalid title or model"},400);
      const values = getRedactionValues();
      if ((body.isolated !== undefined && typeof body.isolated !== "boolean") ||
          (body.reasoningEffort !== undefined && (!body.reasoningEffort || !["low","medium","high"].includes(body.reasoningEffort))))
        return json({error:"无效的隔离或推理设置"},400);
      const defaults = settings.resolveNewSessionDefaults(hasBackend, store.latestNonWorkerSession());
      const backendId = body.backendId || (mismatchedHost(defaults.backendId, binding.remoteHostId)
        ? settings.resolveDefaultBackendId(globalBackend) : defaults.backendId);
      if (typeof backendId === "string" && mismatchedHost(backendId, binding.remoteHostId)) return wrongHost();
      const model = body.model ?? (backendId === defaults.backendId ? defaults.model : undefined);
      if (typeof backendId !== "string" || publicBackendId(backendId, values, hasBackend) !== backendId)
        return json({error:"无效的 backendId 或包含密钥"},400);
      let tree: ManagedWorktreeRecord | undefined;
      if (!binding.remoteHostId && (body.useWorktree ?? projects.autoWorktree)) {
        const top = git(directory.cwd, "rev-parse", "--show-toplevel");
        if (top.exitCode === 0) {
          const repoRoot = realpathSync(top.stdout.toString().trim());
          const workspace = store.resolveProjectWorkspace(directory.cwd);
          const project = workspace?.project;
          const policy = settings.getGit();
          const id = crypto.randomUUID();
          const branch = policy.branchPrefix + id;
          const base = project?.baseBranch || policy.defaultBaseBranch;
          const root = projects.worktreesDir || join(dirname(repoRoot), ".videcy-worktrees");
          mkdirSync(root, { recursive: true });
          const path = join(realpathSync(root), id);
          if (
            !isValidGitRef(base) ||
            !isValidGitRef(branch) ||
            git(repoRoot, "worktree", "add", "-b", branch, "--", path, base).exitCode !== 0
          )
            return json({ error: "Worktree 创建失败，请检查基础分支和目录" }, 400);
          tree = {
            repoRoot: workspace?.tree?.repoRoot ?? repoRoot, path, branch, sessionId: null, createdAt: Date.now(),
            projectId: project?.id,
            projectRelativePath: workspace?.tree?.projectRelativePath ??
              (project && isPathInside(repoRoot, project.path) ? relative(repoRoot, project.path) : ""),
          };
          directory.cwd = path;
        } else if (body.useWorktree) return json({ error: "当前目录不是 Git 仓库" }, 400);
      }
      const session = store.createSession({
        ...binding,
        title: body.title && redactText(body.title,values),
        backendId,
        model: model && redactText(model,values),
        reasoningEffort: body.reasoningEffort ?? defaults.reasoningEffort,
        isolated: body.isolated ?? defaults.isolated,
        cwd: directory.cwd,
        groupName: body.groupName ? redactText(body.groupName,values) : undefined,
      });
      if(tree)store.saveWorktree({...tree,sessionId:session.id});
      await hookRunner.trigger("session_created",{sessionId:session.id,workspacePath:session.cwd});
      return json({ session:publicSession(session) }, 201);
    }

    const MAX_IMPORT_BYTES = 5 * 1024 * 1024;
    if (method === "POST" && pathname === "/api/sessions/import") {
      const bodyResult = await readTextWithByteLimit(req, MAX_IMPORT_BYTES);
      if (closing) return unavailable();
      if (!bodyResult.ok) {
        return json({ error: "Import payload too large (max 5 MB)" }, 413);
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(bodyResult.text);
      } catch (error) {
        if (error instanceof SyntaxError) return json({ error: "Invalid JSON payload" }, 400);
        throw error;
      }
      const validated = validateSessionImportPayload(parsed);
      if (!validated.ok) return json({ error: validated.error }, 400);
      let cwd = options.cwd;
      let cwdFallback = false;
      if (validated.data.session.cwd !== undefined) {
        const checked = validateCwdDirectory(validated.data.session.cwd);
        if (checked.ok) {
          cwd = checked.cwd;
        } else {
          cwdFallback = true;
        }
      }
      const result = store.importSession({
        session: { ...validated.data.session, cwd },
        messages: validated.data.messages,
      });
      return json(
        {
          session: publicSession(result.session),
          importedMessages: result.importedMessages,
          cwdFallback,
        },
        201,
      );
    }

    const branchMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/branch$/);
    if (method === "POST" && branchMatch) {
      const parentId = decodeURIComponent(branchMatch[1]!);
      const body = await req.json().catch(() => null);
      if (closing) return unavailable();
      if (runManager.isRunning(parentId)) return conflict();
      if (typeof body?.messageId !== "string" || !body.messageId.trim() ||
          typeof body.backendId !== "string" || !kernel.getBackend(body.backendId)) {
        return json({ error: "需要有效的消息和已注册的后端" }, 400);
      }
      if (mismatchedHost(body.backendId, store.getSession(parentId)?.remoteHostId)) return wrongHost();
      const session = store.branchSession(parentId, body.messageId, body.backendId);
      if (session === "missing") return json({error: "未找到原会话或指定消息"}, 404);
      if (session === "invalid") return json({error: "只能从已完成的回复创建分支"}, 400);
      return json({session:publicSession(session)}, 201);
    }

    const treeMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/branch-tree$/);
    if (method === "GET" && treeMatch) {
      const id = decodeSessionId(treeMatch[1]);
      if (id === null) return json({error:"Invalid session ID"}, 400);
      const values = getRedactionValues();
      const tree = store.getBranchTree(id, values);
      if (!tree) return json({error:"Session not found"}, 404);
      const pending = [tree.root];
      while (pending.length) {
        const node = pending.pop()!;
        const first = values.length && node.title.endsWith("...") ? store.firstUserPrompt(node.id) : undefined;
        node.title = redactSessionTitle(node.title, values, first);
        node.backendId = publicBackendId(node.backendId, values, hasBackend);
        if (node.model) node.model = redactText(node.model, values);
        for (const child of node.children) pending.push(child);
      }
      return json(tree);
    }

    const mergeMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/(merge-preview|merge-back)$/);
    if (mergeMatch && ((method === "GET" && mergeMatch[2] === "merge-preview") ||
        (method === "POST" && mergeMatch[2] === "merge-back"))) {
      const id = decodeSessionId(mergeMatch[1]);
      if (id === null) return json({error:"Invalid session ID"}, 400);
      const body = method === "GET" ? {} : await readObjectBody(req);
      if (closing) return unavailable();
      if (!body) return json({error:"Invalid JSON"}, 400);
      const errors = {
        missing: () => json({error:"Session not found"}, 404),
        root: () => json({error:"当前会话是根会话，没有可合流的父分支"}, 400),
        invalid_parent: () => json({error:"分支父级引用无效"}, 400),
        parent_missing: () => json({error:"父分支会话不存在或已被删除"}, 404),
      };
      const child = store.getSession(id);
      if (!child) return errors.missing();
      if (!child.branch) return errors.root();
      if (child.branch.parentId === id) return errors.invalid_parent();
      const parent = store.getSession(child.branch.parentId);
      if (!parent) return errors.parent_missing();
      if (method === "POST") {
        if (runManager.isRunning(parent.id)) return json({error:"父分支会话正在运行"}, 409);
        if (runManager.isRunning(id)) return conflict();
      }

      const values = getRedactionValues();
      const version = redactionVersion(values);
      const inheritedCount = child.branch.inheritedCount;
      const preview = () => ({
        redactionVersion: version,
        ...extractMergeSource(store.listMessages(id), inheritedCount, values),
      });
      if (method === "GET") return json(preview());
      if (body.expectedRedactionVersion !== undefined && body.expectedRedactionVersion !== version)
        return json({code:"redaction_changed", error:"脱敏配置已变化，已刷新摘要，请重新确认", preview:preview()}, 409);
      let summary: string;
      if (body.summary === undefined) {
        const current = preview();
        if (body.expectedSourceMessageId !== undefined && body.expectedSourceMessageId !== current.sourceMessageId)
          return json({code:"source_changed", error:"子分支回复已变化，请重新提取最近回复后确认"}, 409);
        if (!current.summary) return json({error:"子分支暂无可提取的助手回复，请手动填写合流结论"}, 400);
        summary = current.summary;
      } else {
        if (typeof body.summary !== "string") return json({error:"合流结论必须是字符串"}, 400);
        if (!body.summary.trim()) return json({error:"合流结论不能为空"}, 400);
        if (body.summary.length > MAX_MERGE_SUMMARY_CHARS)
          return json({error:`合流结论不能超过 ${MAX_MERGE_SUMMARY_CHARS} 字符`}, 400);
        summary = redactHistoryText(body.summary, values).trim();
      }
      const source = publicSession(child, values);
      const mergedAt = Date.now();
      const result = store.mergeBackBranch(id, {
        content: formatBranchMergeContent(source, summary),
        meta: {
          kind:"branch_merge", mergedAt, mergedFromSessionId:id, mergedFromTitle:source.title,
          mergedFromBackendId:source.backendId, mergedFromModel:source.model,
        },
      });
      if (typeof result === "string") return errors[result]();
      kernel.emitEvent("settings:updated", {namespaces:["sessions"], updatedAt:mergedAt});
      kernel.emitEvent("agent:report", {sessionId:parent.id});
      return json({parentSession:publicSession(result.parentSession, values),
        message:redactMessage(result.message, values, hasBackend)}, 201);
    }

    const groupsMatch = pathname.match(/^\/api\/sessions\/groups(?:\/([^/]+))?$/);
    if (groupsMatch) {
      const groups = () =>
        store.listGroupStats().map((g) => ({ ...g, name: redactText(g.name, getRedactionValues()) }));
      if (method === "GET" && !groupsMatch[1]) return json({ groups: groups() });
      const name = groupsMatch[1] && decodeSessionId(groupsMatch[1]);
      const valid = (s: unknown): s is string =>
        typeof s === "string" &&
        !!s.trim() &&
        s.length <= 80 &&
        !s.includes("\0") &&
        redactText(s, getRedactionValues()) === s;
      if (!valid(name)) return json({ error: "无效分组" }, 400);
      if (method === "DELETE") return json({ ok: true, cleared: store.clearGroup(name), groups: groups() });
      const next = (await readObjectBody(req))?.newName;
      if (closing) return unavailable();
      if (method !== "PUT" || !valid(next)) return json({ error: "无效分组" }, 400);
      return json({ ok: true, updated: store.renameGroup(name, next.trim()), groups: groups() });
    }
    const suggestions = pathname.match(/^\/api\/sessions\/([^/]+)\/suggestions$/);
    if (method === "POST" && suggestions) {
      const session = store.getSession(decodeSessionId(suggestions[1]) ?? "");
      if (!session) return json({ error: "Session not found" }, 404);
      if (!settings.getChat().quickReplySuggestions) return json({ suggestions: [] });
      const last = store
        .listMessages(session.id)
        .slice(-2)
        .map((m) => m.content)
        .join("\n")
        .slice(-4000);
      if (session.backendId !== "local:harness" && last) {
        const response = await trackTask(
          runUtilityTurn(
            settings.getModels().toolModel,
            session,
            "生成三个简短追问，每行一个，仅输出问题。",
            redactText(last, getRedactionValues()),
            req.signal,
          ),
        ).catch(() => "");
        if (closing) return unavailable();
        const items = redactText(response, getRedactionValues())
          .split("\n")
          .map((s) => s.trim().slice(0, 180))
          .filter(Boolean)
          .slice(0, 3);
        if (items.length >= 2) return json({ source: "model", suggestions: items });
      }
      return json({ source: "heuristic", suggestions: ["能举个例子吗？", "有哪些边界情况？", "总结一下关键步骤"] });
    }
    const sessionMatch = pathname.match(/^\/api\/sessions\/([^/]+)$/);
    if (sessionMatch) {
      const sessionId = decodeURIComponent(sessionMatch[1]!);
      if (method === "PATCH") {
        // Keep rejecting untyped streams early when there is no continuation to cancel.
        const busy = runManager.isRunning(sessionId);
        if (busy && !store.getSession(sessionId)?.keepWorking &&
            !req.headers.get("content-type")?.startsWith("application/json")) return conflict();
        if (!store.getSession(sessionId)) return json({error: "Session not found"}, 404);
        const body = await readObjectBody<SessionUpdatePatch>(req);
        if (closing) return unavailable();
        if ((busy || runManager.isRunning(sessionId)) &&
            !(body?.keepWorking === false && Object.keys(body).length === 1)) return conflict();
        const current = store.getSession(sessionId);
        if (!current) return json({error: "Session not found"}, 404);
        if (!body) return json({error:"Invalid session patch"}, 400);
        const values = getRedactionValues();
        const patch: SessionUpdatePatch = {};
        if (body.remoteHostId !== undefined || body.remoteCwd !== undefined) {
          const binding = remoteBinding(body,current);
          if (binding instanceof Response) return binding;
          patch.remoteHostId = binding.remoteHostId ?? null;
          patch.remoteCwd = body.remoteCwd === null ? null : binding.remoteCwd;
        }
        for (const key of ["isolated","keepWorking"] as const) {
          if (body[key] === undefined) continue;
          if (typeof body[key] !== "boolean") return json({error:"Invalid "+key},400);
          patch[key] = body[key];
        }
        if (body.reasoningEffort !== undefined) {
          if (body.reasoningEffort !== null && !["low","medium","high"].includes(body.reasoningEffort))
            return json({error:"无效的推理强度"},400);
          patch.reasoningEffort = body.reasoningEffort;
        }
        if (body.title !== undefined) {
          if (typeof body.title !== "string" || !body.title.trim()) return json({error:"标题不能为空"}, 400);
          patch.title = redactText(body.title.trim(),values);
        }
        if (body.archived !== undefined) {
          if (typeof body.archived !== "boolean") return json({error:"Invalid archived"}, 400);
          patch.archived = body.archived;
        }
        if (body.pinned !== undefined) {
          if (typeof body.pinned !== "boolean") return json({error:"Invalid pinned"}, 400);
          patch.pinned = body.pinned;
        }
        if (body.favorite !== undefined) {
          if (typeof body.favorite !== "boolean") return json({error:"Invalid favorite"}, 400);
          patch.favorite = body.favorite;
        }
        if (body.groupName !== undefined) {
          if (body.groupName !== null && typeof body.groupName !== "string") return json({error:"Invalid groupName"}, 400);
          patch.groupName = body.groupName && redactText(body.groupName,values);
        }
        if (body.cwd !== undefined) {
          const directory = sessionDirectory(body.cwd);
          if (!directory.ok) return json({error: directory.error}, 400);
          patch.cwd = directory.cwd;
        }
        if (body.backendId !== undefined) {
          if (typeof body.backendId !== "string" || publicBackendId(body.backendId,values,hasBackend) !== body.backendId)
            return json({error:"无效的 backendId 或包含密钥"},400);
          patch.backendId = body.backendId;
        }
        if (body.model !== undefined) {
          if (typeof body.model !== "string") return json({error:"Invalid model"},400);
          patch.model = body.model === "" && parseSshBackendId(patch.backendId ?? current.backendId)
            ? undefined : redactText(body.model,values);
        }
        if (body.remoteHostId === null && body.backendId === undefined && parseSshBackendId(current.backendId)) {
          patch.backendId = settings.resolveDefaultBackendId(globalBackend);
        }
        if (mismatchedHost(patch.backendId ?? current.backendId,
          patch.remoteHostId === undefined ? current.remoteHostId : patch.remoteHostId)) return wrongHost();
        const updated = store.updateSession(sessionId, patch);
        if(updated&&patch.archived&&settings.getProjects().autoCleanWorktrees)cleanupTrees(sessionId);
        if (updated && patch.title !== undefined) versionsForTitle(sessionId).manualTitleVersion++;
        return json({ session: updated && publicSession(updated,values) });
      }
      if (method === "DELETE") {
        if (runManager.isRunning(sessionId)) return conflict();
        const deleted = store.deleteSession(sessionId);
        if (!deleted) return json({ error: "Session not found" }, 404);
        if(settings.getProjects().autoCleanWorktrees)cleanupTrees(sessionId);
        titleVersions.delete(sessionId);
        return json({ ok: true });
      }
    }

    const messagesMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/messages$/);
    if (method === "GET" && messagesMatch) {
      const sessionId = decodeURIComponent(messagesMatch[1]!);
      const session = store.getSession(sessionId);
      if (!session) return json({ error: "Session not found" }, 404);
      const values = getRedactionValues();
      return json({ session:publicSession(session,values), messages:store.listMessages(sessionId).map(m=>redactMessage(m,values,hasBackend)) });
    }

    if (method === "GET" && pathname === "/api/runs") {
      return json({ runs: runManager.listRuns() });
    }

    const sideMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/side-chat$/);
    if (method === "POST" && sideMatch) {
      const id = decodeSessionId(sideMatch[1]!);
      if (id === null) return json({ error: "Invalid session ID" }, 400);
      const body = await readObjectBody(req);
      if (closing) return unavailable();
      const session = store.getSession(id);
      if (!session) return json({error:"Session not found"},404);
      if (!body) return json({error:"Invalid JSON"},400);
      const {prompt, backendId = session.backendId, model, includeContext = true, contextLimit = 8, history = []} = body;
      if (typeof prompt !== "string" || !prompt.trim() || prompt.length > 32000 ||
          typeof backendId !== "string" || (model !== undefined && typeof model !== "string") ||
          typeof includeContext !== "boolean" || typeof contextLimit !== "number" ||
          !Number.isInteger(contextLimit) || contextLimit < 0 || contextLimit > 20 ||
          !Array.isArray(history) || history.length > 20 ||
          history.some(m => !m || !["user","assistant"].includes(m.role) || typeof m.content !== "string")) {
        return json({error:"Invalid Side Chat request"},400);
      }
      const backend = kernel.getBackend(backendId);
      if (!backend) return json({error:"后端已卸载"},400);
      const withContext = includeContext && contextLimit > 0;
      const sessionId = "sidechat:" + session.id;
      // Custom backends may also relay messages or errors containing a configured provider key.
      const values = new Set<string>();
      let sensitive: string[] = [];
      const refreshSecrets = () => {
        for (const value of getRedactionValues()) values.add(value);
        // Keep rotated values for the entire stream, including partial matches already buffered.
        if (values.size !== sensitive.length) sensitive = [...values].sort((a, b) => b.length - a.length);
      };
      refreshSecrets();
      const redact = (text: string) => sensitive.reduce((s, value) => s.replaceAll(value, "[REDACTED]"), text);
      const messages = withContext ? store.listMessages(session.id) : [];
      const snapshot = withContext
        ? contextHistory(backendId,messages).slice(-contextLimit).map(m=>redactMessage(m,sensitive,hasBackend)) : [];
      // An auto-generated title may end in the middle of a key registered after the first turn.
      const first = messages.find(m=>m.role==="user")?.content;
      const title = redactSessionTitle(session.title,sensitive,first);
      const block = withContext && !session.isolated ? resolveSessionSystemPrompt({systemPrompt:"",...recall(),
        workspacePath:session.cwd,query:prompt,redactionValues:sensitive}).block : "";
      const systemPrompt = buildSideChatSystemPrompt(withContext ? title : "Side Chat",snapshot,12000,block);
      const ephemeral = history.map(({role,content}, i): MessageRecord =>
        ({id:String(i), sessionId, role, content:redact(content), createdAt:Date.now()}));
      const abort = new AbortController();
      const stop = () => abort.abort();
      const encoder = new TextEncoder();
      let task: Promise<void>;
      let cancelled = false;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          if (req.signal.aborted) return controller.close();
          req.signal.addEventListener("abort", stop, {once:true});
          const finishStream = () => {
            req.signal.removeEventListener("abort", stop);
            abort.signal.removeEventListener("abort", finishStream);
            if (!cancelled) controller.close();
          };
          abort.signal.addEventListener("abort", finishStream, { once: true });
          const send = (event: UnifiedEvent) => {
            if (!abort.signal.aborted) controller.enqueue(encoder.encode(sseLine(event)));
          };
          const deltas = createDeltaRedactor(values, (type, text) => send({ type, text }));
          const emit = (event: UnifiedEvent) => {
            if (abort.signal.aborted) return;
            refreshSecrets();
            if (event.type === "text_delta" || event.type === "thinking_delta") {
              deltas.write(event.type, event.text);
              return;
            }
            if (event.type === "done") deltas.flush();
            if (!sensitive.length) return send(event);
            // Redact serialized values (including toJSON output) and nested tool argument keys.
            const frame = JSON.stringify(event, function (field, value) {
              if (typeof value === "string") return this === event && field === "type" ? value : redact(value);
              if (typeof value === "number" && values.has(String(value))) return undefined;
              if (value && typeof value === "object" && value !== event && !Array.isArray(value)) {
                return Object.fromEntries(Object.entries(value).map(([key, v]) => [redact(key), v]));
              }
              return value;
            });
            controller.enqueue(encoder.encode("data: " + frame + "\n\n"));
          };
          // Track the actual backend lifetime independently of the client's cancellation deadline.
          task = Promise.resolve().then(async () => {
            if (abort.signal.aborted) return;
            await isolatedSideChat.run(!withContext || !!session.isolated, () => backend.run({
              sessionId, prompt, history:ephemeral, systemPrompt,
              cwd:session.cwd, backendId, model:model ?? (backendId === session.backendId ? session.model : undefined),
              signal:abort.signal,
            }, emit));
          }).catch(error => {
            if (abort.signal.aborted) return;
            refreshSecrets();
            deltas.flush();
            emit({type:"error", message:toSafeError(error).message});
            emit({type:"done", finishReason:"error"});
          }).finally(() => {
            sideChatTasks.delete(task);
            if (abort.signal.aborted) return;
            refreshSecrets();
            deltas.flush();
            finishStream();
          });
          // ACP first requests session/cancel (1500ms) before terminating the process group.
          sideChatTasks.set(task, { sessionId:session.id,abort, shutdownMs: backend.kind === "acp" ? 3000 : 1000 });
        },
        cancel() {
          cancelled = true;
          stop();
          return waitForSideChat(task, 1000);
        },
      });
      return new Response(stream, {headers:{
        "Content-Type":"text/event-stream; charset=utf-8", "Cache-Control":"no-cache",
        "X-Videcy-Side-Chat-Context-Count":String(snapshot.length),
      }});
    }

    const runMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/(run|stream|cancel)$/);
    if (runMatch) {
      const sessionId = decodeURIComponent(runMatch[1]!);
      const action = runMatch[2];
      const missing = () => json({ error: "Session not found" }, 404);
      let body;
      if (method === "POST" && (action === "run" || action === "cancel")) {
        const result = action === "run" ? await readTextWithByteLimit(req, MAX_RUN_BODY_BYTES)
          : {ok:true as const,text:await req.text()};
        if (closing) return unavailable();
        if (!result.ok) return json({error:"Run payload too large (max 12 MiB)"},413);
        try {
          body = result.text ? JSON.parse(result.text) : {};
          if (action === "run" && (!body || typeof body !== "object" || Array.isArray(body)))
            return json({error:"Invalid run options"},400);
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
          return json({ error: "Invalid JSON" }, 400);
        }
      }
      if (method === "POST" && action === "cancel") {
        if (!body || typeof body !== "object" || Array.isArray(body) ||
            (body.clearQueue !== undefined && typeof body.clearQueue !== "boolean")) {
          return json({ error: "Invalid cancel options" }, 400);
        }
        const result = runManager.cancel(sessionId, body);
        if (result.kind === "not_found") return missing();
        const { cancelled, runId, clearedQueueCount } = result;
        return json({ ok: true, cancelled, runId, clearedQueueCount });
      }
      if ((method === "POST" && action === "run") || (method === "GET" && action === "stream")) {
        const result = action === "stream"
          ? runManager.subscribe(sessionId, req.signal)
          : runManager.submit({ ...body, sessionId }, req.signal);
        switch (result.kind) {
          case "not_found": return missing();
          case "idle": return new Response(null, { status: 204 });
          case "error": return json({ error: result.error }, result.status);
          case "steered": return json({ steered:true, queued:true, item:result.item, queue:redactQueue(result.queue,getRedactionValues(),hasBackend), cancelledRunId:result.cancelledRunId }, 202);
          case "queued": return json({ queued: true, item: result.item, queue: redactQueue(result.queue,getRedactionValues(),hasBackend) }, 202);
          case "stream":
            return new Response(result.stream, { headers: {
              "Content-Type": "text/event-stream; charset=utf-8",
              "Cache-Control": "no-cache",
              Connection: "keep-alive",
              "X-Videcy-Run-Id": result.runId,
            } });
        }
      }
    }

    const queueMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/queue\/([^/]+)$/);
    if (method === "DELETE" && queueMatch) {
      const result = runManager.removeQueued(decodeURIComponent(queueMatch[1]!), decodeURIComponent(queueMatch[2]!));
      if (result.kind === "not_found") return json({ error: result.error }, 404);
      return json({ ok: true, removedId: result.removedId, queue: redactQueue(result.queue,getRedactionValues(),hasBackend) });
    }

    if (method === "GET" && pathname === "/api/plugins") {
      const files = await pluginHost.listPluginFiles();
      const configs=pluginHost.listPluginConfigs();
      const mcp="user:mcp-client";
      return json({
        appVersion: pkg.version,
        hooks: kernel.listPluginHooks(),
        plugins: await Promise.all(kernel.listPlugins().map(async p => {
          const filename = p.filePath && basename(p.filePath);
          const builtin = !!filename && isBuiltinPluginFile(filename);
          const sourceType = p.name.startsWith("core:") ? "core" : builtin ? "builtin" :
            filename === "manifest.json" ? "user-directory" : "user-file";
          const official = sourceType === "core" || builtin;
          const directory = sourceType === "user-directory" && p.filePath ? dirname(p.filePath) : undefined;
          return {
            ...p, sourceType, protected: builtin || (!!directory && dirname(directory) !== pluginHost.userPluginsDir),
            version: p.version ?? (official ? pkg.version : undefined),
            author: p.author ?? (official ? "Videcy" : undefined),
            filename: directory ? undefined : filename,
            directorySlug: directory && basename(directory),
            hasReadme: await pluginHost.hasPluginReadme(p.name),
          };
        })),
        configs:publicData(configs[mcp]?{...configs,[mcp]:mcpConfig(configs[mcp])}:configs),
        presets: kernel.listPresets().map((p) => ({
          ...publicPreset(p),
          pluginName: kernel.getCapabilityOwner("preset", p.id),
        })),
        files,
        commands: kernel.listCommands().map((c) => ({
          name: c.name,
          description: c.description,
          pluginName: kernel.getCapabilityOwner("command", c.name),
        })),
        widgets: kernel.listWidgets().map((w) => ({
          id: w.id,
          title: w.title,
          slot: w.slot,
          pluginName: kernel.getCapabilityOwner("widget", w.id),
        })),
        routes: kernel.listRoutes(),
        tools: kernel.listTools(),
      });
    }

    if (method === "GET" && pathname === "/api/tools") {
      return json({ tools: kernel.listTools() });
    }

    if (method === "POST" && pathname === "/api/plugins/verify") {
      const body = await readObjectBody<{ filename?: unknown; source?: unknown; config?: unknown }>(req);
      if (closing) return unavailable();
      if (!body || typeof body.filename !== "string" || typeof body.source !== "string") {
        return json({ error: "Expected string filename and source" }, 400);
      }
      try {
        const result = await pluginHost.verifyPluginSource(body.filename, body.source, {config: body.config});
        if (closing) return unavailable();
        return json(result, 200);
      } catch (error) {
        if (error instanceof PluginHostError) return json({ error: error.message }, error.status);
        throw error;
      }
    }

    const readme = method === "GET" && pathname.match(/^\/api\/plugins\/([^/]+)\/readme$/);
    const reload = method === "POST" && pathname.match(/^\/api\/plugins\/([^/]+)\/reload$/);
    const removeDir = method === "DELETE" && pathname.match(/^\/api\/plugins\/dir\/([^/]+)$/);
    if (readme || reload || removeDir) {
      if (closing) return unavailable();
      try {
        if (readme) return json(await pluginHost.readPluginReadme(decodeURIComponent(readme[1])));
        if (reload) {
          const status = await pluginHost.reloadPlugin(decodeURIComponent(reload[1]));
          if (closing) return unavailable();
          return json({ status }, status.status === "error" ? 422 : 200);
        }
        if (removeDir) {
          await pluginHost.deleteDirectoryPlugin(decodeURIComponent(removeDir[1]));
          return json({ ok: true });
        }
      } catch (error) {
        if (error instanceof PluginHostError) return json({ error: error.message }, error.status);
        if (error instanceof URIError) return json({ error: "Invalid plugin name" }, 400);
        throw error;
      }
    }

    const pluginSetting = pathname.match(/^\/api\/plugins\/([^/]+)\/(enabled|config)$/);
    if (method === "PUT" && pluginSetting) {
      const name = decodeURIComponent(pluginSetting[1]!);
      const body = await readObjectBody(req);
      if (closing) return unavailable();
      if (!body || name.startsWith("core:")) return json({ error: "Invalid plugin update" }, 400);
      try {
        if (pluginSetting[2] === "enabled") {
          if (typeof body.enabled !== "boolean") return json({ error: "Expected boolean enabled" }, 400);
          const status = await pluginHost.setPluginEnabled(name, body.enabled);
          if (closing) return unavailable();
          return json({ status }, status.status === "error" ? 422 : 200);
        }
        if(name==="user:plugin-forge"&&(body.config as {allowOverwriteBuiltin?:unknown})?.allowOverwriteBuiltin===true)
          return json({error:"内置插件已保护"},403);
        const mcp=name==="user:mcp-client";
        const config=mcp?mcpConfig(body.config,pluginHost.getPluginConfig(name)):body.config;
        const status = await pluginHost.setPluginConfig(name,config);
        if (closing) return unavailable();
        return json({ name, config:publicData(mcp?mcpConfig(config):config), status }, status.status === "error" ? 422 : 200);
      } catch (error) {
        if (error instanceof PluginHostError) return json({ error: error.message }, error.status);
        throw error;
      }
    }

    const pluginFileMatch = pathname.match(/^\/api\/plugins\/file\/([^/]+)$/);
    if (pluginFileMatch) {
      const filename = decodeURIComponent(pluginFileMatch[1]!);
      if(method!=="GET"&&isBuiltinPluginFile(filename))return json({error:"内置插件已保护"},403);
      if (method === "GET") {
        try {
          const file = await pluginHost.readPluginSource(filename);
          return json(file);
        } catch {
          return json({ error: `Plugin file "${filename}" not found` }, 404);
        }
      }
      if (method === "PUT") {
        const body = (await req.json().catch(() => ({}))) as {
          source?: string;
          rollbackOnError?: boolean;
        };
        if (closing) return unavailable();
        if (typeof body.source !== "string") {
          return json({ error: "Field `source` (string) is required" }, 400);
        }
        try {
          const result = await pluginHost.saveAndReloadPlugin(filename, body.source, {
            rollbackOnError: body.rollbackOnError ?? false,
          });
          if (closing) return unavailable();
          return json(result, result.rolledBack || result.status.status === "error" ? 422 : 200);
        } catch (err) {
          if (closing) return unavailable();
          return json({ error: err instanceof Error ? err.message : String(err) }, 400);
        }
      }
      if (method === "DELETE") {
        try {
          await pluginHost.deletePlugin(filename);
          return json({ ok: true });
        } catch (error) {
          if (closing) return unavailable();
          throw error;
        }
      }
    }

    const commandMatch = pathname.match(/^\/api\/commands\/([^/]+)$/);
    if (method === "POST" && commandMatch) {
      const body = await readObjectBody(req);
      if (closing) return unavailable();
      if (!body || (body.args !== undefined && typeof body.args !== "string") ||
        (body.sessionId !== undefined && typeof body.sessionId !== "string")) {
        return json({ error: "Expected command object with optional string args and sessionId" }, 400);
      }
      const name = decodeURIComponent(commandMatch[1]!);
      const cmd = kernel.listCommands().find(c => c.name === name);
      if (!cmd) return json({ error: "Command not found" }, 404);
      const session = typeof body.sessionId === "string" ? store.getSession(body.sessionId) : undefined;
      if (body.sessionId !== undefined && !session) return json({ error: "Session not found" }, 404);
      let cwd = session?.cwd ?? options.cwd;
      if (body.cwd !== undefined) {
        const directory = sessionDirectory(body.cwd);
        if (!directory.ok) return json({ error: directory.error }, 400);
        cwd = directory.cwd;
      }
      try {
        const output = await cmd.run(body.args ?? "", { sessionId: session?.id ?? "", cwd, kernel });
        return json({ command: name, output });
      } catch (error) {
        const status = error && typeof error === "object" && "status" in error ? error.status : undefined;
        return json({ error: redactText(toSafeError(error).message,getRedactionValues()) },
          typeof status === "number" && Number.isInteger(status) && status >= 400 && status <= 599 ? status : 500);
      }
    }

    if (method === "GET" && pathname === "/api/widgets") {
      const sessionId = url.searchParams.get("sessionId") ?? undefined;
      const cwd = url.searchParams.get("cwd") || options.cwd;
      const rendered = [];
      for (const widget of kernel.listWidgets()) {
        try {
          const payload = await widget.render({ cwd, sessionId });
          rendered.push({
            id: widget.id,
            title: widget.title,
            slot: widget.slot,
            payload,
          });
        } catch (err) {
          rendered.push({
            id: widget.id,
            title: widget.title,
            slot: widget.slot,
            payload: {
              badge: "ERROR",
              markdown: err instanceof Error ? err.message : String(err),
            },
          });
        }
      }
      return json({ widgets: rendered });
    }

    if (method === "GET" && pathname === "/api/events") {
      const desktop=url.searchParams.get("desktop")==="1";
      const streams=desktop?desktopStreams:eventStreams;
      const encoder = new TextEncoder();
      let cleanup: () => void;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const push = (event: string, payload: unknown) => {
            if(desktop){
              if(event==="run:start"||event==="run:end")payload={runId:(payload as {runId:string}).runId};
              else if(event!=="settings:updated"&&event!=="connected")return;
            }
            controller.enqueue(encoder.encode(sseLine({ event, payload, ts: Date.now() })));
          };
          const offs = readOnly ? [] : [
            kernel.on("tool:approval_requested", p => push("tool:approval_requested", p)),
            kernel.on("agent:report", p => push("agent:report",p)),
            kernel.on("agent:approval_updated", p => push("agent:approval_updated",p)),
            kernel.on("tool:approval_resolved", p => push("tool:approval_resolved", p)),
            kernel.on("settings:updated", p => push("settings:updated", p)),
            kernel.on("plugin:disabled", (p) => push("plugin:disabled", p)),
            kernel.on("plugin:loaded", (p) => push("plugin:loaded", p)),
            kernel.on("plugin:unloaded", (p) => push("plugin:unloaded", p)),
            kernel.on("plugin:error", (p) => push("plugin:error", p)),
            runManager.on("run:start", (p) => push("run:start", p)),
            runManager.on("run:progress", (p) => push("run:progress", p)),
            runManager.on("run:end", (p) => push("run:end", p)),
            runManager.on("queue:updated", (p) => push("queue:updated", {...p,queue:redactQueue(p.queue,getRedactionValues(),hasBackend)})),
          ];
          const heartbeat = setInterval(() => controller.enqueue(encoder.encode(": ping\n\n")), 15000);
          const close = () => {
            cleanup();
            controller.close();
          };
          cleanup = () => {
            streams.delete(close);
            if (!eventStreams.size) for (const finish of pendingApprovals.values()) finish({ approved: false, cancelled: true });
            req.signal.removeEventListener("abort", close);
            clearInterval(heartbeat);
            for (const off of offs) off();
          };
          if (req.signal.aborted) return close();
          streams.add(close);
          req.signal.addEventListener("abort", close, { once: true });
          push("connected", desktop?{runIds:runManager.listRuns().flatMap(r=>r.activeRun?[r.activeRun.runId]:[])}:{ok:true});
        },
        cancel() { cleanup(); },
      });
      return new Response(stream, {
        headers: {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        },
      });
    }

    if (pathname.startsWith("/api/ext/")) {
      let decodedPathname: string;
      try {
        const decodedSegments = pathname.split("/").map((seg) => decodeURIComponent(seg));
        if (decodedSegments.some((seg) => seg.includes("/") || seg.includes("\\") || seg.includes("\0"))) {
          return json({ error: "Invalid route encoding" }, 400);
        }
        decodedPathname = decodedSegments.join("/");
      } catch (error) {
        if (!(error instanceof URIError)) throw error;
        return json({ error: "Invalid route encoding" }, 400);
      }
      const match = kernel.matchRoute(method, decodedPathname);
      if (match.kind === "method_not_allowed") {
        return new Response(
          JSON.stringify({ error: `Method ${method} not allowed for ${decodedPathname}` }),
          {
            status: 405,
            headers: {
              "Content-Type": "application/json; charset=utf-8",
              "Cache-Control": "no-store",
              Allow: match.allowedMethods.join(", "),
            },
          },
        );
      }
      if (match.kind === "ok") {
        try {
          const res = await match.route.handler({
            req,
            url,
            cwd: options.cwd,
            resolveSessionCwd: (sessionId) => {
              const session = store.getSession(sessionId);
              if (session?.remoteHostId && ["workspace-artifacts","workspace-runner"].includes(match.route.pluginName)) return undefined;
              return session?.cwd;
            },
            kernel,
          });
          if (!(res instanceof Response)) {
            return json({ error: `Plugin route "${match.route.fullPath}" did not return a Response` }, 500);
          }
          return res;
        } catch (err) {
          return json({ error: toSafeError(err).message }, 500);
        }
      }
    }

    return json({ error: `Unknown API route: ${method} ${pathname}` }, 404);
  }

  async function serveStatic(pathname: string): Promise<Response> {
    if (!staticDir || !existsSync(staticDir)) {
      return new Response(
        "Videcy API is running. Run `bun run build` or `bun run dev:web` to load the Web UI.",
        { status: 200, headers: { "Content-Type": "text/plain; charset=utf-8" } },
      );
    }

    const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    let target = resolve(staticDir, rel);
    if (!isPathInside(staticDir, target) || !existsSync(target) || !statSync(target).isFile()) {
      target = join(staticDir, "index.html");
    }
    const file = Bun.file(target);
    const mime = MIME_TYPES[extname(target)] || "application/octet-stream";
    return new Response(file, { headers: { "Content-Type": mime } });
  }

  return {
    kernel,
    runManager,
    pluginHost,
    store,
    bindHost,
    remoteAccessActive,
    async fetch(req, client): Promise<Response> {
      const url = new URL(req.url);
      if (url.pathname.startsWith("/api/")) {
        const clientIp = typeof client === "string" ? client : client?.requestIP?.(req)?.address;
        try { return await handleApi(req, url, clientIp); }
        catch(e) {
          if (e instanceof SettingsError) return json({error:e.message},e.status);
          throw e;
        }
      }
      return serveStatic(url.pathname);
    },
    async close(): Promise<void> {
      clearInterval(archiveTimer);
      clearInterval(updateTimer);
      closing = true;
      const idleClosed = builtin.closePool();
      shutdown.abort();
      const mcpClosed = kernel.getService<import("../../plugins/mcp-client").McpService>("mcp")?.close?.();
      for (const finish of pendingApprovals.values()) finish({ approved: false, cancelled: true });
      const draining = [];
      for (const [task, { abort, shutdownMs }] of sideChatTasks) {
        abort.abort();
        draining.push(waitForSideChat(task, shutdownMs));
      }
      await Promise.all([idleClosed, mcpClosed, pluginHost.stopWatch(), runManager.close(), hookRunner.close(), ...draining]);
      await Promise.allSettled([...bgTasks]);
      disconnectDevices();
      for (const close of eventStreams) close();
      for (const close of desktopStreams) close();
      await kernel.disposeAll();
      store.close();
    },
  };
}
