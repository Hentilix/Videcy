import type {
  AgentsSettings,
  ProjectsSettings,
  GitSettings,
  WebSearchSettings,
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
  defaultBackendId: "local:harness",
  theme: "light",
  fontSize: "md",
  density: "comfortable",
  confirmSessionDelete: true,
};
export const DEFAULT_CHAT_SETTINGS: ChatSettings = {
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
  codexEphemeralChats: false,
};
export const DEFAULT_UI_SETTINGS: UiSettings = { chatWidth: "narrow", toolCardDefaultExpand: "auto" };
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
  engine: "duckduckgo",
  apiKeySecret: "",
  mcpServer: "",
  mcpTool: "",
};
export const SETTINGS_DEFAULTS = {
  agents: DEFAULT_AGENTS_SETTINGS,
  projects: DEFAULT_PROJECTS_SETTINGS,
  git: DEFAULT_GIT_SETTINGS,
  webSearch: DEFAULT_WEBSEARCH_SETTINGS,

  models: DEFAULT_MODELS_SETTINGS,
  memory: DEFAULT_MEMORY_SETTINGS,
  general: DEFAULT_GENERAL_SETTINGS,
  chat: DEFAULT_CHAT_SETTINGS,
  ui: DEFAULT_UI_SETTINGS,
  security: DEFAULT_SECURITY_SETTINGS,
};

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
  engine: oneOf("duckduckgo", "tavily", "brave", "serper", "mcp"),
  apiKeySecret: (v) => plain(v) && (!v || /^[A-Za-z_][A-Za-z0-9_]*$/.test(v)),
  mcpServer: plain,
  mcpTool: plain,
});
export const validateMemoryPatch = validator<MemorySettings>({
  enabled: bool,
  autoRetrieve: bool,
  maxRetrievedMemories: integer(1, 20),
  source: (v) => plain(v) && /^(builtin|mcp:[a-zA-Z0-9_.-]+)$/.test(v),
  maxChars: integer(200, 12000),
});
export const validateChatPatch = validator<ChatSettings>({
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
  codexEphemeralChats: bool,
  sendShortcut: oneOf("enter", "mod+enter"),
});
export const validateUiPatch = validator<UiSettings>({
  chatWidth: oneOf("narrow", "standard", "wide", "full"),
  toolCardDefaultExpand: oneOf("auto", "always", "never"),
});
export const validateSecurityPatch = validator<SecuritySettings>({
  defaultToolMode: oneOf("ask", "auto", "bypass"),
  highRiskOnly: bool,
  autoApproveTools: bool,
});
export const decodeGeneral = (v: unknown) => ({ ...DEFAULT_GENERAL_SETTINGS, ...validateGeneralPatch(v) });
export const decodeChat = (v: unknown) => ({ ...DEFAULT_CHAT_SETTINGS, ...validateChatPatch(v) });
export const decodeUi = (v: unknown) => ({ ...DEFAULT_UI_SETTINGS, ...validateUiPatch(v) });
export const decodeSecurity = (v: unknown) => ({ ...DEFAULT_SECURITY_SETTINGS, ...validateSecurityPatch(v) });

const variable = /\{\{\s*([\p{L}_][\p{L}\p{N}_.-]*)\s*\}\}/gu;
export function extractPromptVariables(text: string) {
  return [...new Set(Array.from(text.matchAll(variable), (m) => m[1]))];
}
export function resolvePromptTemplate(text: string, values: Record<string, string>) {
  return text.replace(variable, (raw, name) => (Object.hasOwn(values, name) ? values[name] : raw));
}

export type SettingsTab =
  | "agents"
  | "projects"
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
