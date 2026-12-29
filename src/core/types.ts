export type UnifiedEvent =
  | { type: "source"; backendId: string; model?: string }
  | { type: "status"; message: string; remainingRounds?: number }
  | { type: "thinking_delta"; text: string }
  | { type: "text_delta"; text: string }
  | { type: "tool_call"; id: string; name: string; input: unknown }
  | { type: "tool_result"; id: string; name: string; output: string; isError?: boolean }
  | ({ type: "usage" } & UsageInfo)
  | { type: "error"; message: string }
  | { type: "done"; finishReason?: string };

export interface ToolCallTrace {
  id: string;
  name: string;
  input: unknown;
  output?: string;
  isError?: boolean;
  status: "running" | "ok" | "error";
}

export interface UsageInfo {
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  cacheWriteTokens?: number;
  costUsd?: number;
  contextTokens?: number;
  contextWindow?: number;
}

export type UsageRange = "today" | "7d" | "30d" | "week" | "month" | "year" | "all";
export interface UsageStatsFilter {
  range?: UsageRange;
  model?: string;
  nowMs?: number;
}
export interface ModelUsageStats extends Omit<BackendUsageStats, "backendId"> {
  backendId: string;
  model: string;
  priced: boolean;
}
export interface DailyUsageBucket {
  date: string;
  replies: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  costUsd: number;
}
export interface DetailedUsageStats extends UsageStatsSummary {
  range: UsageRange;
  modelFilter: string | null;
  availableModels: string[];
  cacheHitRate: number;
  byModel: ModelUsageStats[];
  daily: DailyUsageBucket[];
  unpricedModels: Array<{ backendId: string; model: string }>;
}


export type ImageAttachmentMimeType = "image/png" | "image/jpeg" | "image/webp" | "image/gif";

export interface ImageAttachmentMeta {
  id: string;
  name: string;
  mimeType: ImageAttachmentMimeType;
  size: number;
}

export interface ImageAttachment extends ImageAttachmentMeta {
  dataUrl: string;
}

export interface MessageTraceMeta {
  attachments?: ImageAttachment[];
  thinking?: string;
  toolCalls?: ToolCallTrace[];
  usage?: UsageInfo;
  durationMs?: number;
}

export interface BackendUsageStats {
  backendId: string;
  replies: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  costUsd: number;
  avgDurationMs: number;
}

export interface UsageStatsSummary {
  totals: Omit<BackendUsageStats, "backendId">;
  byBackend: BackendUsageStats[];
}

export interface CompactionMeta {
  version: 1;
  coveredCount: number;
  totalCoveredMessages: number;
  keptRecentCount: number;
  coveredUntilMessageId: string;
  excludedMessageIds?: string[];
  focus?: string;
  beforeTokens: number;
  afterTokens: number;
  summaryTokens: number;
  createdAt: number;
}

export interface SessionCompactionInfo {
  compacted: boolean;
  summaryMessageId?: string;
  coveredCount: number;
  keptRecentCount: number;
  savedTokens: number;
  compactedAt?: number;
  focus?: string;
  canCompact: boolean;
  compactableCount: number;
}

export interface CompactSessionOptions {
  keepRecent?: number;
  focus?: string;
  excludeMessageIds?: readonly string[];
}

export interface CompactSessionStats {
  coveredCount: number;
  totalCoveredMessages: number;
  keptCount: number;
  beforeMessages: number;
  afterMessages: number;
  beforeTokens: number;
  afterTokens: number;
  savedTokens: number;
}

export type CompactSessionServiceResult =
  | { ok: true; compacted: true; message: MessageRecord; stats: CompactSessionStats }
  | { ok: true; compacted: false; reason: string; stats: CompactSessionStats }
  | { ok: false; status: 400 | 404 | 409; error: string };

export interface ContextMessageItem {
  isCompaction?: boolean;
  isCompacted?: boolean;
  id: string;
  role: MessageRecord["role"];
  backendId?: string;
  preview: string;
  chars: number;
  estimatedTokens: number;
  included: boolean;
}

export interface SessionContextSnapshot {
  memories?: { count: number; chars: number; estimatedTokens: number; items: Array<Pick<MemoryRecord, "id" | "title" | "scope" | "pinned">> };
  compaction: SessionCompactionInfo;
  sessionId: string;
  backendId: string;
  systemPromptChars: number;
  systemPromptEstimatedTokens: number;
  hasBeforeRunHooks: boolean;
  messages: ContextMessageItem[];
  estimatedTokens: number;
  sessionTotals: UsageStatsSummary["totals"];
  lastContextAnchor: {
    messageId: string;
    backendId?: string;
    contextTokens: number;
    contextWindow?: number;
    isFallbackInputTokens: boolean;
    deltaEstimatedTokensSinceAnchor: number;
    projectedContextTokens: number;
  } | null;
}

export interface MessageRecord {
  id: string;
  sessionId: string;
  role: "user" | "assistant" | "system";
  content: string;
  backendId?: string;
  model?: string;
  createdAt: number;
  meta?: Record<string, unknown> & MessageTraceMeta;
}

export interface BranchOrigin {
  parentId: string;
  messageId: string;
  inheritedCount: number;
}

export function isCompletedReply(message: MessageRecord): boolean {
  return message.role === "assistant" && !!message.content.trim() && !message.meta?.error &&
    !["aborted", "error"].includes(String(message.meta?.finishReason));
}

export type SessionArchiveFilter = "active" | "archived" | "all";

export interface SessionListFilter {
  q?: string;
  archived?: SessionArchiveFilter;
  group?: string;
  favorite?: boolean;
}

export interface SessionSearchOptions {
  q: string;
  cwd?: string;
  archived?: SessionArchiveFilter;
  limit?: number;
}

export interface SessionSearchHit {
  sessionId: string;
  sessionTitle: string;
  backendId: string;
  cwd: string;
  groupName?: string;
  archivedAt?: number;
  matchKind: "message" | "title";
  messageId?: string;
  role?: MessageRecord["role"];
  snippet: string;
  matchedAt: number;
}

export type ReasoningEffort = "low" | "medium" | "high";

export interface SessionUpdatePatch {
  reasoningEffort?: ReasoningEffort | null;
  keepWorking?: boolean;
  isolated?: boolean;
  title?: string;
  backendId?: string;
  model?: string;
  cwd?: string;
  archived?: boolean;
  groupName?: string | null;
  pinned?: boolean;
  favorite?: boolean;
}

export interface SessionRecord {
  reasoningEffort?: ReasoningEffort;
  keepWorking?: boolean;
  parentSessionId?: string;
  workerRole?: string;
  isolated?: boolean;
  archivedAt?: number;
  pinnedAt?: number;
  favorite?: boolean;
  groupName?: string;
  branch?: BranchOrigin;
  id: string;
  title: string;
  backendId: string;
  model?: string;
  cwd: string;
  createdAt: number;
  updatedAt: number;
}

export type WorkerRunState = "running" | "queued" | "idle" | "error";

export interface WorkerSummary {
  session: SessionRecord;
  status: WorkerRunState;
  activeRun: ActiveRunSummary | null;
  queueLength: number;
  messageCount: number;
  lastAssistantPreview?: string;
  lastError?: string;
}

export interface SpawnWorkerInput {
  prompt: string;
  title?: string;
  role?: string;
  backendId?: string;
  model?: string;
  presetId?: string;
  cwd?: string;
  isolated?: boolean;
}

export type WorkerRunDispatch =
  | { kind: "started"; runId: string }
  | { kind: "queued"; item: QueuedTurn; queueLength: number }
  | { kind: "steered"; item: QueuedTurn; queueLength: number; cancelledRunId: string | null };

export interface SpawnWorkerResult {
  worker: SessionRecord;
  run: Extract<WorkerRunDispatch, { kind: "started" | "queued" }>;
}

export interface WorkerReadResult {
  worker: SessionRecord;
  status: WorkerRunState;
  activeRun: ActiveRunSummary | null;
  queueLength: number;
  messages: Array<Omit<MessageRecord, "meta"> & {
    meta?: Record<string, unknown> & Omit<MessageTraceMeta, "attachments"> & {
      attachments?: Array<ImageAttachmentMeta & { type: "image" }>;
    };
  }>;
  latestReply?: string;
}

export interface LeadService {
  readonly maxWorkersPerLead: number;
  listWorkers(leadSessionId: string): { leadSessionId: string; maxWorkers: number; canSpawn: boolean; workers: WorkerSummary[] };
  spawnWorker(leadSessionId: string, input: SpawnWorkerInput): SpawnWorkerResult;
  sendToWorker(leadSessionId: string, workerId: string,
    input: { prompt: string; backendId?: string; model?: string; presetId?: string; steer?: boolean }): WorkerRunDispatch;
  readWorker(leadSessionId: string, workerId: string, options?: { limit?: number }): WorkerReadResult;
}

export type BoardCardStatus = "todo" | "in_progress" | "review" | "done";
export type BoardCardPriority = "low" | "medium" | "high";

export interface BoardCardRecord {
  id: string;
  title: string;
  description: string;
  status: BoardCardStatus;
  priority: BoardCardPriority;
  workspacePath: string;
  sessionId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface BoardCardInput {
  title: string;
  description?: string;
  status?: BoardCardStatus;
  priority?: BoardCardPriority;
  workspacePath?: string;
  sessionId?: string | null;
}

export type BoardCardPatch = Partial<BoardCardInput>;

export interface BoardCardListFilter {
  status?: BoardCardStatus;
  workspacePath?: string;
}

export interface BoardCardDispatchInput {
  leadSessionId?: string;
  role?: string;
  isolated?: boolean;
  backendId?: string;
  model?: string;
  presetId?: string;
  prompt?: string;
}

export interface BoardCardDispatchResult {
  card: BoardCardRecord;
  session: SessionRecord;
  run: SpawnWorkerResult["run"];
}



export interface RunRequest {
  scheduled?: boolean;
  allowedMcpServers?: string[];
  reasoningEffort?: ReasoningEffort;
  attachments?: ImageAttachment[];
  presetId?: string;
  branch?: BranchOrigin;
  sessionId: string;
  prompt: string;
  history: MessageRecord[];
  systemPrompt: string;
  cwd: string;
  backendId: string;
  model?: string;
  signal: AbortSignal;
}

export interface RunHookContext {
  request: RunRequest;
  shortCircuitResponse?: string;
  metadata: Record<string, unknown>;
}

export interface AfterRunContext extends MessageTraceMeta {
  request: RunRequest;
  assistantText: string;
  durationMs: number;
  error?: string;
  metadata: Record<string, unknown>;
}

export interface AgentBackend {
  id: string;
  name: string;
  kind: "cli" | "api" | "local" | "acp";
  description: string;
  defaultModel?: string;
  models?: string[];
  available(): Promise<boolean> | boolean;
  run(req: RunRequest, emit: (event: UnifiedEvent) => void): Promise<void>;
}

export interface WidgetAction {
  label: string;
  command: string;
  args?: string;
}

export interface WidgetPayload {
  actions?: WidgetAction[];
  markdown?: string;
  kv?: Array<{ label: string; value: string }>;
  badge?: string;
}

export interface PluginWidget {
  id: string;
  title: string;
  slot: "sidebar" | "header" | "inspector" | "composer";
  render(ctx: { cwd: string; sessionId?: string }): Promise<WidgetPayload> | WidgetPayload;
}

export interface SlashCommand {
  name: string;
  description: string;
  run(args: string, ctx: { sessionId: string; cwd: string; kernel: KernelView }): Promise<string> | string;
}

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface PluginRouteContext {
  req: Request;
  url: URL;
  cwd: string;
  resolveSessionCwd(sessionId: string): string | undefined;
  kernel: KernelView;
}

export interface PluginRoute {
  method: HttpMethod;
  path: string;
  handler(ctx: PluginRouteContext): Promise<Response> | Response;
}

export interface RegisteredPluginRoute {
  pluginName: string;
  method: HttpMethod;
  path: string;
  fullPath: string;
  handler: PluginRoute["handler"];
}

export interface ToolExecutionContext {
  sessionId: string;
  cwd: string;
  signal: AbortSignal;
  timeoutMs?: number;
}

export interface ToolExecutionResult {
  output: string;
  isError?: boolean;
}

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  timeoutMs?: number;
  execute(
    args: Record<string, unknown>,
    ctx: ToolExecutionContext,
  ): Promise<ToolExecutionResult | string> | ToolExecutionResult | string;
}

export interface ToolMetadata {
  pluginName: string;
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  timeoutMs?: number;
}

export type Disposable = () => void | Promise<void>;

export interface PluginStatus {
  protected?: boolean;
  configSchema?: PluginConfigFieldSchema[];
  name: string;
  filePath?: string;
  description?: string;
  dependencies?: string[];
  status: "loaded" | "error" | "disabled";
  error?: string;
  loadedAt: number;
  disposablesCount: number;
}

export interface PluginVerifyCapabilities {
  commands: string[];
  presets: string[];
  widgets: string[];
  backends: string[];
  routes: string[];
  tools: string[];
}

export interface PluginVerifyResult {
  ok: boolean;
  pluginName?: string;
  description?: string;
  dependencies?: string[];
  missingDependencies?: string[];
  capabilities: PluginVerifyCapabilities;
  disposablesCount?: number;
  error?: string;
  durationMs: number;
}

export interface PluginHostService {
  readonly pluginsDir: string;
  listPluginFiles(): Promise<Array<{ filename: string; path: string; pluginName?: string }>>;
  readPluginSource(filename: string): Promise<{ filename: string; path: string; source: string }>;
  verifyPluginSource(
    filename: string,
    source: string,
    options?: { config?: unknown; timeoutMs?: number },
  ): Promise<PluginVerifyResult>;
  saveAndReloadPlugin(
    filename: string,
    source: string,
    options?: { rollbackOnError?: boolean },
  ): Promise<{ status: PluginStatus; rolledBack: boolean; path: string }>;
}

export interface RuntimeService {
  allowsMcp?(name: string): boolean;
  readonly settings?: Pick<
    import("./settings").SettingsManager,
    "getChat" | "getMemory" | "getModels" | "getGit" | "getWebSearch"
  >;
  runUtilityTurn?(
    spec: string,
    session: Pick<SessionRecord, "backendId" | "model" | "cwd">,
    systemPrompt: string,
    prompt: string,
    signal: AbortSignal,
  ): Promise<string>;
  createSession?(
    input: Pick<SessionRecord, "backendId" | "model" | "cwd" | "title" | "isolated" | "reasoningEffort">,
  ): SessionRecord;
  readonly cwd: string;
  /** options.dbPath === ":memory:" 时为 undefined；否则为 dirname(resolve(options.dbPath)) */
  readonly dataDir?: string;
  getSession(sessionId: string): SessionRecord | null;
  listSessions(): SessionRecord[];
  parseCompactArgs: typeof import("./context").parseCompactArgs;
  compactSession(sessionId: string, options?: CompactSessionOptions): CompactSessionServiceResult | Promise<CompactSessionServiceResult>;
  submitTurn(input: {
    scheduled?: boolean;
    allowedMcpServers?: string[];
    reasoningEffort?: ReasoningEffort;
    attachments?: ImageAttachment[];
    sessionId: string;
    prompt: string;
    backendId?: string;
    model?: string;
    presetId?: string;
    enqueue?: boolean;
    steer?: boolean;
  }):
    | { kind: "started"; runId: string }
    | { kind: "queued"; item: QueuedTurn; queueLength: number }
    | { kind: "steered"; item: QueuedTurn; queueLength: number; cancelledRunId: string | null }
    | { kind: "error"; status: 400 | 404 | 409; error: string };
}

export interface KernelEventMap {
  "settings:updated": { namespaces: string[]; updatedAt: number };
  "tool:approval_requested": { id: string; sessionId: string; toolName: string; inputSummary: string };
  "tool:approval_resolved": { id: string; sessionId: string; approved: boolean };
  "plugin:loaded": { name: string; filePath?: string };
  "plugin:disabled": { name: string; filePath?: string };
  "plugin:unloaded": { name: string };
  "plugin:error": { name: string; filePath?: string; error: string };
  "run:start": { sessionId: string; backendId: string };
  "run:end": { sessionId: string; backendId: string; durationMs: number; error?: string };
}

export interface KernelView {
  listBackends(): Promise<Array<Omit<AgentBackend, "available" | "run"> & { available: boolean }>>;
  getBackend(id: string): AgentBackend | undefined;
  listPresets(): AgentPreset[];
  listCommands(): SlashCommand[];
  listWidgets(): PluginWidget[];
  listRoutes(): Array<Omit<RegisteredPluginRoute, "handler">>;
  listTools(): ToolMetadata[];
  callTool(name: string, args: unknown, ctx: ToolExecutionContext): Promise<ToolExecutionResult>;
  listPlugins(): PluginStatus[];
  getService<T = unknown>(key: string): T | undefined;
}

export interface PluginContext {
  readonly pluginName: string;
  readonly kernel: KernelView;
  getConfig<T = Record<string, unknown>>(): T;
  effect(fn: () => Disposable | void): void;
  registerBackend(backend: AgentBackend): Disposable;
  registerPreset(preset: AgentPreset): Disposable;
  registerCommand(command: SlashCommand): void;
  registerWidget(widget: PluginWidget): void;
  registerRoute(route: PluginRoute): void;
  registerTool(tool: ToolDefinition): Disposable;
  onBeforeRun(hook: (ctx: RunHookContext) => void | Promise<void>, priority?: number): void;
  onAfterRun(hook: (ctx: AfterRunContext) => void | Promise<void>, priority?: number): void;
  provideService<T>(key: string, service: T): void;
  getService<T = unknown>(key: string): T | undefined;
  on<K extends keyof KernelEventMap>(event: K, handler: (payload: KernelEventMap[K]) => void): void;
}

export interface VidecyPlugin {
  configSchema?: PluginConfigFieldSchema[];
  name: string;
  description?: string;
  dependencies?: string[];
  setup(ctx: PluginContext): void | Promise<void>;
}

export type RunStreamEvent =
  | UnifiedEvent
  | { type: "user_message"; message: MessageRecord }
  | { type: "assistant_message"; message: MessageRecord };

export interface QueuedTurn {
  reasoningEffort?: ReasoningEffort;
  attachments?: ImageAttachmentMeta[];
  id: string;
  sessionId: string;
  prompt: string;
  backendId: string;
  model?: string;
  presetId?: string;
  enqueuedAt: number;
}

export interface ActiveRunSummary {
  remainingRounds?: number;
  runId: string;
  sessionId: string;
  backendId: string;
  model?: string;
  presetId?: string;
  startedAt: number;
  statusLine: string;
  cancelling: boolean;
}

export interface SessionRunSnapshot {
  sessionId: string;
  running: boolean;
  activeRun: ActiveRunSummary | null;
  queue: QueuedTurn[];
}

export interface PluginWidgetSummary {
  id: string;
  title: string;
  slot: PluginWidget["slot"];
  pluginName?: string;
}

export interface SessionExportPayload {
  schemaVersion: 1;
  exportedAt: number;
  session: SessionRecord;
  messages: MessageRecord[];
}

export interface SessionImportResult {
  session: SessionRecord;
  importedMessages: number;
  cwdFallback: boolean;
}

export interface RunManagerEventMap {
  "run:start": Omit<ActiveRunSummary, "statusLine" | "cancelling">;
  "run:progress": { sessionId: string; runId: string; remainingRounds: number };
  "run:end": {
    runId: string;
    sessionId: string;
    backendId: string;
    durationMs: number;
    error?: string;
    finishReason?: string;
    aborted: boolean;
  };
  "queue:updated": {
    sessionId: string;
    queue: QueuedTurn[];
  };
}

export type ThemeMode = "light" | "soft-dark" | "dark" | "system";
export type UiFontSize = "sm" | "md" | "lg";
export type UiDensity = "compact" | "comfortable" | "spacious";
export type ChatWidthMode = "narrow" | "standard" | "wide" | "full";
export type ToolCardExpandMode = "auto" | "always" | "never";
export type DefaultReasoningEffort = "lastUsed" | "default" | ReasoningEffort;
export type FollowUpBehavior = "queue" | "steer";
export type SendShortcut = "enter" | "mod+enter";
export type ToolPermissionMode = "ask" | "auto" | "bypass";

export type SettingsNamespace =
  "general" | "chat" | "ui" | "security" | "models" | "memory" | "agents" | "projects" | "git" | "webSearch";

export type SkillSelectionMode = "explicit" | "auto" | "all" | "none";
export type WorkerReasoningPolicy = "inherit" | ReasoningEffort;
export type WebSearchEngine = "duckduckgo" | "tavily" | "brave" | "serper" | "mcp";
export type CommitMessageLanguage = "en" | "zh" | "zh-TW" | "ja" | "ko";
export type GitIgnoreMode = "exclude" | "gitignore" | "off";

// 新增 4 个命名空间配置
export interface AgentsSettings {
  enabled: boolean; // AGT-01, default true
  subAgentsEnabled: boolean; // AGT-03, default true
  maxToolRounds: number; // AGT-04, int 1..32, default 8
  maxWorkersPerLead: number; // AGT-04, int 1..16, default 8
  workerReasoningEffort: WorkerReasoningPolicy; // AGT-05, default "inherit"
  codingAgentBackendId: string; // AGT-06, default ""
  externalEditor: string; // AGT-07, default "auto"
}
export interface ProjectsSettings {
  autoWorktree: boolean; // PRJ-03, default false
  autoCleanWorktrees: boolean; // PRJ-04, default false
  defaultCwd: string; // PRJ-05, default ""
  worktreesDir: string; // PRJ-05, default ""
  showTemporaryProjects: boolean; // PRJ-01, default true
}
export interface GitSettings {
  commitMessageLanguage: CommitMessageLanguage; // GIT-01, default "zh"
  commitInstructions: string; // GIT-02, default "", <=4000 chars
  defaultRemote: string; // GIT-03, default "origin", <=100B
  defaultBaseBranch: string; // GIT-04, default "HEAD", <=200B
  branchPrefix: string; // GIT-05, default "videcy/", <=99B
  pushAfterCommit: boolean; // GIT-06, default false
  appendVidecyBadge: boolean; // GIT-07, default false
  ignoreMode: GitIgnoreMode; // GIT-09, default "exclude"
}
export interface WebSearchSettings {
  engine: WebSearchEngine; // WEB-01, default "duckduckgo"
  apiKeySecret: string; // WEB-01, default "" (Secret 键名，绝不存明文)
  mcpServer: string; // WEB-01, default ""
  mcpTool: string; // WEB-01, default ""
}

// 实体模型（SQLite 持久化，不受 POST /api/settings/reset { scope: "all" } 清除）
export interface AgentPreset {
  id: string;
  name: string;
  instructions: string;
  backendId?: string;
  model?: string;
  role?: string;
  description?: string;
  goodAt?: string;
  reasoningEffort?: ReasoningEffort;
  isolated?: boolean;
  enabled?: boolean;
  builtin?: boolean;
  useCount?: number;
  createdAt?: number;
  updatedAt?: number;
}
export interface ProjectPinnedRef {
  kind: "instruction" | "file" | "skill";
  value: string;
}
export interface ProjectRecord {
  id: string;
  name: string;
  path: string;
  isDefault: boolean;
  sortOrder: number;
  visible: boolean;
  trusted: boolean;
  baseBranch: string;
  pinnedRefs: ProjectPinnedRef[];
  isGitRepo?: boolean;
  exists?: boolean;
  createdAt: number;
  updatedAt: number;
}
export interface ManagedWorktreeRecord {
  path: string;
  repoRoot: string;
  projectId?: string;
  projectRelativePath?: string;
  branch: string;
  sessionId: string | null;
  createdAt: number;
}
export interface PluginConfigFieldSchema {
  key: string;
  label: string;
  type: "boolean" | "number" | "string" | "string[]" | "select";
  description?: string;
  default?: unknown;
  min?: number;
  max?: number;
  options?: Array<{ value: string; label: string }>;
}

export interface AgentPresetService {
  list(): AgentPreset[];
  subscribe(refresh: () => void): Disposable;
}

export type ToolSelectionMode = "all" | "auto" | "none";
export type ToolModelReasoning = "default" | ReasoningEffort;

export interface ModelsSettings {
  toolModel: string;
  toolModelReasoning: ToolModelReasoning;
  titleInstructions: string;
  autoUpdateTitle: boolean;
  visionFallbackModel: string;
}

export interface MemorySettings {
  source: string; // MEM-02: "builtin" | `mcp:${string}`, default "builtin"
  enabled: boolean;
  autoRetrieve: boolean;
  maxRetrievedMemories: number;
  maxChars: number;
}


export interface GeneralSettings {
  defaultBackendId: string;
  theme: ThemeMode;
  fontSize: UiFontSize;
  density: UiDensity;
  confirmSessionDelete: boolean;
}

export interface ChatSettings {
  defaultSkillSelection: SkillSelectionMode; // CHAT-26, default "explicit"
  listUnpickedSkills: boolean; // CHAT-27, default true
  skillModel: string; // CHAT-29, default ""
  codexEphemeralScheduled: boolean; // CHAT-42, default false
  newChatModel: string;
  defaultReasoningEffort: DefaultReasoningEffort;
  isolatedByDefault: boolean;
  showSuggestionsOnEmpty: boolean;
  temperature: number | null;
  maxTokens: number | null;
  streamResponse: boolean;
  enableMarkdown: boolean;
  showTokenUsage: boolean;
  autoCollapseReasoning: boolean;
  followUpBehavior: FollowUpBehavior;
  sendShortcut: SendShortcut;

  fallbackModels: string[];
  defaultToolSelection: ToolSelectionMode;
  autoSelectWaitSeconds: number;
  autoCompactEnabled: boolean;
  autoCompactThreshold: number;
  autoCompactKeepRecent: number;
  autoCompactSummaryModel: string;
  acpIdleSleepEnabled: boolean;
  acpIdleTimeoutMinutes: number;
  acpMaxIdleSessions: number;
  codexEphemeralChats: boolean;
}

export interface UiSettings {
  chatWidth: ChatWidthMode;
  toolCardDefaultExpand: ToolCardExpandMode;
}

export interface SecuritySettings {
  highRiskOnly: boolean; // GEN-12, default false
  defaultToolMode: ToolPermissionMode;
  autoApproveTools: boolean;
}

export interface ProviderDescriptor {
  id: string;
  name: string;
  description: string;
  baseUrlEnv: string;
  apiKeyEnv: string;
  defaultBaseUrl: string;
  defaultModel: string;
}

export type ApiProviderFormat = "openai" | "anthropic";

export interface ModelCapabilities {
  vision?: boolean;
  tools?: boolean;
  reasoning?: boolean;
}

export interface ModelPricing {
  inputPerMillion?: number;
  outputPerMillion?: number;
  cacheReadPerMillion?: number;
  cacheWritePerMillion?: number;
}

export interface ProviderModelConfig {
  id: string;
  name?: string;
  enabled: boolean;
  capabilities?: ModelCapabilities;
  contextWindow?: number;
  maxOutputTokens?: number;
  pricing?: ModelPricing;
  extraBody?: Record<string, unknown>;
}

export interface AzureProviderConfig {
  apiVersion: string;
  deployment?: string;
}

export interface CloudflareGatewayConfig {
  accountId: string;
  gatewayId: string;
  providerSlug: string;
}

export interface ProviderRuntimeOverride {
  enabled?: boolean;
  name?: string;
  description?: string;
  icon?: string;
  format?: ApiProviderFormat;
  baseUrl?: string;
  apiKey?: string;
  requireApiKey?: boolean;
  defaultModel?: string;
  useMaxCompletionTokens?: boolean;
  customHeaders?: Record<string, string>;
  modelApiKeys?: Record<string, string>;
  azure?: AzureProviderConfig;
  cloudflare?: CloudflareGatewayConfig;
  models?: ProviderModelConfig[];
}

export interface ProviderConfigPatch {
  enabled?: boolean;
  name?: string | null;
  description?: string | null;
  icon?: string | null;
  format?: ApiProviderFormat;
  baseUrl?: string | null;
  apiKey?: string | null;
  requireApiKey?: boolean;
  defaultModel?: string | null;
  useMaxCompletionTokens?: boolean;
  customHeaders?: Record<string, string | null> | null;
  modelApiKeys?: Record<string, string | null> | null;
  azure?: AzureProviderConfig | null;
  cloudflare?: CloudflareGatewayConfig | null;
  models?: ProviderModelConfig[] | null;
}

export interface ProviderStatusView extends ProviderDescriptor {
  builtin: boolean;
  enabled: boolean;
  icon?: string;
  format: ApiProviderFormat;
  requireApiKey: boolean;
  useMaxCompletionTokens: boolean;
  baseUrl: string;
  baseUrlSource: "settings" | "env" | "default";
  apiKeyConfigured: boolean;
  apiKeySource: "settings" | "env" | "none";
  apiKeyMask: string | null;
  customHeaders?: Record<string, string>;
  sensitiveHeaderNames?: string[];
  modelApiKeyMasks?: Record<string, string>;
  azure?: AzureProviderConfig;
  cloudflare?: CloudflareGatewayConfig;
  models: ProviderModelConfig[];
  updatedAt?: number;
}

export interface AcpProviderDescriptor {
  id: string;
  name: string;
  description: string;
  defaultCommand: string;
  defaultArgs: string[];
  defaultModel?: string;
}

export interface AcpProviderConfigPatch {
  enabled?: boolean;
  name?: string | null;
  description?: string | null;
  command?: string | null;
  args?: string[] | null;
  env?: Record<string, string | null> | null;
  secretKeys?: string[] | null;
  defaultModel?: string | null;
  linkedProviderId?: string | null;
  modelMapping?: Record<string, string | null> | null;
}

export interface AcpProviderStatusView {
  id: string;
  builtin: boolean;
  enabled: boolean;
  name: string;
  description: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  secretKeys: string[];
  defaultModel?: string;
  linkedProviderId?: string;
  modelMapping: Record<string, string>;
  available: boolean;
  updatedAt?: number;
}


export interface PromptTemplate {
  id: string;
  name: string;
  title: string;
  description?: string;
  content: string;
  updatedAt: number;
}

export interface SecretMetadata {
  note?: string;
  key: string;
  updatedAt: number;
}

export interface SecretsService {
  listKeys(): SecretMetadata[];
  /** Server-side output filtering only. Never include in public settings or child environments. */
  getRedactionValues(): readonly string[];
  has(key: string): boolean;
  resolveEnv(keys: readonly string[]): Record<string, string>;
}

export interface PublicSettingsSnapshot {
  agents: AgentsSettings;
  projects: ProjectsSettings;
  git: GitSettings;
  webSearch: WebSearchSettings;

  general: GeneralSettings;
  chat: ChatSettings;
  ui: UiSettings;
  security: SecuritySettings;
  models: ModelsSettings;
  memory: MemorySettings;
  providers: ProviderStatusView[];
  acpProviders: AcpProviderStatusView[];
  prompts: PromptTemplate[];
  secrets: SecretMetadata[];
}

export type SettingsResetRequest =
  | { scope: "all" }
  | { namespace: SettingsNamespace; field?: string }
  | { targets: Array<{ namespace: SettingsNamespace; field?: string }> };

export interface SystemAboutInfo {
  name: string;
  version: string;
  license: string;
  bunVersion: string;
  platform: string;
  arch: string;
  hostname: string;
  mode: "local";
  repoUrl: string;
  issuesUrl: string;
}

export type MemoryScope = "global" | "workspace";
export interface MemoryRecord {
  id: string;
  title: string;
  content: string;
  tags: string[];
  scope: MemoryScope;
  workspacePath?: string;
  pinned: boolean;
  createdAt: number;
  updatedAt: number;
}
export interface MemoryInput {
  title: string;
  content: string;
  tags?: string[];
  scope?: MemoryScope;
  workspacePath?: string | null;
  pinned?: boolean;
}
export type MemoryPatch = Partial<MemoryInput>;
export interface MemoryListFilter {
  q?: string;
  scope?: MemoryScope | "all";
  workspacePath?: string;
  limit?: number;
}
export interface MemoryService {
  isEnabled():boolean;
  clear(filter:{scope:"all"|MemoryScope;workspacePath?:string}):number;
  isIsolated(sessionId: string): boolean;
  list(filter?: MemoryListFilter): MemoryRecord[];
  create(input: Omit<MemoryInput, "title"> & { title?: string }): MemoryRecord;
  update(id: string, patch: MemoryPatch): MemoryRecord | null;
  delete(id: string): boolean;
}

export type HookEvent = "before_run" | "after_run" | "session_created" | "after_compact" | "tool_before" | "tool_after" | "tool_error";
export type HookActionType = "inject_prompt" | "command";
export type HookLogStatus = "ok" | "error" | "timed_out" | "injected";
export interface LifecycleHookRecord {
  matcher?:string;
  id: string;
  name: string;
  event: HookEvent;
  actionType: HookActionType;
  enabled: boolean;
  workspaceFilter?: string;
  promptText?: string;
  command?: string;
  timeoutMs: number;
  createdAt: number;
  updatedAt: number;
}
export interface LifecycleHookInput {
  matcher?:string|null;
  name: string;
  event: HookEvent;
  actionType: HookActionType;
  enabled?: boolean;
  workspaceFilter?: string | null;
  promptText?: string | null;
  command?: string | null;
  timeoutMs?: number;
}
export type LifecycleHookPatch = Partial<LifecycleHookInput>;
export interface HookLogRecord {
  id: string;
  hookId?: string;
  hookName: string;
  event: HookEvent;
  actionType: HookActionType;
  sessionId?: string;
  workspacePath?: string;
  status: HookLogStatus;
  exitCode: number | null;
  durationMs: number;
  output: string;
  createdAt: number;
}
