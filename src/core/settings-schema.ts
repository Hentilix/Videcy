import type {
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
  codexEphemeralChats: false,
};
export const DEFAULT_UI_SETTINGS: UiSettings = { chatWidth: "narrow", toolCardDefaultExpand: "auto" };
export const DEFAULT_SECURITY_SETTINGS: SecuritySettings = { defaultToolMode: "auto", autoApproveTools: false };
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
  maxChars: 2400,
};
export const SETTINGS_DEFAULTS = {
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
export const validateMemoryPatch = validator<MemorySettings>({
  enabled: bool,
  autoRetrieve: bool,
  maxRetrievedMemories: integer(1, 20),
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
  codexEphemeralChats: bool,
  sendShortcut: oneOf("enter", "mod+enter"),
});
export const validateUiPatch = validator<UiSettings>({
  chatWidth: oneOf("narrow", "standard", "wide", "full"),
  toolCardDefaultExpand: oneOf("auto", "always", "never"),
});
export const validateSecurityPatch = validator<SecuritySettings>({
  defaultToolMode: oneOf("ask", "auto", "bypass"),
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
