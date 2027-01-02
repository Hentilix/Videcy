import { useState, useRef, useContext, useEffect } from "react";
import type {
  AcpLaunchMode,
  AcpPermissionPolicy,
  AcpProviderStatusView,
  ProviderStatusView,
  ProviderModelConfig,
} from "../../../core/types";
import type { SettingsModalProps } from "../../SettingsModal";
import { Icon } from "../../icons";
import { t } from "../../i18n";
import { SettingGroup, PreferenceContext, resource, type Ask } from "../controls";
import type { Submit } from "../SettingsShell";
import { ModelOptionsView } from "./ModelOptionsView";

type Provider = ProviderStatusView | AcpProviderStatusView;
interface AcpTestResult {
  ok: boolean;
  installed?: boolean;
  authenticated?: boolean;
  latencyMs: number;
  protocolVersion?: number;
  resolvedCommand?: string | null;
  launchMode?: AcpLaunchMode | null;
  launchSource?: string | null;
  diagnostics?: string[];
  agentName?: string;
  agentVersion?: string;
  accountLabel?: string;
  currentModel?: string;
  models?: string[];
  companionDetected?: boolean;
  installHint?: string;
  loginCommand?: string;
  error?: string;
}

function formatLaunchMode(mode?: AcpLaunchMode | null): string {
  if (mode === "local") return "本机已安装";
  if (mode === "managed-binary") return "托管二进制";
  if (mode === "npx") return "npx 按需免装";
  if (mode === "bunx") return "bunx 按需免装";
  return "未就绪";
}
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
  const isBuiltinAcp = Boolean(acp && acp.builtin);
  const customCommand = isBuiltinAcp && acp?.defaultCommand && acp.command === acp.defaultCommand ? "" : (acp?.command ?? "");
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
    command: customCommand,
    args: JSON.stringify(acp?.args ?? []),
    env: "{}",
    secretKeys: acp?.secretKeys.join(", ") ?? "",
    linkedProviderId: acp?.linkedProviderId ?? "",
    modelMapping: "{}",
    permissionPolicy: (acp?.permissionPolicy ?? "ask") as AcpPermissionPolicy,
  };
}

export function ProviderDetailView({ page, provider: p, model, open, submit, ask, saving, write }: Props) {
  const prefs = useContext(PreferenceContext);
  const api = p && "format" in p ? p : undefined,
    acp = p && "command" in p ? p : undefined;
  const lang = prefs!.settings.general.language;
  const isAcp = !!acp || page === "new-acp";
  const isBuiltinAcp = Boolean(acp && acp.builtin);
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
  const [probing, setProbing] = useState(false);
  const [clearingCache, setClearingCache] = useState(false);
  const [acpProbe, setAcpProbe] = useState<AcpTestResult | null>(null);
  const password = useRef<HTMLInputElement>(null);
  const header = useRef<HTMLInputElement>(null),
    perModel = useRef<HTMLInputElement>(null);
  const endpoint = "settings/providers/" + encodeURIComponent(page);
  async function runAcpProbe(): Promise<void> {
    setProbing(true);
    try {
      const r = await resource<AcpTestResult>(endpoint + "/test", { method: "POST", body: "{}" });
      setAcpProbe(r);
      report(r.ok ? "连接成功 · " + r.latencyMs + " ms" : (r.error ?? "连接失败"));
    } finally {
      setProbing(false);
    }
  }

  async function clearAcpCacheAction(): Promise<void> {
    setClearingCache(true);
    try {
      const r = await resource<{ ok: boolean; path: string }>("acp/cache/clear", { method: "POST", body: "{}" });
      report(r.ok ? `已清理 ACP 运行时缓存 (${r.path})` : "清理缓存失败");
    } finally {
      setClearingCache(false);
    }
  }

  useEffect(() => {
    if (!acp || (acp.launchMode !== "local" && acp.launchMode !== "managed-binary" && !acp.resolvedCommand)) return;
    let cancelled = false;
    setProbing(true);
    resource<AcpTestResult>(endpoint + "/test", { method: "POST", body: "{}" })
      .then((r) => {
        if (!cancelled) setAcpProbe(r);
      })
      .catch((error) => {
        if (!cancelled) {
          setAcpProbe({
            ok: false,
            installed: Boolean(acp.available),
            authenticated: false,
            latencyMs: 0,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      })
      .finally(() => {
        if (!cancelled) setProbing(false);
      });
    return () => {
      cancelled = true;
    };
  }, [endpoint, acp?.resolvedCommand, acp?.launchMode, acp?.command]);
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
      if (!p || d.command !== original.command) patch.command = d.command.trim() ? d.command.trim() : null;
      if (!p || d.linkedProviderId !== original.linkedProviderId)
        patch.linkedProviderId = d.linkedProviderId.trim() || null;
      if (!p || d.permissionPolicy !== original.permissionPolicy) patch.permissionPolicy = d.permissionPolicy;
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

  if (acp) {
    const launchMode = acpProbe?.launchMode ?? acp.launchMode ?? null;
    const launchSource = acpProbe?.launchSource ?? acp.launchSource ?? acp.resolvedCommand ?? null;
    const isReadyToLaunch = Boolean(launchMode || acp.available || acp.binaryDistribution);
    const isDefault = prefs?.settings.general.defaultBackendId === acp.id;
    const hasCustomCommand =
      isBuiltinAcp &&
      ((acp.defaultCommand && acp.command !== acp.defaultCommand) ||
        (acp.defaultArgs && JSON.stringify(acp.args) !== JSON.stringify(acp.defaultArgs)));
    const discoveredModels = acpProbe?.models ?? [];
    const loginCmd = acpProbe?.loginCommand ?? acp.loginCommand;
    const installHint = acpProbe?.installHint ?? acp.installHint;
    const advancedDirty = Object.keys(draft).length > 0;
    return (
      <div className="settings-stack" data-provider={page}>
        <SettingGroup
          title={acp.name}
          actions={
            <div className="settings-toolbar">
              <label className="settings-check">
                <input
                  type="checkbox"
                  name="enabled"
                  disabled={saving}
                  checked={acp.enabled}
                  onChange={(e) => void submit(() => change({ enabled: e.target.checked }))}
                />
                启用
              </label>
              <button
                className="btn btn-primary"
                data-action="test-provider"
                disabled={probing || saving}
                onClick={() => void submit(runAcpProbe)}
              >
                {probing ? "检测中…" : "测试连接"}
              </button>
              <button
                className="btn"
                data-action="clear-acp-cache"
                disabled={clearingCache || saving}
                onClick={() => void submit(clearAcpCacheAction)}
              >
                {clearingCache ? "清理中…" : "清理缓存"}
              </button>
              {prefs && acp.enabled && isReadyToLaunch && (
                <button
                  className="btn"
                  data-action="set-default-backend"
                  disabled={saving || isDefault}
                  onClick={() => prefs.change("general", { defaultBackendId: acp.id })}
                >
                  {isDefault ? "已是默认后端" : "设为默认后端"}
                </button>
              )}
            </div>
          }
        >
          <div className="settings-stack">
            {acp.description && <small>{acp.description}</small>}
            <div
              className="acp-detect-box"
              data-acp-status={acpProbe?.ok ? "ready" : isReadyToLaunch ? "installed" : "missing"}
            >
              <div className="acp-detect-row">
                <span>启动方式</span>
                <span>
                  {isReadyToLaunch ? (
                    <>
                      <strong>● {formatLaunchMode(launchMode)}</strong>
                      {acpProbe?.agentVersion && ` · v${acpProbe.agentVersion}`}
                      {launchSource && <code>{launchSource}</code>}
                    </>
                  ) : (
                    <>
                      <strong data-status="error">○ 未找到 {acp.command || acp.npxPackage}</strong>
                      {acp.companionDetected && acp.companionCommand && (
                        <small>已检测到 {acp.companionCommand}，但缺少 ACP 适配器 {acp.command}</small>
                      )}
                    </>
                  )}
                </span>
              </div>
              <div className="acp-detect-row">
                <span>登录态</span>
                <span>
                  {!isReadyToLaunch ? (
                    <small>请先安装本机 CLI 或确保 npx/bunx 可用</small>
                  ) : probing ? (
                    <small>正在通过 ACP 握手验证登录态（按需拉取首次可能耗时较长）…</small>
                  ) : acpProbe?.authenticated ? (
                    <>
                      <strong>● 已登录</strong>
                      {acpProbe.accountLabel && ` · ${acpProbe.accountLabel}`}
                      {` · ${acpProbe.latencyMs} ms`}
                    </>
                  ) : acpProbe && !acpProbe.authenticated ? (
                    <strong data-status="error">○ 未登录</strong>
                  ) : (
                    <small>点击「测试连接」验证登录态与模型列表</small>
                  )}
                </span>
              </div>
              {discoveredModels.length > 0 && (
                <div className="acp-detect-row">
                  <span>已发现模型</span>
                  <span>
                    {discoveredModels.slice(0, 8).map((m) => (
                      <code key={m}>{m}</code>
                    ))}
                    {discoveredModels.length > 8 && <small>+{discoveredModels.length - 8}</small>}
                  </span>
                </div>
              )}
              {acpProbe?.diagnostics?.map((diag, idx) => (
                <small key={idx} role="status">
                  {diag}
                </small>
              ))}
              {!isReadyToLaunch && installHint && (
                <div className="acp-guide-line">
                  安装命令：<code>{installHint}</code>
                </div>
              )}
              {isReadyToLaunch && acpProbe && !acpProbe.authenticated && loginCmd && (
                <div className="acp-guide-line">
                  请在终端执行登录：<code>{loginCmd}</code>
                </div>
              )}
              {isReadyToLaunch && acpProbe && !acpProbe.ok && acpProbe.error && !loginCmd && (
                <small role="status" data-status="error">
                  {acpProbe.error}
                </small>
              )}
            </div>
            {message && !probing && <small role="status">{message}</small>}
            <div className="settings-grid">
              <label>
                权限策略
                <select
                  name="permissionPolicy"
                  disabled={saving}
                  value={acp.permissionPolicy ?? "ask"}
                  onChange={(e) =>
                    void submit(() => change({ permissionPolicy: e.target.value as AcpPermissionPolicy }))
                  }
                >
                  <option value="ask">每次询问（推荐，非受信任工作区自动拒绝）</option>
                  <option value="allow_all">自动允许（仅受信任交互式工作区生效）</option>
                  <option value="deny_all">仅只读拒绝（自动拒绝全部敏感操作）</option>
                </select>
              </label>
              <label>
                默认模型（可选）
                <input
                  name="defaultModel"
                  list={"acp-models-" + acp.id}
                  disabled={saving}
                  placeholder={
                    acpProbe?.currentModel
                      ? `留空跟随 CLI 默认 (${acpProbe.currentModel})`
                      : "留空自动跟随本机 CLI 默认模型"
                  }
                  value={d.defaultModel}
                  onChange={(e) => setDraft({ ...draft, defaultModel: e.target.value })}
                />
                {discoveredModels.length > 0 && (
                  <datalist id={"acp-models-" + acp.id}>
                    {discoveredModels.map((m) => (
                      <option key={m} value={m} />
                    ))}
                  </datalist>
                )}
              </label>
              {d.defaultModel !== original.defaultModel && (
                <button
                  className="btn"
                  disabled={saving}
                  onClick={() => void submit(() => change({ defaultModel: d.defaultModel.trim() || null }))}
                >
                  应用模型
                </button>
              )}
            </div>
            <details className="settings-details" open={Boolean(hasCustomCommand || !isBuiltinAcp)}>
              <summary>高级设置（自定义命令、参数、环境变量与映射）</summary>
              <div className="settings-stack">
                {isBuiltinAcp && (
                  <small>
                    默认留空即可自动探测本机 CLI 或按需 npx 运行（{acp.defaultCommand}
                    {acp.defaultArgs?.length ? " " + acp.defaultArgs.join(" ") : ""}），仅在需要覆盖路径或注入变量时填写。
                  </small>
                )}
                <div className="settings-grid">
                  {input("command", "自定义命令路径", isBuiltinAcp ? `留空自动探测 (${acp.defaultCommand})` : "命令或留空走 npx/托管二进制")}
                  {input("args", "启动参数 · JSON 数组")}
                </div>
                <div className="settings-grid">
                  {input("name", "显示名称")}
                  {input("description", "描述")}
                </div>
                <small>
                  仅运行可信命令。环境变量与映射按键合并，值设为 null 可删除。当前变量{" "}
                  <code>{JSON.stringify(acp.env ?? {})}</code>
                </small>
                {input("env", "环境变量更新 · JSON")}
                {input("secretKeys", "注入密钥名 · 逗号分隔")}
                {input("linkedProviderId", "关联 API ID")}
                <small>
                  当前映射 <code>{JSON.stringify(acp.modelMapping ?? {})}</code>
                </small>
                {input("modelMapping", "模型映射更新 · JSON")}
                <div className="settings-toolbar">
                  <button
                    className="btn btn-primary"
                    data-action="save-provider"
                    disabled={saving || !advancedDirty}
                    onClick={() => void submit(save)}
                  >
                    保存高级设置
                  </button>
                  {hasCustomCommand && (
                    <button
                      className="btn"
                      data-action="reset-acp-command"
                      disabled={saving}
                      onClick={() => void submit(() => change({ command: null, args: null }))}
                    >
                      恢复自动探测
                    </button>
                  )}
                  {!acp.builtin && (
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
            </details>
          </div>
        </SettingGroup>
      </div>
    );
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
                disabled={probing}
                onClick={() =>
                  void submit(async () => {
                    if (isAcp) {
                      await runAcpProbe();
                      return;
                    }
                    const r = await resource<{ ok: boolean; latencyMs: number; error?: string }>(endpoint + "/test", {
                      method: "POST",
                      body: "{}",
                    });
                    report(r.ok ? "连接成功 · " + r.latencyMs + " ms" : r.error!);
                  })
                }
              >
                {probing ? "检测中…" : "测试已保存配置"}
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
                <code>{"{}"}</code>
              </small>
              {input("env", "环境变量更新 · JSON")}
              {input("secretKeys", "注入密钥名 · 逗号分隔")}
              {input("linkedProviderId", "关联 API ID")}
              <small>
                当前映射 <code>{"{}"}</code>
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
