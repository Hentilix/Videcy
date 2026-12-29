import type { SendShortcut } from "../../../core/types";
import { SendShortcutSelect } from "../controls";

const shortcuts = [
  ["⌘⇧K", "任务看板 (Board)"],
  ["⌘K", "命令面板"],
  ["⌘,", "设置中心"],
  ["⌘⇧F", "搜索历史消息"],
  ["⌘B", "切换侧边栏"],
  ["⌘⌥⇧A", "切换主题"],
  ["⌘⇧I", "上下文检查器"],
  ["⌘⇧E", "工作区文件"],
  ["⌘⌥S", "侧边问答 (Side Chat)"],
  ["⌘⇧Enter", "运行中立即插队 (Steer)"],
  ["⌘S", "暂存或恢复草稿"],
  ["⌘⇧P", "收藏或取消收藏"],
  ["Enter", "发送消息"],
  ["Shift+Enter", "换行"],
  ["@", "补全工作区文件"],
  ["/", "补全模板或输入命令"],
  ["↑ / ↓", "选择候选项"],
  ["Enter / Tab", "插入补全内容"],
  ["Esc", "关闭最上层弹窗或取消编辑"],
];

export function KeybindingsSection({ shortcut }: { shortcut: SendShortcut }) {
  return (
    <>
      <SendShortcutSelect />
      <p>Windows / Linux 使用 Ctrl 代替 ⌘，Alt 代替 ⌥。⇧ 表示 Shift。</p>
      <table>
        <tbody>
          {shortcuts.map(([key, label]) => {
            const binding =
              shortcut === "enter"
                ? key
                : label === "发送消息"
                  ? "⌘Enter"
                  : label === "换行"
                    ? "Enter / Shift+Enter"
                    : key;
            return (
              <tr key={label}>
                <td>{label}</td>
                <td>
                  <kbd>{binding}</kbd>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </>
  );
}
