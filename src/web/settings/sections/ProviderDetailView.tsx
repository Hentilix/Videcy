import { useState, useRef, useContext } from "react";
import type { AcpProviderStatusView, ProviderStatusView, ProviderModelConfig } from "../../../core/types";
import type { SettingsModalProps } from "../../SettingsModal";
import { Icon } from "../../icons";
import { t } from "../../i18n";
import { SettingGroup, PreferenceContext, resource, type Ask } from "../controls";
import type { Submit } from "../SettingsShell";
import { ModelOptionsView } from "./ModelOptionsView";

type Provider = ProviderStatusView | AcpProviderStatusView;
type Props = {
  page: string;
  provider?: Provider;
  model?: string;
  open: (...path: string[]) => void;
  submit: Submit;
  ask: Ask;
  saving: boolean;
  write: SettingsModalProps["onSectionChange"];
};
function defaults(page: string, p?: Provider) {
  const api = p && "format" in p ? p : undefined,
    acp = p && "command" in p ? p : undefined;
  const ollama = page === "new-ollama",
    anthropic = page === "new-anthropic";
  return {
    id: p?.id ?? (ollama ? "api:ollama" : anthropic ? "api:anthropic" : page === "new-acp" ? "acp:" : "api:"),
    name: p?.name ?? (ollama ? "Ollama" : anthropic ? "Anthropic" : ""),
    description: p?.description ?? "",
    icon: api?.icon ?? "",
    defaultModel: p?.defaultModel ?? "",
    baseUrl: api?.baseUrl ?? (ollama ? "http://localhost:11434/v1" : anthropic ? "https://api.anthropic.com/v1" : ""),
    format: api?.format ?? (anthropic ? "anthropic" : "openai"),
    enabled: p?.enabled ?? true,
    requireApiKey: api?.requireApiKey ?? !ollama,
    useMaxCompletionTokens: api?.useMaxCompletionTokens ?? false,
    apiVersion: api?.azure?.apiVersion ?? (page === "new-azure" ? "2024-10-21" : ""),
    deployment: api?.azure?.deployment ?? "",
    accountId: api?.cloudflare?.accountId ?? "",
    gatewayId: api?.cloudflare?.gatewayId ?? "",
    providerSlug: api?.cloudflare?.providerSlug ?? (page === "new-cloudflare" ? "openai" : ""),
    command: acp?.command ?? "",
    args: JSON.stringify(acp?.args ?? []),
    env: "{}",
    secretKeys: acp?.secretKeys.join(", ") ?? "",
    linkedProviderId: acp?.linkedProviderId ?? "",
    modelMapping: "{}",
  };
}

export function ProviderDetailView({ page, provider: p, model, open, submit, ask, saving, write }: Props) {
  const api = p && "format" in p ? p : undefined,
    acp = p && "command" in p ? p : undefined;
  const lang = useContext(PreferenceContext)!.settings.general.language;
  const isAcp = !!acp || page === "new-acp";
  const original = defaults(page, p);
  const [draft, setDraft] = useState<Partial<typeof original>>({});
  const d = { ...original, ...draft };
  const [draftModels, setModels] = useState<ProviderModelConfig[]>();
  const models = draftModels ?? api?.models ?? [];
  const candidates = useRef(new Set<string>());
  function configured(items: ProviderModelConfig[]) {
    const selected = items.filter(
      ({ id, enabled, ...options }) => enabled || !candidates.current.has(id) || Object.keys(options).length > 0,
    );
    if (selected.length > 200) throw new Error("最多保存 200 个模型。停用仍占名额，请移除旧模型或减少新选模型。");
    return selected;
  }
  const [filter, search] = useState("");
  const [add, edit] = useState("");
  const [message, report] = useState("");
  const password = useRef<HTMLInputElement>(null);
  const header = useRef<HTMLInputElement>(null),
    perModel = useRef<HTMLInputElement>(null);
  const endpoint = "settings/providers/" + encodeURIComponent(page);
  async function change(body: object) {
    await write("providers", "PUT", page, body);
    // Release only saved overrides so the server's normalized values drive the next edit.
    if ("models" in body) {
      candidates.current.clear();
      setModels(undefined);
    }
    if ("baseUrl" in body) setDraft(({ baseUrl, ...rest }) => rest);
  }
  if (model && api)
    return (
      <ModelOptionsView
        key={model}
        submit={submit}
        model={models.find((m) => m.id === model) ?? { id: model, enabled: true }}
        save={async (item) => {
          const next = models.some((m) => m.id === model)
            ? models.map((m) => (m.id === model ? item : m))
            : [...models, item];
          await change({ models: configured(next) });
          open(page);
        }}
      />
    );
  const input = (k: keyof typeof d, label: string, placeholder = "") => (
    <label>
      {label}
      <input
        name={k}
        className={["name", "description", "icon"].includes(k) ? undefined : "settings-mono"}
        disabled={saving}
        placeholder={placeholder}
        value={String(d[k])}
        onChange={(e) => setDraft({ ...draft, [k]: e.target.value })}
      />
    </label>
  );
  const toggle = (k: "enabled" | "requireApiKey" | "useMaxCompletionTokens", label: string) => (
    <label className="settings-check">
      <input type="checkbox" name={k} checked={d[k]} onChange={(e) => setDraft({ ...draft, [k]: e.target.checked })} />
      {label}
    </label>
  );
  function save() {
    const patch: Record<string, unknown> = {};
    for (const k of ["name", "description", "defaultModel", "enabled"] as const)
      if (p ? d[k] !== original[k] : d[k] !== "") patch[k] = d[k] === "" ? null : d[k];
    if (isAcp) {
      for (const k of ["command", "linkedProviderId"] as const) if (!p || d[k] !== original[k]) patch[k] = d[k] || null;
      if (!p || d.secretKeys !== original.secretKeys)
        patch.secretKeys = d.secretKeys
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
      if (!p || d.args !== original.args) patch.args = JSON.parse(d.args);
      if (d.env !== "{}") patch.env = JSON.parse(d.env);
      if (d.modelMapping !== "{}") patch.modelMapping = JSON.parse(d.modelMapping);
    } else {
      for (const k of ["icon", "format", "baseUrl", "requireApiKey", "useMaxCompletionTokens"] as const)
        if (!p || d[k] !== original[k]) patch[k] = d[k] === "" ? null : d[k];
      for (const [key, ref] of [
        ["customHeaders", header],
        ["modelApiKeys", perModel],
      ] as const) {
        const value = ref.current!.value;
        if (value) patch[key] = JSON.parse(value);
        ref.current!.value = "";
      }
      const value = password.current!.value;
      password.current!.value = "";
      if (value) patch.apiKey = value;
      if (!p || d.apiVersion !== original.apiVersion || d.deployment !== original.deployment)
        patch.azure = d.apiVersion ? { apiVersion: d.apiVersion, deployment: d.deployment || undefined } : null;
      if (
        !p ||
        d.accountId !== original.accountId ||
        d.gatewayId !== original.gatewayId ||
        d.providerSlug !== original.providerSlug
      )
        patch.cloudflare =
          d.accountId || d.gatewayId || d.providerSlug
            ? { accountId: d.accountId, gatewayId: d.gatewayId, providerSlug: d.providerSlug }
            : null;
      if (api && draftModels) patch.models = configured(models);
    }
    return p
      ? change(patch)
      : write("providers", "POST", undefined, { id: d.id, kind: isAcp ? "acp" : "api", ...patch }).then(() =>
          open(d.id),
        );
  }
  const shown = models.filter((m) => m.id.toLowerCase().includes(filter.toLowerCase()));
  function merge(ids: string[], enabled: boolean) {
    const current = new Map(models.map((m) => [m.id, m]));
    for (const id of ids) {
      if (!enabled && !current.has(id)) candidates.current.add(id);
      if (enabled) candidates.current.delete(id);
      if (!current.has(id) || enabled) current.set(id, { ...current.get(id), id, enabled });
    }
    setModels([...current.values()]);
  }
  return (
    <div className="settings-stack" data-provider={page}>
      <SettingGroup
        title={t(lang, "basicConfig")}
        actions={
          <div className="settings-toolbar">
            {toggle("enabled", "启用")}
            {p && (
              <button
                className="btn"
                data-action="test-provider"
                onClick={() =>
                  void submit(async () => {
                    const r = await resource<{ ok: boolean; latencyMs: number; error?: string }>(endpoint + "/test", {
                      method: "POST",
                      body: "{}",
                    });
                    report(r.ok ? "连接成功 · " + r.latencyMs + " ms" : r.error!);
                  })
                }
              >
                测试已保存配置
              </button>
            )}
          </div>
        }
      >
        <div className="settings-stack">
          {message && <small role="status">{message}</small>}
          {!p && input("id", "提供商 ID")}
          <div className="settings-grid">
            {input("name", "名称")}
            {input("defaultModel", "默认模型")}
            {input("description", "描述")}
            {!isAcp && input("icon", "图标文字")}
          </div>
          {isAcp ? (
            <>
              <div className="settings-grid">
                {input("command", "本机命令")}
                {input("args", "启动参数 · JSON 数组")}
              </div>
              <small>
                仅运行可信命令。环境变量与映射按键合并，值设为 null 可删除。当前变量{" "}
                <code>{JSON.stringify(acp?.env ?? {})}</code>
              </small>
              {input("env", "环境变量更新 · JSON")}
              {input("secretKeys", "注入密钥名 · 逗号分隔")}
              {input("linkedProviderId", "关联 API ID")}
              <small>
                当前映射 <code>{JSON.stringify(acp?.modelMapping ?? {})}</code>
              </small>
              {input("modelMapping", "模型映射更新 · JSON")}
            </>
          ) : (
            <>
              <label>
                协议
                <select
                  name="format"
                  value={d.format}
                  onChange={(e) => setDraft({ ...draft, format: e.target.value as typeof d.format })}
                >
                  <option value="openai">OpenAI 兼容</option>
                  <option value="anthropic">Anthropic Messages</option>
                </select>
              </label>
              {input("baseUrl", "Base URL · " + (api?.baseUrlSource ?? "仅填写可信地址"))}
              <label>
                API Key · {api?.apiKeySource} {api?.apiKeyMask}
                <input
                  className="settings-mono"
                  name="apiKey"
                  ref={password}
                  type="password"
                  disabled={saving}
                  autoComplete="off"
                  placeholder="留空保留当前 Key"
                />
              </label>
              <div className="settings-row">
                {toggle("requireApiKey", "需要 API Key")}
                {d.format === "openai" && toggle("useMaxCompletionTokens", "max_completion_tokens")}
              </div>
              <details className="settings-details" open={page === "new-azure" || page === "new-cloudflare"}>
                <summary>自定义请求头、模型密钥与网关</summary>
                <div className="settings-stack">
                  <small>
                    按键合并 JSON，值设为 null 删除。已保存请求头{" "}
                    <code>{JSON.stringify(api?.customHeaders ?? {})}</code>
                  </small>
                  <label>
                    Custom Headers
                    <input
                      className="settings-mono"
                      name="customHeaders"
                      type="password"
                      ref={header}
                      autoComplete="off"
                    />
                  </label>
                  <small>
                    模型密钥 <code>{JSON.stringify(api?.modelApiKeyMasks ?? {})}</code>
                  </small>
                  <label>
                    按模型设置 Key
                    <input
                      className="settings-mono"
                      name="modelApiKeys"
                      type="password"
                      ref={perModel}
                      autoComplete="off"
                    />
                  </label>
                  {d.format === "openai" && (
                    <div className="settings-grid">
                      {input("apiVersion", "Azure API Version")}
                      {input("deployment", "Deployment")}
                    </div>
                  )}
                  <div className="settings-grid" data-columns="3">
                    {input("accountId", "Cloudflare Account ID")}
                    {input("gatewayId", "Gateway ID")}
                    {input("providerSlug", "Provider Slug")}
                  </div>
                </div>
              </details>
            </>
          )}
          <div className="settings-row">
            <button
              className="btn btn-primary"
              data-action="save-provider"
              disabled={saving}
              onClick={() => void submit(save)}
            >
              保存
            </button>
            {api?.builtin && (
              <button
                className="btn"
                data-action="reset-url"
                disabled={saving}
                onClick={() => void submit(() => change({ baseUrl: null }))}
              >
                恢复默认 URL
              </button>
            )}
            {api && (
              <button
                className="btn btn-danger"
                data-action="clear-key"
                disabled={saving || api.apiKeySource !== "settings"}
                onClick={() => ask("清除已保存的 API Key？", () => void submit(() => change({ apiKey: null })))}
              >
                清除 Key
              </button>
            )}
            {p && !p.builtin && (
              <button
                className="btn btn-danger"
                data-action="delete-provider"
                onClick={() =>
                  ask(
                    "删除提供商及其配置？",
                    () =>
                      void submit(async () => {
                        await write("providers", "DELETE", page);
                        open();
                      }),
                  )
                }
              >
                删除提供商
              </button>
            )}
          </div>
        </div>
      </SettingGroup>
      {api && (
        <SettingGroup
          title={`模型 · ${models.filter((m) => m.enabled).length} / ${models.length}`}
          actions={
            <button
              className="btn"
              data-action="fetch-models"
              onClick={() =>
                void submit(async () => {
                  const r = await resource<{ models: string[] }>(endpoint + "/models/fetch", {
                    method: "POST",
                    body: "{}",
                  });
                  merge(r.models, false);
                })
              }
            >
              拉取模型
            </button>
          }
        >
          <div className="settings-row">
            <input
              placeholder="输入模型 ID"
              className="settings-mono"
              name="manualModel"
              value={add}
              onChange={(e) => edit(e.target.value)}
            />
            <button
              disabled={!add.trim()}
              data-action="add-model"
              className="btn"
              onClick={() => {
                merge([add.trim()], true);
                edit("");
              }}
            >
              手动添加
            </button>
          </div>
          <div className="settings-row">
            <input
              placeholder="搜索模型"
              className="settings-mono"
              name="modelSearch"
              value={filter}
              onChange={(e) => search(e.target.value)}
            />
            <button
              className="btn"
              data-action="select-models"
              onClick={() => setModels(models.map((m) => (shown.includes(m) ? { ...m, enabled: true } : m)))}
            >
              全选
            </button>
            <button
              className="btn"
              data-action="invert-models"
              onClick={() => setModels(models.map((m) => (shown.includes(m) ? { ...m, enabled: !m.enabled } : m)))}
            >
              反选
            </button>
          </div>
          {shown.map((m) => (
            <div className="setting-row" key={m.id} data-model={m.id}>
              <label className="settings-check">
                <input
                  type="checkbox"
                  checked={m.enabled}
                  onChange={() => setModels(models.map((a) => (a === m ? { ...a, enabled: !a.enabled } : a)))}
                />
                <code title={m.name || m.id}>{m.name || m.id}</code>
              </label>
              <div className="settings-toolbar">
                <button className="btn btn-ghost" data-action="model-options" onClick={() => open(page, m.id)}>
                  模型选项 <Icon name="forward" />
                </button>
                {!candidates.current.has(m.id) && (
                  <button
                    className="btn btn-ghost btn-danger"
                    data-action="remove-model"
                    onClick={() =>
                      ask("移除模型 " + m.id + "？保存列表后将删除它的选项和定价。", () =>
                        setModels(models.filter((item) => item.id !== m.id)),
                      )
                    }
                  >
                    移除
                  </button>
                )}
              </div>
            </div>
          ))}
          <button
            className="btn"
            data-action="save-models"
            onClick={() => void submit(() => change({ models: configured(models) }))}
          >
            保存模型列表
          </button>
        </SettingGroup>
      )}
    </div>
  );
}
