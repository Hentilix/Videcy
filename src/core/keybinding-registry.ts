export const KeybindingRegistry = [
  ["newChat", "Mod+N", "对话", "当前工作区新建对话"],
  ["newChatNoProject", "Mod+Alt+N", "对话", "全局默认目录新建无分组对话"],
  ["newLocalChat", "Mod+Shift+N", "对话", "新建本地对话"],
  ["openSearch", "Mod+Shift+F", "对话", "打开命令面板历史消息搜索"],
  ["nextThread", "Ctrl+Tab", "对话", "切换侧栏下一个可见会话"],
  ["prevThread", "Ctrl+Shift+Tab", "对话", "切换侧栏上一个可见会话"],
  ["goBack", "Mod+[", "对话", "导航历史后退"],
  ["goForward", "Mod+]", "对话", "导航历史前进"],
  ["favoriteThread", "Mod+Shift+P", "对话", "切换当前会话收藏"],
  ["copyThreadRef", "Mod+Alt+C", "对话", "复制当前会话引用"],
  ["regenerateTitle", "Mod+Alt+R", "对话", "重新生成标题"],
  ["previousTurn", "Mod+Alt+ArrowUp", "对话", "上一轮提问"],
  ["nextTurn", "Mod+Alt+ArrowDown", "对话", "下一轮提问"],
  ["toggleSideChat", "Mod+Alt+S", "对话", "开关旁聊面板"],
  ["archiveAndNext", "Mod+Alt+D", "对话", "归档当前会话并跳转下一会话"],
  ["archiveThread", "Mod+Shift+A", "对话", "归档当前会话"],
  ["deleteThread", "Mod+Shift+Backspace", "对话", "删除当前会话"],
  ["retryInterruptedTurn", "Mod+Shift+Y", "对话", "重试最后一条中断/失败回复或重发最近提问"],
  ["openSettings", "Mod+,", "应用", "打开/关闭设置中心"],
  ["commandPalette", "Mod+K", "应用", "打开/关闭命令面板"],
  ["chooseTheme", "Mod+Alt+A", "应用", "打开命令面板主题快选列表"],
  ["cycleTheme", "Mod+Alt+Shift+A", "应用", "循环切换亮/暗主题"],
  ["openUsage", "Mod+U", "应用", "使用量"],
  ["toggleSidebar", "Mod+B", "侧栏与面板", "折叠/展开左侧边栏"],
  ["toggleWorkspacePanel", "Mod+Shift+E", "侧栏与面板", "开关右侧工作区产物面板"],
  ["maximizeWorkspacePanel", "Mod+Alt+F", "侧栏与面板", "工作区面板铺满窗口 / 还原"],
  ["toggleTerminal", "Mod+J", "侧栏与面板", "切换至右侧终端页"],
  ["toggleChanges", "Mod+D", "侧栏与面板", "切换至右侧 Git 变更页"],
  ["togglePreview", "Mod+Shift+J", "侧栏与面板", "切换至右侧实时预览页"],
  ["toggleBoard", "Mod+Shift+K", "侧栏与面板", "任务看板"],
  ["toggleInspector", "Mod+Shift+I", "侧栏与面板", "上下文检查器"],
  ["findFile", "Mod+P", "项目", "打开产物 Files 页并聚焦文件过滤输入框"],
  ["switchBranch", "Mod+Shift+G", "项目", "切换分支"],
  ["searchInProject", "Mod+Alt+P", "项目", "打开产物 Files 页并聚焦项目文本搜索框"],
  ["openInEditor", "Mod+O", "项目", "在编辑器打开"],
  ["previousWorktree", "Mod+Alt+W", "项目", "切换至上一个受管 Worktree 会话/路径"],
  ["runLastAction", "Mod+Shift+R", "项目", "重跑当前工作区最近一次终端命令"],
  ["toggleVoiceInput", "Mod+Shift+V", "输入", "切换语音听写"],
  ["stashMessage", "Mod+S", "输入", "暂存/恢复草稿"],
  ["chooseModel", "Mod+Shift+M", "输入", "打开模型选择器"],
  ["cycleReasoningEffort", "Mod+Alt+E", "输入", "步进当前会话推理强度"],
  ["selectProject", "Mod+Shift+X", "输入", "展开工作目录选择器菜单"],
  ["focusInput", "Mod+L", "输入", "聚焦输入框"],
] as const;
export type Overrides = Record<string, string>;
export const keyPattern =
  /^(?:(?:Mod|Ctrl)\+)?(?:Alt\+)?(?:Shift\+)?(?:[A-Z0-9,.[\]\/;='\x60-]|F(?:[1-9]|1[0-2])|Arrow(?:Left|Right|Up|Down)|Backspace|Tab|Space|Home|End|PageUp|PageDown)$/;
export const physical = (key: string) => key.replace(/^Ctrl\+/, "Mod+");
export function conflict(overrides: Overrides, id: string, key: string) {
  return (
    key &&
    KeybindingRegistry.find(([other, value]) => other !== id && physical(overrides[other] ?? value) === physical(key))
  );
}
export function validOverrides(v: unknown): v is Overrides {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const entries = Object.entries(v);
  if (!entries.every(([id, key]) =>
    KeybindingRegistry.some(([name]) => name === id) && typeof key === "string" && (!key || keyPattern.test(key))
  )) return false;
  return entries.every(([id, key]) => !conflict(v as Overrides, id, key));
}

export function display(key: string) {
  return key.replace("Mod+", "⌘").replace("Alt+", "⌥").replace("Shift+", "⇧");
}
