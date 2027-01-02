import { useEffect, useState } from "react";
import type { AcpLaunchMode, PublicSettingsSnapshot } from "../../../core/types";
import { Icon } from "../../icons";
import { SettingGroup, resource } from "../controls";

interface RegistryItem {
  id: string;
  providerId: string;
  name: string;
  version: string;
  description: string;
  distributionTypes: Array<"local" | "binary" | "npx" | "uvx">;
  preferredDistribution: "local" | "binary" | "npx" | "uvx" | null;
  installed: boolean;
  localDetected: boolean;
  binaryStatus: "not_installed" | "installing" | "installed";
  canRunOnDemand: boolean;
}

interface RegistryResponse {
  source: "remote" | "cache" | "snapshot";
  fetchedAt: number;
  version: string;
  platform: string | null;
  warning?: string;
  agents: RegistryItem[];
}

function launchModeLabel(mode?: AcpLaunchMode | null, available?: boolean): string {
  if (mode === "local") return "本机已安装";
  if (mode === "managed-binary") return "托管二进制";
  if (mode === "npx") return "npx 按需运行";
  if (mode === "bunx") return "bunx 按需运行";
  return available ? "已就绪" : "未安装";
}

export function ProvidersSection({
  settings,
  open,
  plugins,
  query,
  setQuery,
  onRefreshSettings,
}: {
  settings: PublicSettingsSnapshot;
  open: (id: string) => void;
  plugins: () => void;
  query: string;
  setQuery: (q: string) => void;
  onRefreshSettings?: () => void;
}) {
  const [registryOpen, setRegistryOpen] = useState(false);
  const [registry, setRegistry] = useState<RegistryResponse | null>(null);
  const [registryLoading, setRegistryLoading] = useState(false);
  const [registryError, setRegistryError] = useState("");
  const [registryQuery, setRegistryQuery] = useState("");
  const [installingId, setInstallingId] = useState<string | null>(null);

  async function loadRegistry(refresh = false) {
    setRegistryLoading(true);
    setRegistryError("");
    try {
      const data = await resource<RegistryResponse>(refresh ? "acp/registry?refresh=1" : "acp/registry");
      setRegistry(data);
    } catch (error) {
      setRegistryError(error instanceof Error ? error.message : String(error));
    } finally {
      setRegistryLoading(false);
    }
  }

  useEffect(() => {
    if (registryOpen && !registry && !registryLoading) {
      void loadRegistry(false);
    }
  }, [registryOpen]);

  async function installAgent(agent: RegistryItem) {
    setInstallingId(agent.id);
    setRegistryError("");
    try {
      const res = await resource<{ ok: boolean; provider?: { id: string } }>(
        `acp/registry/${encodeURIComponent(agent.id)}/install`,
        { method: "POST", body: "{}" },
      );
      onRefreshSettings?.();
      await loadRegistry(false);
      if (res.provider?.id) open(res.provider.id);
    } catch (error) {
      setRegistryError(error instanceof Error ? error.message : String(error));
    } finally {
      setInstallingId(null);
    }
  }

  const providers = [...settings.providers, ...settings.acpProviders];
  const groups = ["已配置", "官方 API", "本地 ACP", "自定义"];
  const visible = providers.filter((p) =>
    [p.name, p.description, p.id].join(" ").toLowerCase().includes(query.trim().toLowerCase()),
  );
  const registryItems = (registry?.agents ?? []).filter((a) =>
    [a.name, a.description, a.id, ...a.distributionTypes]
      .join(" ")
      .toLowerCase()
      .includes(registryQuery.trim().toLowerCase()),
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
        <button
          className="btn"
          data-action="toggle-acp-registry"
          onClick={() => setRegistryOpen((v) => !v)}
        >
          {registryOpen ? "收起 ACP Registry" : "官方 ACP Registry"}
        </button>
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
      {registryOpen && (
        <SettingGroup
          title="官方 ACP Registry（一键添加）"
          actions={
            <button
              className="btn"
              data-action="refresh-acp-registry"
              disabled={registryLoading}
              onClick={() => void loadRegistry(true)}
            >
              {registryLoading ? "刷新中…" : "刷新目录"}
            </button>
          }
        >
          <div className="settings-stack">
            <div className="settings-toolbar">
              <input
                aria-label="搜索官方 ACP Registry"
                data-action="registry-search"
                value={registryQuery}
                onChange={(e) => setRegistryQuery(e.target.value)}
                placeholder="按名称、ID 或分发方式（npx / binary / local / uvx）筛选"
              />
              {registry && (
                <small>
                  数据源：
                  {registry.source === "remote" ? "在线最新" : registry.source === "cache" ? "本地缓存" : "离线快照"}
                  {registry.platform ? ` · ${registry.platform}` : ""}
                </small>
              )}
            </div>
            {registry?.warning && <small role="status">{registry.warning}</small>}
            {registryError && (
              <small role="status" data-status="error">
                {registryError}
              </small>
            )}
            {registryItems.map((agent) => (
              <div key={agent.id} className="setting-row acp-registry-row" data-registry-agent={agent.id}>
                <span>
                  {agent.name} <small>v{agent.version}</small>
                  <span className="acp-badges">
                    {agent.distributionTypes.map((dist) => (
                      <span key={dist} className="acp-badge" data-dist={dist}>
                        {dist}
                      </span>
                    ))}
                  </span>
                  <small>{agent.description}</small>
                </span>
                <span className="settings-row-meta">
                  {agent.installed ? (
                    <button className="btn" onClick={() => open(agent.providerId)}>
                      已添加 · 配置
                    </button>
                  ) : (
                    <button
                      className="btn btn-primary"
                      data-action={"install-registry-" + agent.id}
                      disabled={installingId !== null}
                      onClick={() => void installAgent(agent)}
                    >
                      {installingId === agent.id
                        ? agent.preferredDistribution === "binary"
                          ? "下载中…"
                          : "添加中…"
                        : agent.preferredDistribution === "binary" && agent.binaryStatus !== "installed"
                          ? "下载并启用"
                          : "一键添加"}
                    </button>
                  )}
                </span>
              </div>
            ))}
            {!registryLoading && !registryItems.length && (
              <p className="settings-empty">没有匹配的官方 ACP Agent</p>
            )}
          </div>
        </SettingGroup>
      )}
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
                  {"icon" in p && p.icon && p.icon.length <= 4 ? p.icon + " " : ""}
                  {p.name}
                  <small>
                    <code>{p.id}</code> ·{" "}
                    {"format" in p ? (
                      p.format.toUpperCase()
                    ) : (
                      <code>{p.launchSource || p.resolvedCommand || p.command || p.npxPackage}</code>
                    )}
                  </small>
                </span>
                <span className="settings-row-meta">
                  {!p.enabled
                    ? "已停用"
                    : "format" in p
                      ? p.apiKeyConfigured || !p.requireApiKey || Object.keys(p.modelApiKeyMasks ?? {}).length
                        ? "可用"
                        : "待配置"
                      : launchModeLabel(p.launchMode, p.available)}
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
