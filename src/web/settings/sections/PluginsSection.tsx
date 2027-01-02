import { useState } from "react";
import type { PluginStatus, PluginVerifyResult } from "../../../core/types";
import { resource, useResource, SettingGroup, type SectionProps } from "../controls";
export type Catalog = {
  plugins: PluginStatus[];
  configs: Record<string, Record<string, unknown>>;
  files: { filename: string; pluginName?: string }[];
};
export function PluginsSection({
  path,
  open,
  submit,
  ask,
  studio,
  forge,
}: SectionProps & { studio: () => void; forge?: () => void }) {
  const { data, error, reload } = useResource<Catalog>("plugins");
  const [q, search] = useState(""),
    [filter, select] = useState("all"),
    [raw, set] = useState(""),
    [source, read] = useState("");
  const current = data?.plugins.find((p) => p.name === path[0]);
  function save(url: string, body?: object) {
    submit(async () => {
      await resource("plugins/" + url, { method: body ? "PUT" : "DELETE", body: JSON.stringify(body) });
      reload();
      open();
    });
  }
  function install(file: File) {
    submit(async () => {
      if (!file.name.endsWith(".ts") || data?.files.some((f) => f.filename === file.name))
        throw Error("请选择未安装的 .ts 插件");
      const source = await file.text();
      const check = await resource<PluginVerifyResult>("plugins/verify", {
        method: "POST",
        body: JSON.stringify({ filename: file.name, source }),
      });
      if (!check.ok) throw Error(check.error);
      await resource("plugins/file/" + encodeURIComponent(file.name), {
        method: "PUT",
        body: JSON.stringify({ source, rollbackOnError: true }),
      });
      reload();
    });
  }
  if (current) {
    if (source) return <pre style={{ whiteSpace: "pre-wrap" }}>{source}</pre>;
    let obj: Record<string, unknown> | undefined;
    try {
      const value = JSON.parse(raw);
      if (value && typeof value === "object" && !Array.isArray(value)) obj = value;
    } catch (e) {
      if (!(e instanceof SyntaxError)) throw e;
    }
    return (
      <SettingGroup title="插件配置">
        {obj &&
          current.configSchema?.map((f) => {
            const v = obj![f.key] ?? f.default;
            const update = (value: unknown) => set(JSON.stringify({ ...obj, [f.key]: value }, null, 2));
            return (
              <label key={f.key} className="setting-row">
                {f.label}
                {f.type === "boolean" ? (
                  <input type="checkbox" checked={!!v} onChange={(e) => update(e.target.checked)} />
                ) : f.type === "select" ? (
                  <select value={String(v ?? "")} onChange={(e) => update(e.target.value)}>
                    {f.options?.map((o) => (
                      <option value={o.value} key={o.value}>
                        {o.label}
                      </option>
                    ))}
                  </select>
                ) : f.type === "string[]" ? (
                  <textarea
                    value={Array.isArray(v) ? v.join("\n") : ""}
                    onChange={(e) => update(e.target.value.split("\n"))}
                  />
                ) : (
                  <input
                    type={f.type === "number" ? "number" : "text"}
                    value={String(v ?? "")}
                    min={f.min}
                    max={f.max}
                    onChange={(e) => update(f.type === "number" ? e.target.valueAsNumber : e.target.value)}
                  />
                )}
              </label>
            );
          })}
        <textarea
          className="settings-mono"
          aria-label="配置 JSON"
          style={{ width: "100%" }}
          rows={12}
          value={raw}
          onChange={(e) => set(e.target.value)}
        />
        {!obj && "需要 JSON 对象"}
        <button
          className="btn"
          disabled={!obj}
          onClick={() => save(encodeURIComponent(current.name) + "/config", { config: obj })}
        >
          保存配置
        </button>
      </SettingGroup>
    );
  }
  return (
    <SettingGroup title="本地插件">
      {error}
      <div className="settings-row">
        <button className="btn" onClick={studio}>
          打开 Plugin Studio
        </button>
        <button className="btn" disabled={!forge} onClick={forge}>
          /forge
        </button>
      </div>
      <label className="setting-row">
        校验并导入可信 .ts 文件
        <input
          type="file"
          accept=".ts"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) install(f);
          }}
        />
      </label>
      <div className="settings-row">
        <input placeholder="搜索插件" value={q} onChange={(e) => search(e.target.value)} />
        <select value={filter} onChange={(e) => select(e.target.value)}>
          {Object.entries({
            all: "全部",
            builtin: "内置",
            user: "用户",
            loaded: "已启用",
            disabled: "已停用",
            error: "错误",
          }).map(([key, v]) => (
            <option key={key} value={key}>
              {v}
            </option>
          ))}
        </select>
      </div>
      {(() => {
        const list =
          data?.plugins.filter(
            (p) =>
              !p.name.startsWith("core:") &&
              (filter === "all" || filter === p.status || filter === (p.protected ? "builtin" : "user")) &&
              (p.name + " " + p.description).toLowerCase().includes(q.toLowerCase()),
          ) ?? [];
        return (
          <>
            {data && !list.length && <p className="settings-empty">没有匹配的插件</p>}
            {list.map((p) => {
              const file = data?.files.find((f) => f.pluginName === p.name)?.filename;
              return (
                <div className="setting-row" key={p.name}>
                  <div>
                    <code>{p.name}</code>
                    <small>
                      {p.error ?? p.status} {p.protected && "· 内置"}
                    </small>
                  </div>
                  <button
                    className="btn"
                    onClick={() => save(encodeURIComponent(p.name) + "/enabled", { enabled: p.status === "disabled" })}
                  >
                    {p.status === "disabled" ? "启用" : "停用"}
                  </button>
                  <button
                    className="btn"
                    onClick={() => {
                      read("");
                      set(JSON.stringify(data?.configs[p.name] ?? {}, null, 2));
                      open(p.name);
                    }}
                  >
                    配置
                  </button>
                  {file && (
                    <button
                      className="btn"
                      onClick={() =>
                        submit(async () => {
                          read((await resource<{ source: string }>("plugins/file/" + encodeURIComponent(file))).source);
                          open(p.name);
                        })
                      }
                    >
                      源码
                    </button>
                  )}
                  {file && !p.protected && (
                    <button
                      className="btn"
                      onClick={() => ask("卸载 " + p.name + "？", () => save("file/" + encodeURIComponent(file)))}
                    >
                      卸载
                    </button>
                  )}
                </div>
              );
            })}
          </>
        );
      })()}
    </SettingGroup>
  );
}
