import { isSafeCssColor, isSafeFontFamily, presets } from "./theme-registry";
import { validOverrides } from "./keybinding-registry";
import type {NetworkSettings, NetworkProxySettings, SystemSettings, DesktopSettings, UpdatesSettings, DataSettings,
  ToolsSettings,KeybindingsSettings,ThemesSettings,VoiceSettings,
  AgentsSettings,
  ProjectsSettings,
  GitSettings,
  WebSearchSettings,
  PersonalAgentSettings, ChannelsSettings, ChannelName, ChannelConfig, ImageGenSettings,
  SkillsSettings,
  MemorySettings,
  ModelsSettings,
  GeneralSettings,
  ChatSettings,
  UiSettings,
  SecuritySettings,
  ThemeMode,
} from "./types";

export class SettingsError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409 = 400,
  ) {
    super(message);
  }
}

export const SETTINGS_SCHEMA_VERSION = 1;
export const THEME_MODES = ["light", "soft-dark", "dark", "system"] as const satisfies readonly ThemeMode[];

export function isThemeMode(value: unknown): value is ThemeMode {
  return THEME_MODES.some((mode) => mode === value);
}

export const DEFAULT_GENERAL_SETTINGS: GeneralSettings = {
  language: "zh-CN",
  translateTargetLanguage: "auto",
  recapOnReturn: false, recapAwayMinutes: 30,
  autoResumeRateLimit: false,

  defaultBackendId: "local:harness",
  theme: "light",
  fontSize: "md",
  density: "comfortable",
  confirmSessionDelete: true,
};
export const DEFAULT_CHAT_SETTINGS: ChatSettings = {
  historyRetentionDays: 0,
  maxTurnMinutes: 0,
  maxTurnCostUsd: 0,
  singleDollarMath: false,
  quickReplySuggestions: false,
  selectionActions: [
    { id: "explain", label: "解释", prompt: "解释：{{selection}}" },
    { id: "translate", label: "翻译", prompt: "翻译为 {{targetLanguage}}：{{selection}}" },
    { id: "summarize", label: "总结", prompt: "总结：{{selection}}" },
  ],
  imageOffloadAt: 8,
  autoArchiveInactiveDays: 0,
  soundEffectsEnabled: false,
  soundPreset: "classic",
  soundVolume: 0.3,

  newChatModel: "",
  defaultReasoningEffort: "default",
  isolatedByDefault: false,
  showSuggestionsOnEmpty: true,
  temperature: null,
  maxTokens: null,
  streamResponse: true,
  enableMarkdown: true,
  showTokenUsage: true,
  autoCollapseReasoning: true,
  followUpBehavior: "queue",
  sendShortcut: "enter",
  fallbackModels: [],
  defaultToolSelection: "all",
  autoSelectWaitSeconds: 2,
  autoCompactEnabled: false,
  autoCompactThreshold: 80,
  autoCompactKeepRecent: 4,
  autoCompactSummaryModel: "",
  acpIdleSleepEnabled: true,
  acpIdleTimeoutMinutes: 10,
  acpMaxIdleSessions: 4,
  defaultSkillSelection: "explicit",
  listUnpickedSkills: true,
  skillModel: "",
  codexEphemeralScheduled: false,
  infographicEnabled: false,
  codexEphemeralChats: false,
};
export const DEFAULT_UI_SETTINGS: UiSettings = {
  showLeadChildrenInUnread: false,
  visibleFeatures: { board: true, plugins: true, sidechat: true, artifacts: true, inspector: true, outline: true },
  fontFamily: "",
  codeFontFamily: "",
  replyStyle: "reading",
  strongColor: "",
  showEditDiffPreview: true,
  sidebarMode: "project",
  sidebarWidth: 260,
  projectRecentLimit: 8,
  projectThreadSort: "recent",
  foldLeadThreads: true,
  showLineNumbers: true,
  wordWrap: false,
  terminalFontFamily: "",
  terminalFontSize: 12,
  confirmStopRunningTerminal: false,
  chatWidth: "narrow",
  toolCardDefaultExpand: "auto",
};
export const DEFAULT_SECURITY_SETTINGS: SecuritySettings = {
  defaultToolMode: "auto",
  highRiskOnly: false,
  autoApproveTools: false,
};
export const DEFAULT_MODELS_SETTINGS: ModelsSettings = {
  toolModel: "",
  toolModelReasoning: "default",
  titleInstructions: "",
  autoUpdateTitle: false,
  visionFallbackModel: "",
};
export const DEFAULT_MEMORY_SETTINGS: MemorySettings = {
  similarityThreshold: 0,
  queryRewriting: false,
  autoSummarize: false,
  memoryToolModel: "",
  embeddingEnabled: false,
  embeddingBaseUrl: "",
  embeddingModel: "text-embedding-3-small",
  embeddingApiKeySecret: "",
  embeddingAllowLocalEndpoint: false,
  sleepEnabled: false,
  sleepTime: "03:00",
  sleepCrossChannelDedup: true,
  sleepTempRetentionDays: 30,
  sleepArchiveRetentionDays: 90,
  sleepMergeThreshold: 0.85,
  sleepModelMergeEnabled: false,
  sleepModelMergeMinScore: 0.7,
  sleepBatchSize: 50,
  enabled: true,
  autoRetrieve: true,
  maxRetrievedMemories: 8,
  source: "builtin",
  maxChars: 2400,
};
export const DEFAULT_AGENTS_SETTINGS: AgentsSettings = {
  enabled: true,
  subAgentsEnabled: true,
  maxToolRounds: 8,
  maxWorkersPerLead: 8,
  workerReasoningEffort: "inherit",
  codingAgentBackendId: "",
  externalEditor: "auto",
};
export const DEFAULT_PROJECTS_SETTINGS: ProjectsSettings = {
  autoWorktree: false,
  autoCleanWorktrees: false,
  defaultCwd: "",
  worktreesDir: "",
  showTemporaryProjects: true,
};
export const DEFAULT_GIT_SETTINGS: GitSettings = {
  commitMessageLanguage: "zh",
  commitInstructions: "",
  defaultRemote: "origin",
  defaultBaseBranch: "HEAD",
  branchPrefix: "videcy/",
  pushAfterCommit: false,
  appendVidecyBadge: false,
  ignoreMode: "exclude",
};
export const DEFAULT_WEBSEARCH_SETTINGS: WebSearchSettings = {
  proxyUrl: "",
  engine: "duckduckgo",
  apiKeySecret: "",
  mcpServer: "",
  mcpTool: "",
};
export const DEFAULT_NETWORK_SETTINGS: NetworkSettings = {
  remoteAccessEnabled: false, bindHost: "",
  proxy: {enabled:false,type:"system",host:"",port:null,username:"",passwordSecret:"",noProxy:"localhost,127.0.0.1,::1"},
  timeoutMs:30000, retryAttempts:2, llmTimeoutMs:300000, streamIdleTimeoutMs:0, toolModelTimeoutMs:15000,
  requestLog:false, customUserAgent:"", preferIpv4:false, caCertPath:"",
};
export const channelNames: ChannelName[] = ["telegram", "discord", "feishu", "lark", "dingtalk", "email"];
const channelDefaults = (): ChannelConfig => ({
  enabled: false,
  allowedUsers: [],
  allowedChats: [],
  allowLocalEndpoint: false,
});
const enterprise = () => ({
  ...channelDefaults(),
  baseUrl: "",
  appId: "",
  appSecretKey: "",
  encryptKeySecret: "",
  replyInThread: true,
});
const channels: ChannelsSettings = {
  showInSidebar: false,
  allowTools: false,
  requireAllowlist: true,
  bindings: {},
  telegram: { ...channelDefaults(), baseUrl: "", tokenSecret: "" },
  discord: { ...channelDefaults(), baseUrl: "", tokenSecret: "", onlyWhenMentioned: true, allowedGuilds: [] },
  feishu: enterprise(),
  lark: enterprise(),
  dingtalk: { ...channelDefaults(), baseUrl: "", appId: "", appSecretKey: "" },
  email: {
    ...channelDefaults(),
    address: "",
    passwordSecret: "",
    imapHost: "",
    smtpHost: "",
    imapPort: 993,
    smtpPort: 465,
  },
};
export const SETTINGS_DEFAULTS = {
  network: DEFAULT_NETWORK_SETTINGS,
  system: {windowsShell:"auto", terminalShell:""} as SystemSettings,
  desktop: {keepAwakeWhileRunning:false, launchAtLogin:false, startMinimized:false, minimizeToTray:false,
    closeToTray:true, hideTrayIcon:false, appIcon:"default", trayIconStyle:"original"} as DesktopSettings,
  updates: {checkFrequency:"manual", skippedVersion:"", lastCheckedAt:null} as UpdatesSettings,
  data: {syncEnabled:false, syncDir:"", lastSyncedAt:null} as DataSettings,
  voice: {
    inputEnabled: true,
    asrProvider: "browser",
    language: "auto",
    asrBaseUrl: "",
    asrModel: "whisper-1",
    asrApiKeySecret: "",
    ttsProvider: "browser",
    ttsVoice: "",
    ttsRate: 1.0,
    autoReadReplies: false,
    readNotifications: false,
    ttsBaseUrl: "",
    ttsModel: "tts-1",
    ttsApiKeySecret: "",
    ttsCloudVoice: "alloy",
    ttsStyle: "",
    allowLocalEndpoint: false,
  } satisfies VoiceSettings,
  themes: { lightPreset: "apple-light", darkPreset: "apple-dark" } satisfies ThemesSettings,
  keybindings: { overrides: {} } satisfies KeybindingsSettings,
  tools: { hashlineEdit: false, compressCommandOutput: false } satisfies ToolsSettings,
  agents: DEFAULT_AGENTS_SETTINGS,
  projects: DEFAULT_PROJECTS_SETTINGS,
  git: DEFAULT_GIT_SETTINGS,
  webSearch: DEFAULT_WEBSEARCH_SETTINGS,

  models: DEFAULT_MODELS_SETTINGS,
  personalAgent:{enabled:false,permissions:{web:"allow",files:"ask",command:"ask",channelSend:"ask",spend:"ask"},
    dailyBudgetUsd:2,reportToMainChat:true,mainSessionId:"",routes:[]} as PersonalAgentSettings,
  channels,
  imageGen: {defaultModel:"", aspectRatio:"1:1", customEndpoints:[]} as ImageGenSettings,
  skills: {extractionEnabled:false, minToolCalls:5, autoSave:false} as SkillsSettings,
  memory: DEFAULT_MEMORY_SETTINGS,
  general: DEFAULT_GENERAL_SETTINGS,
  chat: DEFAULT_CHAT_SETTINGS,
  ui: DEFAULT_UI_SETTINGS,
  security: DEFAULT_SECURITY_SETTINGS,
};

// These fields are closed enums validated by their namespace. Never exempt a
// user-defined ID or text just because it shares a value with a built-in.
const enumFields = new Set([
  "proxy.type", "system.windowsShell", "desktop.appIcon", "desktop.trayIconStyle", "updates.checkFrequency",
  "general.language", "general.translateTargetLanguage", "general.theme", "general.fontSize", "general.density",
  "chat.soundPreset", "chat.defaultReasoningEffort", "chat.followUpBehavior", "chat.sendShortcut",
  "chat.defaultToolSelection", "chat.defaultSkillSelection", "ui.replyStyle", "ui.sidebarMode", "ui.projectThreadSort",
  "ui.chatWidth", "ui.toolCardDefaultExpand", "voice.asrProvider", "voice.ttsProvider", "security.defaultToolMode",
  "models.toolModelReasoning", "agents.workerReasoningEffort", "git.commitMessageLanguage", "git.ignoreMode",
  "webSearch.engine", "customThemes.base",
]);
export function isFixedSetting(parent: string, key: string, value: string) {
  if (parent === "selectionActions" && key === "id") return DEFAULT_CHAT_SETTINGS.selectionActions.some(a => a.id === value);
  if (parent === "themes" && (key === "lightPreset" || key === "darkPreset")) return presets.some(p => p.id === value);
  if (parent === "agents" && key === "externalEditor" || parent === "voice" && key === "language") return value === "auto";
  if (parent === "memory" && key === "source") return value === "builtin";
  if (parent === "ui" && key === "strongColor") return value === "accent";
  return enumFields.has(parent + "." + key);
}

export function parseNewChatModelSpec(spec: string) {
  if (spec === "" || spec === "lastUsed") return {};
  const parts = spec.split("::");
  if (parts.length > 2 || parts.some((part) => !part || part.trim() !== part || /[\x00-\x1f]/.test(part)))
    throw new SettingsError("无效的模型规格");
  return { backendId: parts[0], model: parts[1] };
}

type Check = (value: unknown) => boolean;
const bool: Check = (value) => typeof value === "boolean";
const oneOf =
  (...values: string[]): Check =>
  (value) =>
    typeof value === "string" && values.includes(value);
function validator<T>(checks: Record<keyof T, Check>) {
  return (patch: unknown): Partial<T> => {
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new SettingsError("无效的设置");
    for (const [key, value] of Object.entries(patch)) {
      if (!Object.hasOwn(checks, key)) throw new SettingsError("未知设置字段");
      if (!checks[key as keyof T](value)) throw new SettingsError("无效的设置值");
    }
    return patch as Partial<T>;
  };
}

export const validateGeneralPatch = validator<GeneralSettings>({
  language: oneOf("auto", "zh-CN", "en-US"),
  translateTargetLanguage: oneOf("auto", "zh-CN", "en-US", "ja", "ko", "fr", "de", "es"),
  recapOnReturn: bool, recapAwayMinutes: v => integer(1,1440)(v),
  autoResumeRateLimit: bool,

  defaultBackendId: (v) => typeof v === "string" && !!v.trim(),
  theme: isThemeMode,
  fontSize: oneOf("sm", "md", "lg"),
  density: oneOf("compact", "comfortable", "spacious"),
  confirmSessionDelete: bool,
});
const integer =
  (min: number, max: number): Check =>
  (v) =>
    typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;
const spec: Check = (v) =>
  typeof v === "string" && (v === "" || (v !== "auto" && !!parseNewChatModelSpec(v).backendId));
export const validateModelsPatch = validator<ModelsSettings>({
  toolModel: (v) => v === "auto" || spec(v),
  toolModelReasoning: oneOf("default", "low", "medium", "high"),
  titleInstructions: (v) => typeof v === "string" && v.length <= 1000 && !v.includes("\0"),
  autoUpdateTitle: bool,
  visionFallbackModel: spec,
});
const plain = (v: unknown): v is string => typeof v === "string" && !/[\x00]/.test(v);
const bytes = (v: string) => new TextEncoder().encode(v).length;
export function isValidGitRef(v: unknown, max = 200): v is string {
  return (
    plain(v) &&
    bytes(v) <= max &&
    /^[\p{L}\p{N}_][\p{L}\p{N}_./-]*$/u.test(v) &&
    !v.includes("..") &&
    v.split("/").every((p) => !!p && !p.startsWith(".") && !p.endsWith(".lock") && !p.endsWith("."))
  );
}
export const validateAgentsPatch = validator<AgentsSettings>({
  enabled: bool,
  subAgentsEnabled: bool,
  maxToolRounds: integer(1, 32),
  maxWorkersPerLead: integer(1, 16),
  workerReasoningEffort: oneOf("inherit", "low", "medium", "high"),
  codingAgentBackendId: plain,
  externalEditor: (v) => plain(v) && !!v.trim() && !/[;&`$|<>\r\n]/.test(v) && !v.startsWith("-"),
});
export const validateProjectsPatch = validator<ProjectsSettings>({
  autoWorktree: bool,
  autoCleanWorktrees: bool,
  defaultCwd: plain,
  worktreesDir: plain,
  showTemporaryProjects: bool,
});
export const validateGitPatch = validator<GitSettings>({
  commitMessageLanguage: oneOf("zh", "en", "zh-TW", "ja", "ko"),
  commitInstructions: (v) => plain(v) && v.length <= 4000,
  defaultRemote: (v) => isValidGitRef(v, 100) && !v.includes("/"),
  defaultBaseBranch: (v) => isValidGitRef(v),
  branchPrefix: (v) => plain(v) && bytes(v) <= 99 && isValidGitRef(v + "x"),
  pushAfterCommit: bool,
  appendVidecyBadge: bool,
  ignoreMode: oneOf("exclude", "gitignore", "off"),
});
export const validateWebSearchPatch = validator<WebSearchSettings>({
  proxyUrl: v => plain(v) && (!v || (/^https?:\/\/[^/@?#\s\\]+\/?$/i.test(v) && URL.canParse(v))),
  engine: oneOf("duckduckgo", "tavily", "brave", "serper", "mcp"),
  apiKeySecret: (v) => plain(v) && (!v || /^[A-Za-z_][A-Za-z0-9_]*$/.test(v)),
  mcpServer: plain,
  mcpTool: plain,
});
export const validateSkillsPatch = validator<SkillsSettings>({extractionEnabled:bool, minToolCalls:integer(3,20), autoSave:bool});
const range =
  (min: number, max: number): Check =>
  (v) =>
    typeof v === "number" && Number.isFinite(v) && v >= min && v <= max;
const text =
  (max: number, min = 0): Check =>
  (v) =>
    plain(v) && v.trim().length >= min && v.length <= max;
const secretName: Check = (v) => plain(v) && (!v || /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(v));
const endpoint: Check = (v) => {
  if (!plain(v) || v.length > 2048) return false;
  if (!v) return true;
  const url = URL.parse(v);
  return !!url && /^https?:$/.test(url.protocol) && !url.username && !url.password && !url.search && !url.hash;
};
const keyName: Check = (v) => plain(v) && (!v || /^[A-Z_][A-Z0-9_]{0,63}$/.test(v));
const safeEndpoint: Check = (v) => plain(v) && endpoint(v) && !/[?#\s\\\x00-\x1f\x7f-\x9f]/.test(v);
const singleLine: Check = (v) => plain(v) && v.length <= 256 && !/[\x00-\x1f\x7f]/.test(v);
const ids: Check = (v) =>
  Array.isArray(v) && v.length <= 500 && v.every((x) => singleLine(x) && !!x.trim() && x === x.trim());
const channelChecks: Record<keyof ChannelConfig, Check> = {
  enabled: bool,
  allowedUsers: ids,
  allowedChats: ids,
  allowedGuilds: ids,
  allowLocalEndpoint: bool,
  onlyWhenMentioned: bool,
  replyInThread: bool,
  appId: singleLine,
  tokenSecret: keyName,
  appSecretKey: keyName,
  encryptKeySecret: keyName,
  passwordSecret: keyName,
  baseUrl: (v) =>
    plain(v) && (!v || (/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d{1,5}$/.test(v) && safeEndpoint(v))),
  address: (v) => plain(v) && (!v || /^[\w.+-]+@[\w.-]+$/.test(v)),
  imapHost: (v) => plain(v) && /^[\w.-]*$/.test(v),
  smtpHost: (v) => plain(v) && /^[\w.-]*$/.test(v),
  imapPort: integer(1, 65535),
  smtpPort: integer(1, 65535),
};
export function mergeChannels(current: ChannelsSettings, patch: unknown): ChannelsSettings {
  const next = { ...current };
  const fields = validator<
    Pick<ChannelsSettings, "allowTools" | "showInSidebar" | "requireAllowlist" | "bindings">
  >({
    allowTools: bool,
    showInSidebar: bool,
    requireAllowlist: (v) => v === true,
    bindings: (v) => {
      if (!v || typeof v !== "object" || Array.isArray(v)) return false;
      return Object.entries(v).every(
        ([k, b]) =>
          channelNames.includes(k as ChannelName) &&
          validator<import("./types").ChannelBinding>({
            backendId: singleLine,
            model: singleLine,
            projectId: singleLine,
            reasoningEffort: oneOf("low", "medium", "high"),
          })(b),
      );
    },
  });
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new SettingsError("无效渠道设置");
  for (const [key, value] of Object.entries(patch)) {
    const k = key as ChannelName;
    if (!channelNames.includes(k)) {
      Object.assign(next, fields({ [key]: value }));
      continue;
    }
    if (
      !value ||
      typeof value !== "object" ||
      Array.isArray(value) ||
      Object.keys(value).some((f) => !Object.hasOwn(channels[k], f))
    )
      throw new SettingsError("未知渠道字段");
    next[k] = { ...current[k], ...validator<ChannelConfig>(channelChecks)(value) };
    if (next[k].baseUrl && !next[k].allowLocalEndpoint) throw new SettingsError("仅允许显式开启的回环测试地址");
  }
  return next;
}
export function mergePersonalAgent(current: PersonalAgentSettings, patch: unknown): PersonalAgentSettings {
  const permission = oneOf("allow", "ask", "deny");
  const fields = validator<PersonalAgentSettings>({
    enabled: bool,
    reportToMainChat: bool,
    dailyBudgetUsd: range(0, 100000),
    mainSessionId: singleLine,
    permissions: (v) =>
      !!validator<PersonalAgentSettings["permissions"]>({
        web: permission,
        files: permission,
        command: permission,
        channelSend: permission,
        spend: permission,
      })(v),
    routes: (v) =>
      Array.isArray(v) &&
      v.length <= 100 &&
      v.every(
        (r) =>
          r &&
          channelNames.includes(r.channel) &&
          bool(r.allowAutoStart) &&
          (r.chatId === undefined || singleLine(r.chatId)) &&
          Object.keys(r).every((k) => ["channel", "chatId", "allowAutoStart"].includes(k)),
      ),
  })(patch);
  return { ...current, ...fields, permissions: { ...current.permissions, ...fields.permissions } };
}
const officialImageModels = ["gpt-image-1", "gemini-2.5-flash-image"];
export function normalizeImageGen(settings: ImageGenSettings): ImageGenSettings {
  const { defaultModel, customEndpoints } = settings;
  return !defaultModel || officialImageModels.includes(defaultModel) || customEndpoints.some(e => e.id === defaultModel)
    ? settings : { ...settings, defaultModel: "" };
}
export const validateImageGenPatch = validator<ImageGenSettings>({
  defaultModel: text(160),
  aspectRatio: oneOf("1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3", "5:4", "4:5", "21:9"),
  customEndpoints: (v) =>
    Array.isArray(v) &&
    v.length <= 20 &&
    v.every(
      (e) =>
        e &&
        typeof e === "object" &&
        Object.keys(e).length === 6 &&
        plain(e.id) &&
        !officialImageModels.includes(e.id) &&
        /^[a-zA-Z0-9_.-]{1,64}$/.test(e.id) &&
        ["openai", "gemini"].includes(e.protocol) &&
        plain(e.model) &&
        /^[a-zA-Z0-9_.-]{1,128}$/.test(e.model) &&
        e.model !== ".." &&
        e.model !== "." &&
        !!e.baseUrl &&
        safeEndpoint(e.baseUrl) &&
        keyName(e.apiKeySecret) &&
        bool(e.allowLocalEndpoint),
    ) &&
    new Set(v.map((e) => e.id)).size === v.length,
});
export const validateMemoryPatch = validator<MemorySettings>({
  similarityThreshold: range(0, 1),
  queryRewriting: bool,
  autoSummarize: bool,
  memoryToolModel: (v) => v === "auto" || spec(v),
  embeddingEnabled: bool,
  embeddingBaseUrl: safeEndpoint,
  embeddingModel: text(200, 1),
  embeddingApiKeySecret: keyName,
  embeddingAllowLocalEndpoint: bool,
  sleepEnabled: bool,
  sleepTime: (v) => plain(v) && /^([01]\d|2[0-3]):[0-5]\d$/.test(v),
  sleepCrossChannelDedup: bool,
  sleepTempRetentionDays: integer(1, 3650),
  sleepArchiveRetentionDays: integer(1, 3650),
  sleepMergeThreshold: range(0.5, 0.99),
  sleepModelMergeEnabled: bool,
  sleepModelMergeMinScore: range(0.3, 0.95),
  sleepBatchSize: integer(5, 200),
  enabled: bool,
  autoRetrieve: bool,
  maxRetrievedMemories: integer(1, 20),
  source: (v) => plain(v) && /^(builtin|mcp:[a-zA-Z0-9_.-]+)$/.test(v),
  maxChars: integer(200, 12000),
});
const selectionActions: Check = (v) =>
  Array.isArray(v) &&
  v.length <= 12 &&
  v.every(
    (x) =>
      x &&
      plain(x.id) &&
      /^[a-z0-9][a-z0-9_-]{0,31}$/.test(x.id) &&
      text(32, 1)(x.label) &&
      text(2000, 1)(x.prompt) &&
      Object.keys(x).length === 3,
  ) &&
  new Set(v.map((x) => x.id)).size === v.length;
const visibleFeatures: Check = (v) =>
  !!v &&
  typeof v === "object" &&
  Object.keys(v).length === 6 &&
  Object.keys(DEFAULT_UI_SETTINGS.visibleFeatures).every((k) => bool(Reflect.get(v, k)));
export const validateChatPatch = validator<ChatSettings>({
  historyRetentionDays: integer(0,3650),
  maxTurnMinutes: integer(0, 1440),
  maxTurnCostUsd: range(0, 1000),
  singleDollarMath: bool,
  quickReplySuggestions: bool,
  selectionActions: selectionActions,
  imageOffloadAt: integer(0, 50),
  autoArchiveInactiveDays: integer(0, 3650),
  soundEffectsEnabled: bool,
  soundPreset: oneOf("classic", "ethereal", "digital", "retro", "off"),
  soundVolume: range(0, 1),

  newChatModel: (v) => {
    if (typeof v !== "string") return false;
    parseNewChatModelSpec(v);
    return true;
  },
  defaultReasoningEffort: oneOf("lastUsed", "default", "low", "medium", "high"),
  isolatedByDefault: bool,
  showSuggestionsOnEmpty: bool,
  temperature: (v) => v === null || (typeof v === "number" && v >= 0 && v <= 2),
  maxTokens: (v) => v === null || (typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 1_000_000),
  streamResponse: bool,
  enableMarkdown: bool,
  showTokenUsage: bool,
  autoCollapseReasoning: bool,
  followUpBehavior: oneOf("queue", "steer"),
  fallbackModels: (v) => Array.isArray(v) && v.length <= 5 && v.every((item) => item && spec(item)),
  defaultToolSelection: oneOf("all", "auto", "none"),
  autoSelectWaitSeconds: integer(1, 30),
  autoCompactEnabled: bool,
  autoCompactThreshold: integer(60, 95),
  autoCompactKeepRecent: integer(2, 20),
  autoCompactSummaryModel: spec,
  acpIdleSleepEnabled: bool,
  acpIdleTimeoutMinutes: integer(1, 1440),
  acpMaxIdleSessions: integer(1, 32),
  defaultSkillSelection: oneOf("explicit", "auto", "all", "none"),
  listUnpickedSkills: bool,
  skillModel: spec,
  codexEphemeralScheduled: bool,
  infographicEnabled: bool,
  codexEphemeralChats: bool,
  sendShortcut: oneOf("enter", "mod+enter"),
});
export const validateUiPatch = validator<UiSettings>({
  showLeadChildrenInUnread: bool,
  visibleFeatures: visibleFeatures,
  fontFamily: isSafeFontFamily,
  codeFontFamily: isSafeFontFamily,
  replyStyle: oneOf("reading", "classic"),
  strongColor: (v) => v === "" || v === "accent" || isSafeCssColor(v),
  showEditDiffPreview: bool,
  sidebarMode: oneOf("project", "simple"),
  sidebarWidth: integer(220, 360),
  projectRecentLimit: integer(0, 50),
  projectThreadSort: oneOf("recent", "title"),
  foldLeadThreads: bool,
  showLineNumbers: bool,
  wordWrap: bool,
  terminalFontFamily: isSafeFontFamily,
  terminalFontSize: integer(10, 22),
  confirmStopRunningTerminal: bool,

  chatWidth: oneOf("narrow", "standard", "wide", "full"),
  toolCardDefaultExpand: oneOf("auto", "always", "never"),
});
export const validateToolsPatch = validator<ToolsSettings>({ hashlineEdit: bool, compressCommandOutput: bool });
export const validateKeybindingsPatch = validator<KeybindingsSettings>({ overrides: validOverrides });
export const validateThemesPatch = validator<ThemesSettings>({ lightPreset: text(160, 1), darkPreset: text(160, 1) });
export const validateVoicePatch = validator<VoiceSettings>({
  inputEnabled: bool,
  asrProvider: oneOf("browser", "openai"),
  language: (v) => plain(v) && (v === "auto" || /^[a-z]{2,3}(?:-[a-z0-9]{2,8}){0,3}$/i.test(v)),
  asrBaseUrl: endpoint,
  asrModel: text(160, 1),
  asrApiKeySecret: secretName,
  ttsProvider: oneOf("browser", "openai"),
  ttsVoice: text(160),
  ttsRate: range(0.5, 2.0),
  autoReadReplies: bool,
  readNotifications: bool,
  ttsBaseUrl: endpoint,
  ttsModel: text(160, 1),
  ttsApiKeySecret: secretName,
  ttsCloudVoice: text(160, 1),
  ttsStyle: text(400),
  allowLocalEndpoint: bool,
});
export const validateSecurityPatch = validator<SecuritySettings>({
  defaultToolMode: oneOf("ask", "auto", "bypass"),
  highRiskOnly: bool,
  autoApproveTools: bool,
});
export const decodeGeneral = (v: unknown) => ({ ...DEFAULT_GENERAL_SETTINGS, ...validateGeneralPatch(v) });
export const decodeChat = (v: unknown) => ({ ...structuredClone(DEFAULT_CHAT_SETTINGS), ...validateChatPatch(v) });
export const decodeUi = (v: unknown) => ({ ...structuredClone(DEFAULT_UI_SETTINGS), ...validateUiPatch(v) });
export const decodeSecurity = (v: unknown) => ({ ...DEFAULT_SECURITY_SETTINGS, ...validateSecurityPatch(v) });

const variable = /\{\{\s*([\p{L}_][\p{L}\p{N}_.-]*)\s*\}\}/gu;
export function extractPromptVariables(text: string) {
  return [...new Set(Array.from(text.matchAll(variable), (m) => m[1]))];
}
export function resolvePromptTemplate(text: string, values: Record<string, string>) {
  return text.replace(variable, (raw, name) => (Object.hasOwn(values, name) ? values[name] : raw));
}

export type SettingsTab = "personalAgent" | "channels" | "imageGen" | "people" | "network" | "data" | "themes" | "voice" | "tokenSavings"
  | "agents"
  | "projects"
  | "remoteHosts"
  | "skills"
  | "mcp"
  | "scheduler"
  | "plugins"
  | "webSearch"
  | "git"
  | "general"
  | "chat"
  | "appearance"
  | "providers"
  | "prompts"
  | "secrets"
  | "memory"
  | "hooks"
  | "keybindings"
  | "usage"
  | "about";
export interface SettingItemMeta {
  id: string;
  tab: SettingsTab;
  label: string;
}
export const SETTINGS_ITEM_REGISTRY: readonly SettingItemMeta[] = [
  { id: "memory.similarityThreshold", tab: "memory", label: "最低召回相似度" },
  { id: "memory.queryRewriting", tab: "memory", label: "召回前重写查询" },
  { id: "memory.autoSummarize", tab: "memory", label: "自动总结对话并保存" },
  { id: "memory.memoryToolModel", tab: "memory", label: "记忆工具模型" },
  { id: "memory.embeddingEnabled", tab: "memory", label: "云端向量召回" },
  { id: "memory.embeddingBaseUrl", tab: "memory", label: "向量服务地址" },
  { id: "memory.embeddingModel", tab: "memory", label: "向量模型" },
  { id: "memory.embeddingApiKeySecret", tab: "memory", label: "向量 API 密钥名称" },
  { id: "memory.embeddingAllowLocalEndpoint", tab: "memory", label: "允许向量服务使用回环地址" },
  { id: "memory.sleepEnabled", tab: "memory", label: "启用定时睡眠整理" },
  { id: "memory.sleepTime", tab: "memory", label: "每日整理时间（HH:mm）" },
  { id: "memory.sleepCrossChannelDedup", tab: "memory", label: "跨渠道去重" },
  { id: "memory.sleepTempRetentionDays", tab: "memory", label: "临时记忆保留天数" },
  { id: "memory.sleepArchiveRetentionDays", tab: "memory", label: "归档保留天数" },
  { id: "memory.sleepMergeThreshold", tab: "memory", label: "重复归档阈值" },
  { id: "memory.sleepModelMergeEnabled", tab: "memory", label: "用模型判断相似记忆是否重复" },
  { id: "memory.sleepModelMergeMinScore", tab: "memory", label: "模型去重最低分" },
  { id: "memory.sleepBatchSize", tab: "memory", label: "单次整理数量" },
  { id:"personalAgent.enabled",tab:"personalAgent",label:"启用个人代理" },
  { id:"personalAgent.permissions",tab:"personalAgent",label:"后台权限与待审批队列" },
  { id:"personalAgent.dailyBudgetUsd",tab:"personalAgent",label:"每日后台预算（美元）" },
  { id:"personalAgent.reportToMainChat",tab:"personalAgent",label:"汇报至主对话" },
  { id:"personalAgent.mainSessionId",tab:"personalAgent",label:"主会话" },
  { id:"personalAgent.routes",tab:"personalAgent",label:"渠道事件路由与后台审计" },
  { id:"channels.showInSidebar",tab:"channels",label:"侧栏显示渠道会话" },
  { id:"channels.allowTools",tab:"channels",label:"允许外部渠道使用工具" },
  { id:"channels.bindings",tab:"channels",label:"渠道桥 · Telegram Discord 飞书 Lark 钉钉 邮箱 白名单与模型绑定" },
  { id: "imageGen.defaultModel", tab: "imageGen", label: "默认生图模型" },
  { id: "imageGen.aspectRatio", tab: "imageGen", label: "图像画幅" },
  { id: "imageGen.customEndpoints", tab: "imageGen", label: "自定义图像生成端点" },
  { id: "people", tab: "people", label: "联系人笔记 跨渠道身份" },
  { id: "general.recapOnReturn", tab: "general", label: "返回会话时回顾进展" },
  { id: "general.recapAwayMinutes", tab: "general", label: "离开多久后回顾（分钟）" },
  { id: "chat.infographicEnabled", tab: "chat", label: "内联 SVG 与信息图" },
  { id: "ui.showLeadChildrenInUnread", tab: "appearance", label: "未读列表包含 Lead 子会话" },
  { id: "skills.extractionEnabled", tab: "skills", label: "自动提炼技能草稿" },
  { id: "skills.minToolCalls", tab: "skills", label: "最少工具调用次数" },
  { id: "skills.autoSave", tab: "skills", label: "自动保存提炼的技能" },
  { id: "network.remoteAccessEnabled", tab: "network", label: "局域网远程访问" },
  { id: "network.bindHost", tab: "network", label: "监听地址" },
  { id: "network.proxy", tab: "network", label: "代理设置" },
  { id: "network.timeoutMs", tab: "network", label: "请求超时" },
  { id: "network.retryAttempts", tab: "network", label: "退避重试" },
  { id: "network.llmTimeoutMs", tab: "network", label: "模型首响应超时" },
  { id: "network.streamIdleTimeoutMs", tab: "network", label: "流空闲超时" },
  { id: "network.toolModelTimeoutMs", tab: "network", label: "工具模型超时" },
  { id: "network.requestLog", tab: "network", label: "请求日志" },
  { id: "network.customUserAgent", tab: "network", label: "自定义User-Agent" },
  { id: "network.preferIpv4", tab: "network", label: "优先IPv4" },
  { id: "network.caCertPath", tab: "network", label: "CA证书" },
  { id: "network.proxy.enabled", tab: "network", label: "启用代理" },
  { id: "network.proxy.type", tab: "network", label: "代理类型" },
  { id: "network.proxy.host", tab: "network", label: "代理主机" },
  { id: "network.proxy.port", tab: "network", label: "代理端口" },
  { id: "network.proxy.username", tab: "network", label: "代理用户名" },
  { id: "network.proxy.passwordSecret", tab: "network", label: "代理密码密钥" },
  { id: "network.proxy.noProxy", tab: "network", label: "绕过代理" },
  { id: "desktop.keepAwakeWhileRunning", tab: "general", label: "运行时防休眠" },
  { id: "desktop.launchAtLogin", tab: "general", label: "开机自启" },
  { id: "desktop.startMinimized", tab: "general", label: "启动最小化" },
  { id: "desktop.minimizeToTray", tab: "general", label: "最小化到托盘" },
  { id: "desktop.closeToTray", tab: "general", label: "关闭到托盘" },
  { id: "desktop.hideTrayIcon", tab: "general", label: "隐藏托盘图标" },
  { id: "desktop.appIcon", tab: "general", label: "应用图标" },
  { id: "desktop.trayIconStyle", tab: "general", label: "托盘样式" },
  { id: "data.syncDir", tab: "data", label: "同步目录" },
  { id: "data.syncEnabled", tab: "data", label: "网盘同步" },
  { id: "data-storage", tab: "data", label: "存储空间回收" },
  { id: "data-backup", tab: "data", label: "备份导出导入" },
  { id: "data-diagnostics", tab: "data", label: "排障诊断包" },
  { id: "chat.historyRetentionDays", tab: "chat", label: "归档历史保留天数" },
  { id: "webSearch.proxyUrl", tab: "webSearch", label: "搜索代理" },
  { id: "system.terminalShell", tab: "appearance", label: "终端解释器" },
  { id: "system.windowsShell", tab: "general", label: "Windows命令解释器" },
  { id: "system-logs", tab: "general", label: "日志目录" },
  { id: "updates.checkFrequency", tab: "about", label: "检查更新频率" },
  { id: "updates.skippedVersion", tab: "about", label: "跳过版本" },
  { id: "secrets-storage", tab: "secrets", label: "密钥加密迁移" },
  { id: "voice.inputEnabled", tab: "voice", label: "启用语音输入" },
  { id: "voice.asrProvider", tab: "voice", label: "听写提供商" },
  { id: "voice.language", tab: "voice", label: "识别语言" },
  { id: "voice.asrBaseUrl", tab: "voice", label: "听写服务地址" },
  { id: "voice.asrModel", tab: "voice", label: "听写模型" },
  { id: "voice.asrApiKeySecret", tab: "voice", label: "听写密钥名称" },
  { id: "voice.ttsProvider", tab: "voice", label: "朗读提供商" },
  { id: "voice.ttsVoice", tab: "voice", label: "浏览器音色" },
  { id: "voice.ttsRate", tab: "voice", label: "朗读速度" },
  { id: "voice.autoReadReplies", tab: "voice", label: "自动朗读回复" },
  { id: "voice.readNotifications", tab: "voice", label: "播报通知" },
  { id: "voice.ttsBaseUrl", tab: "voice", label: "朗读服务地址" },
  { id: "voice.ttsModel", tab: "voice", label: "朗读模型" },
  { id: "voice.ttsApiKeySecret", tab: "voice", label: "朗读密钥名称" },
  { id: "voice.ttsCloudVoice", tab: "voice", label: "云端音色" },
  { id: "voice.ttsStyle", tab: "voice", label: "朗读风格" },
  { id: "voice.allowLocalEndpoint", tab: "voice", label: "允许本机语音服务" },

  { id: "themes.lightPreset", tab: "themes", label: "浅色方案" },
  { id: "themes.darkPreset", tab: "themes", label: "深色方案" },

  { id: "keybindings.overrides", tab: "keybindings", label: "自定义快捷键" },

  { id: "tools.hashlineEdit", tab: "chat", label: "Hashline编辑" },
  { id: "tools.compressCommandOutput", tab: "tokenSavings", label: "命令输出压缩" },

  { id: "ui.visibleFeatures", tab: "appearance", label: "功能显隐" },
  { id: "ui.fontFamily", tab: "appearance", label: "界面字体" },
  { id: "ui.codeFontFamily", tab: "appearance", label: "代码字体" },
  { id: "ui.replyStyle", tab: "appearance", label: "回复排版" },
  { id: "ui.strongColor", tab: "appearance", label: "加粗颜色" },
  { id: "ui.showEditDiffPreview", tab: "appearance", label: "编辑差异预览" },
  { id: "ui.sidebarMode", tab: "appearance", label: "侧栏模式" },
  { id: "ui.sidebarWidth", tab: "appearance", label: "侧栏宽度" },
  { id: "ui.projectRecentLimit", tab: "appearance", label: "项目最近会话数" },
  { id: "ui.projectThreadSort", tab: "appearance", label: "项目会话排序" },
  { id: "ui.foldLeadThreads", tab: "appearance", label: "折叠子会话" },
  { id: "ui.showLineNumbers", tab: "appearance", label: "代码行号" },
  { id: "ui.wordWrap", tab: "appearance", label: "自动换行" },
  { id: "ui.terminalFontFamily", tab: "appearance", label: "终端字体" },
  { id: "ui.terminalFontSize", tab: "appearance", label: "终端字号" },
  { id: "ui.confirmStopRunningTerminal", tab: "appearance", label: "停止终端前确认" },

  { id: "chat.maxTurnMinutes", tab: "chat", label: "单轮时长上限（分钟）" },
  { id: "chat.maxTurnCostUsd", tab: "chat", label: "单轮费用上限（USD）" },
  { id: "chat.singleDollarMath", tab: "chat", label: "单美元符号公式" },
  { id: "chat.quickReplySuggestions", tab: "chat", label: "追问建议" },
  { id: "chat.selectionActions", tab: "chat", label: "划词动作" },
  { id: "chat.imageOffloadAt", tab: "chat", label: "保留最近图片数" },
  { id: "chat.autoArchiveInactiveDays", tab: "chat", label: "闲置自动归档天数" },
  { id: "chat.soundEffectsEnabled", tab: "chat", label: "流式音效" },
  { id: "chat.soundPreset", tab: "chat", label: "音效预设" },
  { id: "chat.soundVolume", tab: "chat", label: "音效音量" },

  { id: "general.language", tab: "general", label: "界面语言" },
  { id: "general.translateTargetLanguage", tab: "general", label: "翻译目标语言" },
  { id: "general.autoResumeRateLimit", tab: "general", label: "限流后自动续跑" },

  { id: "agents.enabled", tab: "agents", label: "启用智能体团队" },
  { id: "agents.subAgentsEnabled", tab: "agents", label: "启用子智能体" },
  { id: "agents.maxToolRounds", tab: "agents", label: "单轮工具步数" },
  { id: "agents.maxWorkersPerLead", tab: "agents", label: "每位Lead的Worker上限" },
  { id: "agents.workerReasoningEffort", tab: "agents", label: "Worker推理强度" },
  { id: "agents.codingAgentBackendId", tab: "agents", label: "编程智能体后端" },
  { id: "agents.externalEditor", tab: "agents", label: "外部编辑器" },
  { id: "projects.autoWorktree", tab: "projects", label: "自动创建Worktree" },
  { id: "projects.autoCleanWorktrees", tab: "projects", label: "自动清理Worktree" },
  { id: "projects.defaultCwd", tab: "projects", label: "默认聊天目录" },
  { id: "projects.worktreesDir", tab: "projects", label: "Worktree目录" },
  { id: "projects.showTemporaryProjects", tab: "projects", label: "显示临时项目" },
  { id: "git.commitMessageLanguage", tab: "git", label: "Git提交信息语言" },
  { id: "git.commitInstructions", tab: "git", label: "Git提交信息指令" },
  { id: "git.defaultRemote", tab: "git", label: "Git默认远程" },
  { id: "git.defaultBaseBranch", tab: "git", label: "Git默认基础分支" },
  { id: "git.branchPrefix", tab: "git", label: "Git分支前缀" },
  { id: "git.pushAfterCommit", tab: "git", label: "Git提交后自动推送" },
  { id: "git.appendVidecyBadge", tab: "git", label: "Videcy署名徽章" },
  { id: "git.ignoreMode", tab: "git", label: "Git快照忽略规则" },
  { id: "webSearch.engine", tab: "webSearch", label: "网络搜索引擎" },
  { id: "webSearch.apiKeySecret", tab: "webSearch", label: "搜索密钥名称" },
  { id: "webSearch.mcpServer", tab: "webSearch", label: "MCP搜索服务器" },
  { id: "webSearch.mcpTool", tab: "webSearch", label: "MCP搜索工具" },
  { id: "agents", tab: "agents", label: "智能体团队 专家花名册" },
  { id: "remoteHosts", tab: "remoteHosts", label: "远程主机 SSH 云电脑" },
  { id: "projects", tab: "projects", label: "项目 置顶引用" },
  { id: "skills", tab: "skills", label: "技能 目录 同步外部CLI" },
  { id: "mcp", tab: "mcp", label: "MCP 服务器 模板" },
  { id: "scheduler", tab: "scheduler", label: "定时任务 调度" },
  { id: "plugins", tab: "plugins", label: "插件 Plugin Studio" },
  { id: "webSearch", tab: "webSearch", label: "网络搜索" },
  { id: "git", tab: "git", label: "Git" },
  { id: "security.highRiskOnly", tab: "general", label: "仅询问高危命令" },
  { id: "chat.skillModel", tab: "chat", label: "技能模型" },
  { id: "chat.listUnpickedSkills", tab: "chat", label: "列出未选中技能" },
  { id: "chat.defaultSkillSelection", tab: "chat", label: "默认技能选择" },
  { id: "chat.codexEphemeralScheduled", tab: "chat", label: "Codex定时任务临时会话" },
  { id: "memory.source", tab: "memory", label: "记忆来源" },
  { id: "general.defaultBackendId", tab: "general", label: "默认后端" },
  { id: "security.defaultToolMode", tab: "general", label: "工具权限模式" },
  { id: "security.autoApproveTools", tab: "general", label: "自动批准工具" },
  { id: "general.confirmSessionDelete", tab: "general", label: "删除会话前确认" },
  { id: "chat.newChatModel", tab: "chat", label: "新对话模型" },
  { id: "chat.defaultReasoningEffort", tab: "chat", label: "推理强度" },
  { id: "chat.isolatedByDefault", tab: "chat", label: "默认隔离会话" },
  { id: "chat.showSuggestionsOnEmpty", tab: "chat", label: "空会话推荐提示词" },
  { id: "chat.temperature", tab: "chat", label: "温度" },
  { id: "chat.maxTokens", tab: "chat", label: "最大输出 Token" },
  { id: "chat.streamResponse", tab: "chat", label: "流式回复" },
  { id: "chat.enableMarkdown", tab: "chat", label: "渲染 Markdown" },
  { id: "chat.showTokenUsage", tab: "chat", label: "显示 Token 用量" },
  { id: "chat.autoCollapseReasoning", tab: "chat", label: "自动折叠思考过程" },
  { id: "chat.followUpBehavior", tab: "chat", label: "运行中追问 · 排队或插队" },
  { id: "chat.sendShortcut", tab: "chat", label: "发送快捷键" },
  { id: "general.theme", tab: "appearance", label: "主题" },
  { id: "general.fontSize", tab: "appearance", label: "字号" },
  { id: "general.density", tab: "appearance", label: "密度" },
  { id: "ui.chatWidth", tab: "appearance", label: "对话宽度" },
  { id: "ui.toolCardDefaultExpand", tab: "appearance", label: "工具卡片展开方式" },
  { id: "models.toolModel", tab: "general", label: "工具模型" },
  { id: "models.toolModelReasoning", tab: "general", label: "工具模型推理强度" },
  { id: "models.titleInstructions", tab: "general", label: "标题生成规则" },
  { id: "models.autoUpdateTitle", tab: "general", label: "多轮对话自动更新标题" },
  { id: "models.visionFallbackModel", tab: "general", label: "视觉转写模型" },
  { id: "chat.fallbackModels", tab: "chat", label: "备用模型" },
  { id: "chat.defaultToolSelection", tab: "chat", label: "工具选择" },
  { id: "chat.autoSelectWaitSeconds", tab: "chat", label: "自动选择等待秒数" },
  { id: "chat.autoCompactEnabled", tab: "chat", label: "自动压缩" },
  { id: "chat.autoCompactThreshold", tab: "chat", label: "压缩阈值（%）" },
  { id: "chat.autoCompactKeepRecent", tab: "chat", label: "保留最近消息数" },
  { id: "chat.autoCompactSummaryModel", tab: "chat", label: "摘要模型" },
  { id: "chat.acpIdleTimeoutMinutes", tab: "chat", label: "ACP空闲分钟数" },
  { id: "chat.acpMaxIdleSessions", tab: "chat", label: "ACP最大空闲会话数" },
  { id: "chat.codexEphemeralChats", tab: "chat", label: "Codex临时会话" },
  { id: "chat.acpIdleSleepEnabled", tab: "general", label: "ACP空闲休眠" },
  { id: "memory.enabled", tab: "memory", label: "启用长期记忆" },
  { id: "memory.autoRetrieve", tab: "memory", label: "自动召回" },
  { id: "memory.maxRetrievedMemories", tab: "memory", label: "最多召回条数" },
  { id: "memory.maxChars", tab: "memory", label: "记忆字符预算" },
  { id: "usage", tab: "usage", label: "使用量 · 费用与 Token" },
  { id: "providers", tab: "providers", label: "提供商 · API Key" },
  { id: "prompts", tab: "prompts", label: "提示词模板与变量" },
  { id: "secrets", tab: "secrets", label: "密钥与备注" },
  { id: "memory", tab: "memory", label: "记忆" },
  { id: "hooks", tab: "hooks", label: "钩子与日志" },
  { id: "keybindings", tab: "keybindings", label: "快捷键" },
  { id: "about", tab: "about", label: "关于 · 版本与反馈 GitHub" },
];
export function searchSettingItems(query: string) {
  const term = query.trim().toLowerCase();
  return SETTINGS_ITEM_REGISTRY.filter((item) => (item.label + " " + item.id).toLowerCase().includes(term));
}


const bounded =
  (max: number): Check =>
  (v) =>
    typeof v === "string" && v.length <= max && !/[\x00-\x1f\x7f-\x9f]/.test(v);
const timestamp: Check = (v) => v === null || integer(0, Number.MAX_SAFE_INTEGER)(v);
export const validateProxyPatch = validator<NetworkProxySettings>({
  enabled: bool,
  type: oneOf("direct", "system", "http", "https"),
  host: (v) =>
    typeof v === "string" &&
    bounded(255)(v) &&
    (!v || (/^[\w.-]+$|^\[[a-f0-9:]+\]$/i.test(v) && URL.canParse("http://" + v))),
  port: (v) => v === null || integer(1, 65535)(v),
  username: bounded(128),
  passwordSecret: (v) => typeof v === "string" && (!v || /^[A-Z_][A-Z0-9_]{0,63}$/.test(v)),
  noProxy: (v) => typeof v === "string" && bounded(2000)(v) && !/[@?#\\]|:\/\//.test(v),
});
export const validateNetworkPatch = validator<NetworkSettings>({
  remoteAccessEnabled: bool,
  bindHost: (v) => typeof v === "string" && (v === "" || (v.includes(":")
    ? /^[a-fA-F0-9:.]+$/.test(v) && URL.canParse("http://[" + v + "]")
    : v.split(".").length === 4 && v.split(".").every(n => /^(0|[1-9][0-9]{0,2})$/.test(n) && Number(n) <= 255))),
  proxy: (v) => !!validateProxyPatch(v),
  timeoutMs: integer(5000, 120000),
  retryAttempts: integer(0, 5),
  llmTimeoutMs: integer(10000, 1800000),
  streamIdleTimeoutMs: integer(0, 600000),
  toolModelTimeoutMs: integer(5000, 120000),
  requestLog: bool,
  customUserAgent: bounded(256),
  preferIpv4: bool,
  caCertPath: bounded(1024),
});
export const validateDataPatch = validator<DataSettings>({
  syncEnabled: bool,
  syncDir: bounded(1024),
  lastSyncedAt: timestamp,
});
export const validateSystemPatch = validator<SystemSettings>({
  windowsShell: oneOf("auto", "gitbash", "powershell", "cmd"),
  terminalShell: (v) => typeof v === "string" && bounded(512)(v) && !/[|&;<>\x60$"'*?]/.test(v),
});
export const validateDesktopPatch = validator<DesktopSettings>({
  keepAwakeWhileRunning: bool,
  launchAtLogin: bool,
  startMinimized: bool,
  minimizeToTray: bool,
  closeToTray: bool,
  hideTrayIcon: bool,
  appIcon: oneOf("default", "slate"),
  trayIconStyle: oneOf("original", "monochrome"),
});
export const validateUpdatesPatch = validator<UpdatesSettings>({
  checkFrequency: oneOf("manual", "daily", "weekly"),
  skippedVersion: bounded(64),
  lastCheckedAt: timestamp,
});
