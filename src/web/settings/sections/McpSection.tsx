import { useState } from "react";
import { resource, useResource, SettingGroup, type SectionProps } from "../controls";
import type { McpServerConfig, McpServerSummary } from "../../../../plugins/mcp-client";
import type { Catalog } from "./PluginsSection";
const base = "ext/mcp-client/";
type Servers = Record<string, McpServerConfig>;
export function McpSection({ path, open, ask, submit }: SectionProps) {
  const { data, error, reload } = useResource<{ servers: McpServerSummary[]; templates: Servers }>(base + "servers");
  const plugins = useResource<Catalog>("plugins");
  const cfg = plugins.data?.configs["user:mcp-client"] ?? {};
  const servers = (cfg.servers ?? {}) as Servers;
  const [templates, show] = useState(false),
    [raw, setRaw] = useState(""),
    [detail, view] = useState(""),
    [name, setName] = useState(""),
    [original, setOriginal] = useState(""),
    [draft, set] = useState<McpServerConfig>({ command: "" });
  const [values, editValues] = useState("{}");
  function edit(key = "", value: McpServerConfig = { command: "" }, existing = false) {
    setOriginal(existing ? key : "");
    setName(key);
    set(value);
    editValues(JSON.stringify(value.url ? (value.headers ?? {}) : (value.env ?? {}), null, 2));
    open(existing ? key : "添加服务器");
  }
  function save(build: () => Servers) {
    submit(async () => {
      const next = build();
      await resource(base + "import-preview", { method: "POST", body: JSON.stringify({ mcpServers: next }) });
      await resource("plugins/user%3Amcp-client/config", {
        method: "PUT",
        body: JSON.stringify({ config: { ...cfg, servers: next } }),
      });
      plugins.reload();
      reload();
      open();
    });
  }
  if (path.length) {
    if (path[0] === "JSON 导入")
      return (
        <SettingGroup title="标准 mcpServers 配置">
          <textarea className="settings-mono" style={{ width: "100%" }} rows={14} value={raw} onChange={(e) => setRaw(e.target.value)} />
          <button
            className="btn"
            onClick={() =>
              save(() => {
                const { mcpServers } = JSON.parse(raw);
                if (!mcpServers || Array.isArray(mcpServers) || typeof mcpServers !== "object")
                  throw Error("需要 mcpServers 对象");
                if (Object.keys(mcpServers).some((k) => Object.hasOwn(servers, k))) throw Error("存在同名服务器");
                return { ...servers, ...mcpServers };
              })
            }
          >
            校验并导入
          </button>
        </SettingGroup>
      );
    if (path[0] === "工具和资源") return <pre style={{ whiteSpace: "pre-wrap" }}>{detail}</pre>;
    const http = draft.url !== undefined;
    return (
      <SettingGroup title="连接配置">
        <label className="setting-row">
          服务器名
          <input value={name} disabled={!!original} onChange={(e) => setName(e.target.value)} />
        </label>
        <label className="setting-row">
          传输
          <select
            value={http ? "http" : "stdio"}
            onChange={(e) => {
              set(e.target.value === "http" ? { url: "" } : { command: "" });
              editValues("{}");
            }}
          >
            <option value="stdio">Stdio</option>
            <option value="http">Streamable HTTP / SSE</option>
          </select>
        </label>
        {http ? (
          <label className="setting-row">
            URL
            <input className="settings-mono" value={draft.url} onChange={(e) => set({ ...draft, url: e.target.value })} />
          </label>
        ) : (
          <>
            <label className="setting-row">
              命令
              <input className="settings-mono" value={draft.command ?? ""} onChange={(e) => set({ ...draft, command: e.target.value })} />
            </label>
            <label className="setting-row">
              参数 · 每行一个
              <textarea
                className="settings-mono"
                value={draft.args?.join("\n") ?? ""}
                onChange={(e) => set({ ...draft, args: e.target.value ? e.target.value.split("\n") : [] })}
              />
            </label>
            <label className="setting-row">
              工作目录
              <input className="settings-mono" value={draft.cwd ?? ""} onChange={(e) => set({ ...draft, cwd: e.target.value || undefined })} />
            </label>
            <label className="setting-row">
              Secrets 键名 · 逗号分隔
              <input
                className="settings-mono"
                value={draft.secretKeys?.join(",") ?? ""}
                onChange={(e) => set({ ...draft, secretKeys: e.target.value.split(",") })}
              />
            </label>
          </>
        )}
        <label className="setting-row">
          {http ? "请求头" : "环境变量"} JSON
          <textarea className="settings-mono" value={values} onChange={(e) => editValues(e.target.value)} />
        </label>
        <label className="setting-row">
          自动连接
          <input
            type="checkbox"
            checked={!!draft.autoConnect}
            onChange={(e) => set({ ...draft, autoConnect: e.target.checked })}
          />
        </label>
        <button
          className="btn"
          onClick={() =>
            save(() => {
              if (!original && Object.hasOwn(servers, name)) throw Error("同名服务器");
              return {
                ...servers,
                [name]: {
                  ...draft,
                  secretKeys: draft.secretKeys?.map((s) => s.trim()).filter(Boolean),
                  [http ? "headers" : "env"]: JSON.parse(values),
                },
              };
            })
          }
        >
          保存服务器
        </button>
      </SettingGroup>
    );
  }
  return (
    <SettingGroup title="MCP 服务器">
      {error || plugins.error}
      <div className="settings-row">
        <button className="btn" onClick={() => show(false)}>
          已安装
        </button>
        <button className="btn" onClick={() => show(true)}>
          常用模板
        </button>
        <button className="btn" onClick={() => edit()}>
          添加服务器
        </button>
        <button
          className="btn"
          onClick={() => {
            setRaw("");
            open("JSON 导入");
          }}
        >
          JSON 导入
        </button>
      </div>
      {!templates && !Object.keys(servers).length && <p className="settings-empty">暂无已安装的 MCP 服务器</p>}
      {templates
        ? Object.entries(data?.templates ?? {}).map(([k, v]) => (
            <button key={k} className="btn btn-ghost row-title-btn" onClick={() => edit(k, v)}>
              {k}
            </button>
          ))
        : Object.entries(servers).map(([k, v]) => {
            const row = data?.servers.find((s) => s.name === k);
            return (
              <div className="setting-row" key={k}>
                <button className="btn btn-ghost row-title-btn" onClick={() => edit(k, v, true)}>
                  {k}
                </button>
                <small>{row?.lastError ?? (row?.connected ? "已连接" : "未连接")}</small>
                <button
                  className="btn"
                  onClick={() => save(() => ({ ...servers, [k]: { ...v, enabled: v.enabled === false } }))}
                >
                  {v.enabled === false ? "启用" : "停用"}
                </button>
                <button
                  className="btn"
                  disabled={v.enabled === false}
                  onClick={() =>
                    submit(async () => {
                      try {
                        await resource(base + (row?.connected ? "disconnect" : "connect"), {
                          method: "POST",
                          body: JSON.stringify({ name: k }),
                        });
                      } finally {
                        reload();
                      }
                    })
                  }
                >
                  {row?.connected ? "断开" : "连接"}
                </button>
                <button
                  className="btn"
                  disabled={!row?.connected}
                  onClick={() =>
                    submit(async () => {
                      view(JSON.stringify(await resource(base + "tools?name=" + encodeURIComponent(k)), null, 2));
                      open("工具和资源");
                    })
                  }
                >
                  工具和资源
                </button>
                <button
                  className="btn"
                  onClick={() =>
                    ask("删除 " + k + "？", () =>
                      save(() => {
                        const next = { ...servers };
                        delete next[k];
                        return next;
                      }),
                    )
                  }
                >
                  删除
                </button>
              </div>
            );
          })}
    </SettingGroup>
  );
}
