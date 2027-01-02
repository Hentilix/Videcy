import { useContext, useLayoutEffect, useState } from "react";
import { display, KeybindingRegistry, recordBinding, conflict } from "../../keybindings";
import { PreferenceContext, SendShortcutSelect } from "../controls";
export function KeybindingsSection() {
  const { settings, change, reset } = useContext(PreferenceContext)!;
  const { overrides } = settings.keybindings;
  const [query, setQuery] = useState("");
  const [recording, record] = useState("");
  const [warning, warn] = useState("");
  const [collision, setCollision] = useState("");
  function start(id: string) {
    record(id);
    warn("");
    setCollision("");
  }
  function save(id: string, key?: string) {
    const next = { ...overrides };
    if (key === undefined) delete next[id];
    else next[id] = key;
    const other = conflict(next, id, key ?? KeybindingRegistry.find((x) => x[0] === id)![1]);
    if (other) {
      setCollision(other[0]);
      warn("与「" + other[3] + "」冲突");
      return;
    }
    start("");
    change("keybindings", { overrides: next });
  }
  useLayoutEffect(() => {
    if (!recording) return;
    function capture(e: KeyboardEvent) {
      if (e.keyCode === 229 || e.isComposing) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape") return start("");
      if (e.key === "Delete") return save(recording, "");
      const key = recordBinding(e);
      if (key) save(recording, key);
      else if (e.key === "Enter") warn("Enter 为固定系统键");
    }
    document.addEventListener("keydown", capture, true);
    return () => document.removeEventListener("keydown", capture, true);
  });
  const groups = [...new Set(KeybindingRegistry.map((row) => row[2]))]
    .map((group) => [
      group,
      KeybindingRegistry.filter(
        ([id, key, g, label]) =>
          g === group && [label, id, overrides[id] ?? key].join(" ").toLowerCase().includes(query.toLowerCase()),
      ),
    ] as const)
    .filter(([, rows]) => rows.length > 0);
  return (
    <div className="settings-stack">
      <SendShortcutSelect />
      <p>⌘ 表示 Ctrl（macOS 为 Command），⌥ 表示 Alt，⇧ 表示 Shift。点击键位录制，Delete 清除，Esc 取消。</p>
      <div className="settings-toolbar">
        <input
          type="search"
          placeholder="搜索动作或快捷键"
          value={query}
          onChange={(e) => {
            start("");
            setQuery(e.target.value);
          }}
        />
        <button
          className="btn"
          onClick={() => {
            start("");
            reset({ namespace: "keybindings" });
          }}
        >
          恢复全部快捷键
        </button>
      </div>
      {warning && <p role="alert">{warning}</p>}
      {!groups.length && <p className="settings-empty">未找到匹配的快捷键</p>}
      <table data-setting="keybindings.overrides">
        {groups.map(([group, rows]) => (
          <tbody key={group}>
            <tr>
              <th colSpan={3}>{group}</th>
            </tr>
            {rows.map(([id, key, , label]) => {
              const value = overrides[id] ?? key;
              return (
                <tr key={id} data-binding={id} data-conflict={collision === id || (!!warning && recording === id)}>
                  <td>{label}</td>
                  <td>
                    <button
                      className="btn"
                      data-action="record"
                      aria-pressed={recording === id}
                      onClick={() => start(recording === id ? "" : id)}
                    >
                      <kbd>{recording === id ? "请按键…" : display(value) || "未绑定"}</kbd>
                    </button>
                  </td>
                  <td>
                    <button className="btn btn-ghost" onClick={() => save(id, "")}>
                      清除
                    </button>
                    <button className="btn btn-ghost" disabled={!Object.hasOwn(overrides, id)} onClick={() => save(id)}>
                      恢复默认
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        ))}
        <tbody>
          <tr>
            <th>固定系统键</th>
            <td colSpan={2}>Esc 逐层关闭 · @ 文件 · / 命令</td>
          </tr>
          <tr>
            <td>发送消息 / 换行</td>
            <td colSpan={2}>
              {settings.chat.sendShortcut === "enter"
                ? "Enter 发送，Shift+Enter 换行"
                : "⌘Enter 发送，Enter / Shift+Enter 换行"}{" "}
              · ⌘⇧Enter 插队
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  );
}
