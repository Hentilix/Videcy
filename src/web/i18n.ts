import type { UiLanguage, TranslateTargetLanguage } from "../core/types";
const words = {
  settings: ["设置中心", "Settings"],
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
