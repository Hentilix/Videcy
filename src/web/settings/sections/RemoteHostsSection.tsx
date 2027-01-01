import { useState } from "react";
import type { RemoteHostRecord, SshConfigEntry } from "../../../core/types";
import { resource, SettingGroup, useResource, type SectionProps } from "../controls";

const base = "ext/remote-hosts/";
const fields = {
  name: "名称",
  sshConfigAlias: "SSH 别名",
  host: "主机地址",
  port: "端口",
  user: "用户名",
  identityFile: "本机密钥路径",
  defaultCwd: "远程工作目录",
};
function target(h: Pick<RemoteHostRecord, "user" | "host" | "port">) {
  return h.host ? (h.user ? h.user + "@" : "") + h.host + (h.port ? ":" + h.port : "") : "";
}
function ImportHosts({ save }: { save: (aliases?: string[]) => void }) {
  const { data, error } = useResource<{ exists: boolean; entries: SshConfigEntry[] }>(base + "ssh-config");
  const [selected, set] = useState<string[]>([]);
  return (
    <SettingGroup title="从 ~/.ssh/config 导入">
      {error && <p role="alert">{error}</p>}
      {data && !data.entries.length && (
        <p className="settings-empty">{data.exists ? "没有可导入的主机别名" : "未找到 SSH 配置文件"}</p>
      )}
      {data?.entries.map((entry) => (
        <label key={entry.alias} className="setting-row">
          <div>
            <code>{entry.alias}</code>
            {target(entry) && <small className="settings-mono">{target(entry)}</small>}
          </div>
          {entry.alreadyImported ? (
            <small className="settings-row-meta">已导入</small>
          ) : (
            <input
              type="checkbox"
              checked={selected.includes(entry.alias)}
              onChange={(e) =>
                set(e.target.checked ? [...selected, entry.alias] : selected.filter((a) => a !== entry.alias))
              }
            />
          )}
        </label>
      ))}
      <div className="settings-toolbar" style={{ marginTop: 12 }}>
        <button className="btn btn-primary" disabled={!selected.length} onClick={() => save(selected)}>
          导入所选
        </button>
        <button className="btn" disabled={!data?.entries.some((e) => !e.alreadyImported)} onClick={() => save()}>
          全部导入
        </button>
      </div>
    </SettingGroup>
  );
}
export function RemoteHostsSection({
  open,
  path,
  ask,
  submit,
  onChanged,
}: SectionProps & { onChanged?: (saved?: RemoteHostRecord, deletedId?: string) => void }) {
  const { data, reload, error } = useResource<{ hosts: RemoteHostRecord[] }>(base + "hosts");
  const [draft, set] = useState<Partial<RemoteHostRecord>>({});
  const [importing, setImporting] = useState(false);
  function write(route: string, method: string, body?: object) {
    void submit(async () => {
      const result = await resource<{ host?: RemoteHostRecord; id?: string }>(base + route, { method, body: JSON.stringify(body) });
      onChanged?.(method === "PUT" ? result.host : undefined, method === "DELETE" ? result.id : undefined);
      reload();
      open();
    });
  }
  function edit(host?: RemoteHostRecord) {
    setImporting(false);
    set(host ?? { defaultCwd: "~" });
    open(host?.name ?? "新增主机");
  }
  if (path.length && importing)
    return <ImportHosts save={(aliases) => write("import-ssh-config", "POST", { aliases })} />;
  if (path.length)
    return (
      <SettingGroup title="SSH 连接">
        <div className="settings-stack">
          <p>仅支持 SSH 密钥路径或 ~/.ssh/config，不存储密码。使用别名时请先在本机确认主机指纹。</p>
          <div className="settings-grid">
            {(Object.keys(fields) as (keyof typeof fields)[]).map((key) => (
              <label key={key}>
                {fields[key]}
                <input
                  className={key === "name" || key === "port" ? undefined : "settings-mono"}
                  name={key}
                  type={key === "port" ? "number" : "text"}
                  min={key === "port" ? 1 : undefined}
                  max={key === "port" ? 65535 : undefined}
                  value={draft[key] ?? ""}
                  onChange={(e) =>
                    set({
                      ...draft,
                      [key]: key === "port" ? (e.target.value ? Number(e.target.value) : undefined) : e.target.value,
                    })
                  }
                />
              </label>
            ))}
          </div>
          <div className="settings-toolbar">
            <button
              className="btn btn-primary"
              data-action="save-remote-host"
              onClick={() => {
                const { id, name, host, sshConfigAlias, port, user, identityFile, defaultCwd } = draft;
                const empty = id ? null : undefined;
                write("hosts", id ? "PUT" : "POST", {
                  id,
                  name,
                  host: host || empty,
                  sshConfigAlias: sshConfigAlias || empty,
                  port: port ?? empty,
                  user: user || empty,
                  identityFile: identityFile || empty,
                  defaultCwd: defaultCwd || "~",
                });
              }}
            >
              保存
            </button>
            <button className="btn btn-ghost" onClick={() => open()}>
              取消
            </button>
          </div>
        </div>
      </SettingGroup>
    );
  return (
    <SettingGroup
      title="远程主机"
      actions={
        <div className="settings-toolbar">
          <button className="btn" data-action="add-remote-host" onClick={() => edit()}>
            新增主机
          </button>
          <button
            className="btn"
            onClick={() => {
              setImporting(true);
              open("导入主机");
            }}
          >
            从 ~/.ssh/config 导入
          </button>
          <button
            className="btn btn-ghost"
            onClick={() => {
              reload();
              onChanged?.();
            }}
          >
            刷新
          </button>
        </div>
      }
    >
      {error && <p role="alert">{error}</p>}
      {data && !data.hosts.length && (
        <p className="settings-empty artifact-empty">暂无远程主机。选择「新增主机」或从 ~/.ssh/config 导入。</p>
      )}
      {data?.hosts.map((h) => (
        <div className="setting-row" key={h.id}>
          <div>
            <button className="btn btn-ghost row-title-btn" onClick={() => edit(h)}>
              <i
                className="remote-host-dot"
                data-status={h.status}
                aria-label={{ unknown: "未测试", online: "在线", offline: "离线" }[h.status]}
              />
              {h.name}
            </button>
            <small className="settings-mono">
              {[h.sshConfigAlias, target(h)].filter(Boolean).join(" / ")} · {h.defaultCwd}
            </small>
            {h.probe && (
              <small className="remote-host-tools">
                {h.probe.latencyMs} ms{" "}
                {Object.entries(h.probe.tools)
                  .filter(([, ok]) => ok)
                  .map(([tool]) => (
                    <span className="settings-mono" key={tool}>
                      {tool}
                    </span>
                  ))}
                {h.probe.error}
                {h.probe.cwdExists === false && "工作目录不存在"}
              </small>
            )}
          </div>
          <div className="settings-toolbar">
            <button className="btn" onClick={() => write("probe", "POST", { id: h.id })}>
              测试连接
            </button>
            <button
              className="btn btn-ghost"
              data-action="delete-remote-host"
              onClick={() =>
                ask("删除 " + h.name + "？已有会话将保留并切回本机。", () =>
                  write("hosts?id=" + encodeURIComponent(h.id), "DELETE"),
                )
              }
            >
              删除
            </button>
          </div>
        </div>
      ))}
    </SettingGroup>
  );
}
