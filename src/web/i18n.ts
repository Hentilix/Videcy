import type { UiLanguage, TranslateTargetLanguage } from "../core/types";
const words = {
  settings: ["设置中心", "Settings"],
  settingsSections: ["设置分区", "Settings sections"],
  closeSettings: ["关闭设置", "Close settings"],
  more: ["更多", "More"],
  back: ["返回", "Back"],
  resetPage: ["恢复本页默认", "Reset page"],
  searchResults: ["搜索结果", "Search results"],
  emptySearch: ["未找到匹配的设置", "No matching settings"],
  newProvider: ["新建提供商", "New provider"],
  fillVariables: ["填写变量", "Fill variables"],
  readOnly: ["只读模式 · {error}。部分设置显示默认值。", "Read only · {error}. Some settings show default values."],
  reloadSettings: ["重新读取", "Reload settings"],
  confirm: ["确认", "Confirm"],
  cancel: ["取消", "Cancel"],
  confirmReset: ["确认恢复", "Confirm reset"],
  resetAllPrompt: ["恢复全部偏好？将保留密钥、提供商、模板和会话。", "Reset all preferences? Secrets, providers, templates and sessions will be kept."],
  resetPagePrompt: ["恢复本页所有默认设置？", "Restore all defaults on this page?"],
  basicConfig: ["基本配置", "Basic configuration"],
  capabilities: ["能力与窗口", "Capabilities and context"],
  pricing: ["费用 · USD / 百万 Token", "Pricing · USD per million tokens"],
  extraBody: ["附加请求参数 · JSON", "Extra request parameters · JSON"],
  storage: ["存储与加密", "Storage and encryption"],
  editSecret: ["新增或更新密钥", "Add or update a secret"],
  savedSecrets: ["已保存密钥", "Saved secrets"],
  emptySecrets: ["暂无已保存的密钥", "No saved secrets"],
  hookConfig: ["触发条件与动作", "Triggers and actions"],
  hooks: ["钩子列表", "Hooks"],
  emptyHooks: ["暂无钩子", "No hooks configured"],
  hookLogs: ["最近执行日志", "Recent executions"],
  emptyLogs: ["暂无执行记录", "No executions yet"],
  send: ["发送", "Send"],
  search: ["搜索设置", "Search settings"],
  favorite: ["收藏", "Favorite"],
  pin: ["固定", "Pin"],
  outline: ["对话目录", "Outline"],
  files: ["文件", "Files"],
  changes: ["变更", "Changes"],
  commit: ["提交", "Commit"],
  terminal: ["终端", "Terminal"],
  browser: ["浏览器", "Browser"],
  artifacts: ["产物", "Artifacts"],
  sidechat: ["旁聊", "Side chat"],
  "run-action": ["运行动作", "Run action"],
  "message-count": ["{count} 条消息", "{count} messages"],
};
export function resolveUiLanguage(value: UiLanguage = "zh-CN", browser = globalThis.navigator?.language) {
  return value === "auto" ? (browser?.startsWith("zh") ? "zh-CN" : "en-US") : value;
}
export function t(lang: UiLanguage, key: keyof typeof words, vars: Record<string, string | number> = {}) {
  return words[key][resolveUiLanguage(lang) === "zh-CN" ? 0 : 1].replace(/\{(\w+)\}/g, (_, name) => String(vars[name]));
}
export function selectionPrompt(prompt: string, selection: string, target: TranslateTargetLanguage, lang: UiLanguage) {
  return prompt.replace(/\{\{(selection|targetLanguage)\}\}/g, (_, name) =>
    name === "selection" ? selection : target === "auto" ? resolveUiLanguage(lang) : target,
  );
}
