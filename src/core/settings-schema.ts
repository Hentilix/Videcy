import type { GeneralSettings, ChatSettings, UiSettings, SecuritySettings, ThemeMode } from "./types";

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
  return THEME_MODES.some(mode => mode === value);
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
};
export const DEFAULT_UI_SETTINGS: UiSettings = { chatWidth: "narrow", toolCardDefaultExpand: "auto" };
export const DEFAULT_SECURITY_SETTINGS: SecuritySettings = { defaultToolMode: "auto", autoApproveTools: false };
export const SETTINGS_DEFAULTS = {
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
