import { t } from "../../i18n";
import { useState, useEffect, useRef, useContext } from "react";
import type { SettingsModalProps } from "../../SettingsModal";
import { type Ask, resource, changedFields, SettingGroup, PreferenceContext } from "../controls";
import type { LifecycleHookRecord, HookLogRecord } from "../../../core/types";
type SectionProps = Pick<SettingsModalProps, "activeWorkspace" | "activeSessionId" | "onResourceWrite"> & {
  ask: Ask;
  revision: number;
  setLoaded: React.Dispatch<React.SetStateAction<SettingsModalProps["resourceVersions"]>>;
  submit: (write: () => Promise<void>) => Promise<void>;
};

export function HooksSection({
  ask,
  editor,
  open,
  activeWorkspace,
  activeSessionId,
  submit,
  revision,
  setLoaded,
  onResourceWrite,
}: SectionProps & { editor?: string; open: (name?: string) => void }) {
  const blank = {
    matcher: "",
    name: "",
    event: "before_run",
    actionType: "inject_prompt",
    workspaceFilter: "",
    command: "",
    promptText: "",
    timeoutMs: "5000",
    enabled: true,
  };
  const lang = useContext(PreferenceContext)!.settings.general.language;
  const [draft, setDraft] = useState(blank);
  const original = useRef(blank);
  const [editing, setEditing] = useState<string>();
  const [hooks, setHooks] = useState<LifecycleHookRecord[]>([]);
  const [logs, setLogs] = useState<HookLogRecord[]>([]);
  const [loadError, setLoadError] = useState("");
  const [reload, refresh] = useState(0);
  useEffect(() => {
    let current = true;
    setLoadError("");
    Promise.all([
      resource<{ hooks: LifecycleHookRecord[] }>("hooks"),
      resource<{ logs: HookLogRecord[] }>("hooks/logs?limit=20"),
    ])
      .then(
        ([records, recent]) => {
          if (!current) return;
          setHooks(records.hooks);
          setLogs(recent.logs);
        },
        (error) => {
          if (current) setLoadError(error.message);
        },
      )
      .finally(() => {
        if (current) setLoaded((prev) => ({ ...prev, hooks: revision }));
      });
    return () => {
      current = false;
    };
  }, [revision, reload]);
  function edit(h?: LifecycleHookRecord) {
    open(h ? "编辑钩子" : "新建钩子");
    setEditing(h?.id);
    original.current = h
      ? {
          matcher: h.matcher ?? "",
          name: h.name,
          event: h.event,
          actionType: h.actionType,
          workspaceFilter: h.workspaceFilter ?? "",
          promptText: h.promptText ?? "",
          command: h.command ?? "",
          timeoutMs: String(h.timeoutMs),
          enabled: h.enabled,
        }
      : blank;
    setDraft(original.current);
  }
  function write(method: string, id?: string, body?: object) {
    void submit(async () => {
      await onResourceWrite("hooks", method, id, body);
      if (id === editing || !id) open();
    });
  }
  const inject = draft.actionType === "inject_prompt";
  function saveHook() {
    const patch = editing ? changedFields(draft, original.current) : draft;
    write(editing ? "PUT" : "POST", editing, {
      ...patch,
      timeoutMs: patch.timeoutMs === undefined ? undefined : Number(patch.timeoutMs),
      command: inject ? undefined : patch.command,
      promptText: inject ? patch.promptText : undefined,
    });
  }
  function HookEditorView() {
    return (
      <SettingGroup title={t(lang, "hookConfig")}>
        <div className="settings-stack">
          {loadError && <div role="alert">{loadError}</div>}
          {editing && (
            <small data-hook={editing}>
              当前状态 · {hooks.find((h) => h.id === editing)?.enabled ? "启用中" : "未启用"}
            </small>
          )}
          <div className="settings-grid">
            <label>
              正则匹配
              <input
                className="settings-mono"
                name="matcher"
                value={draft.matcher}
                maxLength={256}
                placeholder="工具名、提示词或工作区路径"
                onChange={(e) => setDraft({ ...draft, matcher: e.target.value })}
              />
            </label>
            <label>
              名称
              <input
                name="name"
                value={draft.name}
                maxLength={120}
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
              />
            </label>
            <label>
              触发事件
              <select
                name="event"
                value={draft.event}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    event: e.target.value,
                    actionType: e.target.value === "before_run" ? draft.actionType : "command",
                  })
                }
              >
                <option value="before_run">运行前</option>
                <option value="after_run">运行后</option>
                <option value="tool_before">工具执行前</option>
                <option value="tool_after">工具成功</option>
                <option value="tool_error">工具失败</option>
                <option value="session_created">创建会话后</option>
                <option value="after_compact">压缩后</option>
              </select>
            </label>
            <label>
              动作
              <select
                name="actionType"
                value={draft.actionType}
                onChange={(e) => setDraft({ ...draft, actionType: e.target.value })}
              >
                <option value="inject_prompt" disabled={draft.event !== "before_run"}>
                  注入提示词
                </option>
                <option value="command">执行命令</option>
              </select>
            </label>
          </div>
          <label>
            工作区目录（含子目录）
            <input
              className="settings-mono"
              name="workspaceFilter"
              value={draft.workspaceFilter}
              placeholder="留空匹配全部工作区"
              onChange={(e) => setDraft({ ...draft, workspaceFilter: e.target.value })}
            />
          </label>
          {inject ? (
            <label>
              提示词
              <textarea
                name="promptText"
                value={draft.promptText}
                rows={4}
                maxLength={8000}
                onChange={(e) => setDraft({ ...draft, promptText: e.target.value })}
              />
            </label>
          ) : (
            <label>
              命令 · 以本机权限运行，仅填写可信命令
              <textarea
                className="settings-mono"
                name="command"
                value={draft.command}
                rows={3}
                maxLength={2000}
                onChange={(e) => setDraft({ ...draft, command: e.target.value })}
              />
            </label>
          )}
          <div className="settings-row">
            <label>
              超时（毫秒）
              <input
                type="number"
                name="timeoutMs"
                min={100}
                max={15000}
                value={draft.timeoutMs}
                onChange={(e) => setDraft({ ...draft, timeoutMs: e.target.value })}
              />
            </label>
            <label className="settings-check">
              <input
                type="checkbox"
                name="enabled"
                checked={draft.enabled}
                onChange={(e) => setDraft({ ...draft, enabled: e.target.checked })}
              />
              启用
            </label>
            <button className="btn btn-primary" data-action="save-hook" onClick={saveHook}>
              保存钩子
            </button>
            {editing && (
              <button className="btn" onClick={() => open()}>
                取消编辑
              </button>
            )}
          </div>
        </div>
      </SettingGroup>
    );
  }
  if (editor) return HookEditorView();
  return (
    <div className="settings-stack">
      <div className="settings-toolbar">
        <button className="btn btn-primary" data-action="add-hook" onClick={() => edit()}>
          添加钩子
        </button>
        <button className="btn" onClick={() => refresh((n) => n + 1)}>
          重载
        </button>
        <a className="btn" download="hooks.json" href="/api/hooks/export">
          导出 JSON
        </a>
        <label className="btn">
          导入
          <input
            hidden
            type="file"
            accept=".json"
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (file)
                ask(
                  "导入的命令将以本机权限运行，确认来源可信？",
                  () =>
                    void submit(async () => {
                      const { hooks } = JSON.parse(await file.text());
                      await onResourceWrite("hooks", "POST", "import", { hooks });
                    }),
                );
            }}
          />
        </label>
      </div>
      <details className="settings-details">
        <summary>协议说明</summary>
        <p>
          命令读取 VIDECY_HOOK_EVENT、VIDECY_WORKSPACE、VIDECY_SESSION_ID 和
          VIDECY_TOOL_NAME。工具执行前超时或非零退出会阻止调用。仅运行前可注入提示词。
        </p>
      </details>
      {loadError && <div role="alert">{loadError}</div>}
      <SettingGroup title={t(lang, "hooks")}>
        {!loadError && !hooks.length && <p className="settings-empty">{t(lang, "emptyHooks")}</p>}
        {hooks.map((h) => (
          <div className="setting-row" data-hook={h.id} key={h.id}>
            <div>
              <strong>{h.name}</strong>
              <small>
                <code>
                  {[h.event, h.matcher, h.actionType, h.workspaceFilter || "全部工作区"].filter(Boolean).join(" · ")}
                </code>
              </small>
            </div>
            <div className="settings-toolbar">
              <button
                className="btn"
                data-action="toggle-hook"
                onClick={() => write("PUT", h.id, { enabled: !h.enabled })}
              >
                {h.enabled ? "停用" : "启用"}
              </button>
              <button
                className="btn"
                data-action="test-hook"
                onClick={() =>
                  write("POST", h.id + "/test", {
                    sessionId: activeSessionId,
                    workspacePath: activeWorkspace,
                  })
                }
              >
                测试触发
              </button>
              <button className="btn" data-action="edit-hook" onClick={() => edit(h)}>
                编辑
              </button>
              <button
                className="btn btn-danger"
                data-action="delete-hook"
                onClick={() => ask("删除钩子「" + h.name + "」？", () => write("DELETE", h.id))}
              >
                删除
              </button>
            </div>
          </div>
        ))}
      </SettingGroup>
      <SettingGroup
        title={t(lang, "hookLogs")}
        data-hook-logs=""
        actions={
          <button className="btn" data-action="refresh-logs" onClick={() => refresh((n) => n + 1)}>
            刷新
          </button>
        }
      >
        {!loadError && !logs.length && <p className="settings-empty">{t(lang, "emptyLogs")}</p>}
        {logs.map((l) => (
          <div className="setting-row" key={l.id}>
            <div className="settings-row">
              <span className="settings-status pill" data-status={l.status}>
                {l.status}
              </span>
              <strong>{l.hookName}</strong>
              <small>
                {new Date(l.createdAt).toLocaleString()} · 退出码 {l.exitCode ?? "—"} · {l.durationMs} ms
              </small>
            </div>
            {l.output && <pre>{l.output}</pre>}
          </div>
        ))}
      </SettingGroup>
    </div>
  );
}
