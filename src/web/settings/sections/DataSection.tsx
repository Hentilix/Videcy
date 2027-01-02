import { useContext, useState } from "react";
import {
  PreferenceContext,
  SettingGroup,
  SettingText,
  SettingToggle,
  InlineConfirm,
  useResource,
  resource,
} from "../controls";
import type { SessionStore } from "../../../core/store";

function post<T>(name: string, body: object = {}) {
  return resource<T>(name, { method: "POST", body: JSON.stringify(body) });
}
export function LogFolder() {
  const [path, setPath] = useState(""),
    [message, setMessage] = useState("");
  const bridge = window.__VIDECY_DESKTOP__?.isDesktop ? window.__VIDECY_DESKTOP__ : undefined;
  async function open() {
    try {
      const { path } = await post<{ path: string }>("system/open-log-folder", { dryRun: true });
      setPath(path);
      if (bridge?.openPath) await bridge.openPath(path);
      else {
        await navigator.clipboard.writeText(path);
        setMessage("已复制");
      }
    } catch (e) {
      setMessage(String(e));
    }
  }
  return (
    <div className="settings-toolbar">
      <button className="btn" data-action="log-folder" onClick={open}>
        {bridge?.openPath ? "打开日志目录" : "复制日志目录"}
      </button>
      <small role="status">
        {path && <code>{path}</code>}
        {path && message ? " " : ""}
        {message}
      </small>
    </div>
  );
}
function download(data: unknown, name: string) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
  a.download = "videcy-" + name + ".json";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
const labels = {
  settings: "偏好",
  providers: "提供商",
  themes: "自定义主题",
  prompts: "提示词模板",
  sessions: "会话历史",
  projects: "项目",
  memories: "记忆",
  hooks: "钩子",
  mcp: "MCP",
};
export function DataSection() {
  const { settings, change } = useContext(PreferenceContext)!;
  const { data, reload, error } = useResource<ReturnType<SessionStore["getStorageStats"]>>("data/storage");
  const [status, setStatus] = useState(""),
    [busy, setBusy] = useState(false);
  const [sections, setSections] = useState(Object.keys(labels));
  const [mode, setMode] = useState("merge"),
    [include, setInclude] = useState(false);
  const [confirm, setConfirm] = useState<{ message: string; action: () => void }>();
  const [direction, setDirection] = useState("both");
  const bridge = window.__VIDECY_DESKTOP__?.isDesktop ? window.__VIDECY_DESKTOP__ : undefined,
    days = settings.chat.historyRetentionDays;
  function run(fn: () => Promise<string>) {
    setBusy(true);
    setStatus("");
    fn()
      .then(setStatus, (e) => setStatus(String(e)))
      .finally(() => setBusy(false));
  }
  async function backup() {
    const result = await post("data/export", {
      sections: include ? [...sections, "secrets"] : sections,
      includeSecrets: include,
      confirmIncludeSecrets: include,
    });
    download(result, "backup");
    setInclude(false);
    return "备份已导出";
  }
  async function preview() {
    const { matchedCount } = await post<{ matchedCount: number }>("data/prune-history", { days, dryRun: true });
    if (matchedCount)
      setConfirm({
        message: "永久删除 " + matchedCount + " 个超期归档会话？",
        action: () =>
          run(async () => {
            const r = await post<{ deletedCount: number }>("data/prune-history", { days });
            reload();
            return "已清理 " + r.deletedCount + " 个会话";
          }),
      });
    return "符合条件的归档会话共 " + matchedCount + " 个";
  }
  return (
    <>
      {status && (
        <div role="status" className="settings-status">
          {status}
        </div>
      )}
      {confirm && (
        <InlineConfirm
          message={confirm.message}
          label="确认继续"
          onCancel={() => setConfirm(undefined)}
          onConfirm={() => {
            setConfirm(undefined);
            confirm.action();
          }}
        />
      )}
      <fieldset disabled={busy || !!confirm} className="settings-stack" style={{ border: 0, padding: 0, minWidth: 0 }}>
        <SettingGroup
          title="本机存储"
          actions={
            <button
              className="btn"
              data-action="reclaim"
              onClick={() =>
                run(async () => {
                  const result = await post<{ reclaimedBytes: number }>("data/reclaim");
                  reload();
                  return "已回收 " + result.reclaimedBytes + " 字节";
                })
              }
            >
              回收空间
            </button>
          }
        >
          {error && <p role="alert">{error}</p>}
          {data && (
            <>
              <div className="setting-row" data-storage={data.totalBytes}>
                <span>
                  总计 <code>{(data.totalBytes / 1048576).toFixed(2)} MiB</code>
                </span>
                <span className="settings-row-meta">可回收 {data.freelistBytes} 字节</span>
              </div>
              <details className="settings-details">
                <summary>数据库与表明细</summary>
                <p className="settings-mono">
                  DB {data.dbBytes} · WAL {data.walBytes} · SHM {data.shmBytes} 字节
                </p>
                {Object.entries(data.tables).map(([name, count]) => (
                  <div className="setting-row" key={name}>
                    <code>{name}</code>
                    <span className="settings-row-meta">{count} 行</span>
                  </div>
                ))}
              </details>
            </>
          )}
        </SettingGroup>
        <SettingGroup
          title="归档历史"
          actions={
            <button className="btn" data-action="prune-preview" onClick={() => run(preview)}>
              预览清理
            </button>
          }
        >
          <p>{days ? "保留 " + days + " 天" : "永久保留"} · 在「聊天」页调整。置顶、收藏、运行中的会话会保留。</p>
        </SettingGroup>
        <SettingGroup title="选择备份和恢复范围">
          <div className="settings-stack">
            <div className="settings-grid" data-columns="3">
              {Object.entries(labels).map(([id, name]) => (
                <label className="settings-check" key={id}>
                  <input
                    type="checkbox"
                    checked={sections.includes(id)}
                    onChange={(e) =>
                      setSections(e.target.checked ? [...sections, id] : sections.filter((v) => v !== id))
                    }
                  />
                  {name}
                </label>
              ))}
            </div>
            <div>
              <label className="setting-row">
                包含明文密钥
                <input
                  name="includeSecrets"
                  type="checkbox"
                  checked={include}
                  onChange={(e) => setInclude(e.target.checked)}
                />
              </label>
              <label className="setting-row">
                冲突处理
                <select value={mode} onChange={(e) => setMode(e.target.value)}>
                  <option value="merge">合并并跳过已有项</option>
                  <option value="overwrite">覆盖冲突项</option>
                </select>
              </label>
              <label className="setting-row">
                导入备份
                <input
                  type="file"
                  accept=".json"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.target.value = "";
                    if (!file) return;
                    if (file.size > 20 * 1024 * 1024) {
                      setStatus("文件超过 20 MiB");
                      return;
                    }
                    setConfirm({
                      message: "仅导入可信文件。确认按当前选项恢复 " + file.name + "？",
                      action: () =>
                        run(async () => {
                          const result = await post("data/import", {
                            payload: JSON.parse(await file.text()),
                            mode,
                            sections: include ? [...sections, "secrets"] : sections,
                          });
                          reload();
                          return "恢复报告 " + JSON.stringify(result);
                        }),
                    });
                  }}
                />
              </label>
            </div>
            <div className="settings-toolbar">
              <button
                className="btn btn-primary"
                data-action="export-backup"
                disabled={!sections.length && !include}
                onClick={() =>
                  include
                    ? setConfirm({
                        message: "导出文件将包含明文密钥。确认已准备安全的存储位置？",
                        action: () => run(backup),
                      })
                    : run(backup)
                }
              >
                导出备份
              </button>
            </div>
          </div>
        </SettingGroup>
        <SettingGroup title="网盘目录同步">
          <p>手动同步偏好、主题和提示词。保留本机已有项，快照不含密钥。</p>
          <SettingText id="data.syncDir" className="settings-mono" />
          <SettingToggle id="data.syncEnabled" />
          <div className="settings-toolbar" style={{ marginTop: 12 }}>
            {bridge?.pickDirectory && (
              <button
                className="btn"
                onClick={() =>
                  run(async () => {
                    const path = await bridge.pickDirectory!();
                    if (path) change("data", { syncDir: path });
                    return "";
                  })
                }
              >
                选择目录
              </button>
            )}
            <select value={direction} onChange={(e) => setDirection(e.target.value)}>
              <option value="both">先拉取再推送</option>
              <option value="push">仅推送</option>
              <option value="pull">仅拉取</option>
            </select>
            <button
              className="btn"
              disabled={!settings.data.syncEnabled || !settings.data.syncDir}
              data-action="sync"
              onClick={() =>
                run(async () => {
                  const result = await post("data/sync", { direction });
                  return "同步完成 " + JSON.stringify(result);
                })
              }
            >
              立即同步
            </button>
            {settings.data.lastSyncedAt && (
              <small>上次同步 {new Date(settings.data.lastSyncedAt).toLocaleString()}</small>
            )}
          </div>
        </SettingGroup>
        <SettingGroup title="排障">
          <div className="settings-stack">
            <LogFolder />
            <div className="settings-toolbar">
              <button
                className="btn"
                data-action="diagnostics"
                onClick={() =>
                  run(async () => {
                    download(await post("data/diagnostics"), "diagnostics");
                    return "已导出脱敏诊断包";
                  })
                }
              >
                导出脱敏诊断包
              </button>
            </div>
          </div>
        </SettingGroup>
      </fieldset>
    </>
  );
}
