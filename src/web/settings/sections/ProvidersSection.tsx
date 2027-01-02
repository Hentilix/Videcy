import type { PublicSettingsSnapshot } from "../../../core/types";
import { Icon } from "../../icons";
import { SettingGroup } from "../controls";

export function ProvidersSection({
  settings,
  open,
  plugins,
  query,
  setQuery,
}: {
  settings: PublicSettingsSnapshot;
  open: (id: string) => void;
  plugins: () => void;
  query: string;
  setQuery: (q: string) => void;
}) {
  const providers = [...settings.providers, ...settings.acpProviders];
  const groups = ["已配置", "官方 API", "本地 ACP", "自定义"];
  const visible = providers.filter((p) =>
    [p.name, p.description, p.id].join(" ").toLowerCase().includes(query.trim().toLowerCase()),
  );
  return (
    <>
      <div className="settings-toolbar">
        <input
          aria-label="搜索提供商"
          data-action="provider-search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="搜索提供商名称、协议或描述"
        />
        <button className="btn" data-action="open-plugins" onClick={plugins}>
          插件管理
        </button>
      </div>
      <div className="settings-toolbar">
        {Object.entries({
          api: "新建 API",
          acp: "新建 ACP",
          ollama: "Ollama",
          anthropic: "Anthropic",
          azure: "Azure OpenAI",
          cloudflare: "Cloudflare",
        }).map(([key, label]) => (
          <button key={key} className="btn" data-action={"new-" + key} onClick={() => open("new-" + key)}>
            {label}
          </button>
        ))}
      </div>
      {groups.map((label, i) => {
        const items = visible.filter((p) =>
          i === 0
            ? !!p.updatedAt || ("apiKeyConfigured" in p && p.apiKeyConfigured)
            : i === 3
              ? !p.builtin
              : p.builtin && ("format" in p ? i === 1 : i === 2),
        );
        return items.length ? (
          <SettingGroup key={label} title={label}>
            {items.map((p) => (
              <button
                key={p.id}
                className="setting-row provider-row"
                data-open-provider={p.id}
                onClick={() => open(p.id)}
              >
                <span>
                  {"icon" in p && p.icon} {p.name}
                  <small>
                    <code>{p.id}</code> · {"format" in p ? p.format.toUpperCase() : <code>{p.resolvedCommand || p.command}</code>}
                  </small>
                </span>
                <span className="settings-row-meta">
                  {!p.enabled
                    ? "已停用"
                    : "format" in p
                      ? p.apiKeyConfigured || !p.requireApiKey || Object.keys(p.modelApiKeyMasks ?? {}).length
                        ? "可用"
                        : "待配置"
                      : p.available
                        ? "已就绪"
                        : "未安装"}
                  <Icon name="forward" />
                </span>
              </button>
            ))}
          </SettingGroup>
        ) : null;
      })}
      {!visible.length && <p className="settings-empty">没有匹配的提供商</p>}
    </>
  );
}
