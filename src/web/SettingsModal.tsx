import { useLayoutEffect, useRef, useState } from "react";
import type { GeneralSettings, PromptTemplate, ProviderConfigPatch, ProviderStatusView, PublicSettingsSnapshot } from "../core/types";

export interface SettingsModalProps {
  open: boolean;
  settings: PublicSettingsSnapshot | null;
  loadError: string;
  savingProviders: readonly string[];
  onRetry: () => void;
  backends: Array<{ id: string; name: string; kind: string; available: boolean }>;
  activeSessionReady: boolean;
  onClose: () => void;
  onGeneralChange: (field: keyof GeneralSettings, value: string) => Promise<void>;
  onSectionChange: (section: "providers" | "prompts" | "secrets", method: "PUT" | "POST" | "DELETE",
    id?: string, body?: object) => Promise<void>;
  onInsertPrompt: (content: string) => void;
}

const tabs = {
  general: "General / Appearance",
  providers: "Providers",
  prompts: "Prompts",
  secrets: "Secrets",
  keybindings: "Keybindings",
};

const shortcuts = [
  ["⌘K", "命令面板"], ["⌘,", "设置中心"], ["⌘⇧F", "搜索历史消息"], ["⌘B", "切换侧边栏"],
  ["⌘⌥⇧A", "切换主题"], ["⌘⇧I", "上下文检查器"], ["⌘⇧E", "工作区文件"],
  ["⌘⌥S", "侧边问答 (Side Chat)"], ["⌘⇧Enter", "运行中立即插队 (Steer)"],
  ["⌘S", "暂存或恢复草稿"], ["⌘⇧P", "收藏或取消收藏"], ["Enter", "发送消息"],
  ["Shift+Enter", "换行"], ["@", "补全工作区文件"], ["/", "补全模板或输入命令"],
  ["↑ / ↓", "选择候选项"], ["Enter / Tab", "插入补全内容"], ["Esc", "关闭最上层弹窗或取消编辑"],
];

function ProviderCard({provider, saving, save}: {
  saving: boolean;
  provider: ProviderStatusView;
  save: (patch: ProviderConfigPatch) => void;
}) {
  const [url, setUrl] = useState(provider.baseUrl);
  const [model, setModel] = useState(provider.defaultModel);
  const password = useRef<HTMLInputElement>(null);
  const submit = (patch: ProviderConfigPatch) => {
    password.current!.value = "";
    save(patch);
  };
  return <section className="settings-card" data-provider={provider.id}>
    <div className="settings-row">
      <strong>{provider.name}</strong>
      <span className="pill">{{settings:"Settings", env:"Env", none:"未配置"}[provider.apiKeySource]}</span>
      <code>{provider.apiKeyMask}</code>
    </div>
    <label>Base URL · {provider.baseUrlSource}
      <input name="baseUrl" disabled={saving} value={url} onChange={e => setUrl(e.target.value)} />
    </label>
    <label>Default Model
      <input name="defaultModel" disabled={saving} value={model} onChange={e => setModel(e.target.value)} />
    </label>
    <label>API Key · {provider.apiKeyEnv}
      <input ref={password} type="password" name="apiKey" disabled={saving} autoComplete="off" placeholder="留空保留当前 Key" />
    </label>
    <div className="settings-row">
      <button className="btn btn-primary" data-action="save-provider" disabled={saving} onClick={() => {
        const apiKey = password.current!.value;
        submit({
          ...(url !== provider.baseUrl && {baseUrl: url}),
          ...(model !== provider.defaultModel && {defaultModel: model.trim() || null}),
          ...(apiKey && {apiKey}),
        });
      }}>保存</button>
      <button className="btn" data-action="reset-url" disabled={saving} onClick={() => submit({baseUrl:null})}>恢复默认 URL</button>
      <button className="btn btn-danger" data-action="clear-key" disabled={saving || provider.apiKeySource !== "settings"}
        onClick={() => submit({apiKey:null})}>清除 Key</button>
    </div>
  </section>;
}

export function SettingsModal(props: SettingsModalProps) {
  return props.open ? <SettingsDialog {...props} /> : null;
}

function SettingsDialog({
  settings, loadError, onRetry, savingProviders, backends, activeSessionReady, onClose,
  onGeneralChange, onSectionChange, onInsertPrompt,
}: SettingsModalProps) {
  const [tab, setTab] = useState<keyof typeof tabs>("general");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState<PromptTemplate>();
  const [draft, setDraft] = useState({name:"",title:"",description:"",content:""});
  const [secretKey, setSecretKey] = useState("");
  const secretValue = useRef<HTMLInputElement>(null);
  const dialog = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const previous = document.activeElement;
    dialog.current!.focus();
    return () => { if (previous instanceof HTMLElement) previous.focus(); };
  }, []);

  function edit(prompt?: PromptTemplate) {
    setEditing(prompt);
    setDraft({name:prompt?.name ?? "", title:prompt?.title ?? "", description:prompt?.description ?? "", content:prompt?.content ?? ""});
    setError("");
  }

  async function submit(write: () => Promise<void>) {
    if (!settings || busy) return;
    setBusy(true);
    setError("");
    try {
      await write();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  function save(section: "providers" | "prompts" | "secrets", method: "POST" | "PUT" | "DELETE", id?: string, body?: object) {
    return submit(async () => {
      await onSectionChange(section, method, id, body);
      if (section === "prompts" && (method !== "DELETE" || editing?.id === id)) edit();
      if (section === "secrets" && method === "PUT") setSecretKey("");
    });
  }

  return <div className="settings-backdrop" onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
    <div className="settings-modal" ref={dialog} tabIndex={-1} role="dialog" aria-modal="true" aria-label="设置中心"
      onKeyDown={e => {
        if (e.key !== "Tab") return;
        const nodes = e.currentTarget.querySelectorAll<HTMLElement>("button:enabled, input:enabled, textarea:enabled, select:enabled");
        const first = nodes[0], last = nodes[nodes.length - 1];
        if ((e.shiftKey && (e.target === first || e.target === dialog.current)) || (!e.shiftKey && e.target === last)) {
          e.preventDefault();
          (e.shiftKey ? last : first)?.focus();
        }
      }}>
      <header><h2>设置中心</h2><button className="icon-btn" aria-label="关闭设置" onClick={onClose}>×</button></header>
      <nav className="settings-nav" aria-label="设置分区">
        {(Object.keys(tabs) as Array<keyof typeof tabs>).map(name =>
          <button key={name} disabled={busy} data-settings-tab={name} aria-pressed={tab === name}
            onClick={() => { setError(""); setTab(name); }}>{tabs[name]}</button>)}
      </nav>
      <fieldset key={tab} className="settings-body" data-section={tab} aria-busy={busy} disabled={busy}>
        {error && <div role="alert">{error}</div>}
        {!settings && (loadError ? (
          <div role="alert" className="settings-row">
            无法读取设置 · {loadError}
            <button className="btn" data-action="retry-settings" onClick={onRetry}>重试</button>
          </div>
        ) : <p>正在读取设置…</p>)}
        {settings && tab === "general" && <section className="settings-card">
          <h3>新会话与外观</h3>
          {([
            ["defaultBackendId","默认后端",backends.map(b => [b.id, (b.available ? "● " : "○ ") + b.name])],
            ["theme","主题",[["dark","Dark"],["light","Light"]]],
            ["fontSize","字号",[["sm","小 · 13px"],["md","中 · 14px"],["lg","大 · 15px"]]],
            ["density","密度",[["comfortable","舒适"],["compact","紧凑"]]],
          ] as const).map(([field,label,options]) => <label key={field}>{label}
            <select name={field} value={settings.general[field]}
              onChange={e => void submit(() => onGeneralChange(field, e.target.value))}>
              {options.map(([value,text]) => <option key={value} value={value}>{text}</option>)}
            </select>
          </label>)}
        </section>}
        {settings && tab === "providers" && <>
          <p>设置优先于环境变量。清除覆盖后将使用环境变量或内置默认值。仅使用可信的 API 地址。</p>
          {settings.providers.map(p => <ProviderCard key={p.id + p.updatedAt + p.baseUrl} provider={p} saving={savingProviders.includes(p.id)}
            save={patch => void save("providers","PUT",p.id,patch)} />)}
        </>}
        {settings && tab === "prompts" && <>
          <section className="settings-card">
            <h3>{editing ? "编辑模板" : "新建模板"}</h3>
            <div className="settings-row">
              <label>命令名<input name="name" placeholder="review" value={draft.name}
                onChange={e => setDraft({...draft,name:e.target.value})} /></label>
              <label>标题<input name="title" maxLength={80} value={draft.title}
                onChange={e => setDraft({...draft,title:e.target.value})} /></label>
            </div>
            <label>描述（可选）<input name="description" maxLength={160} value={draft.description}
              onChange={e => setDraft({...draft,description:e.target.value})} /></label>
            <label>正文<textarea rows={4} name="content" maxLength={16000} value={draft.content}
              onChange={e => setDraft({...draft,content:e.target.value})} /></label>
            <div className="settings-row">
              <button className="btn btn-primary" data-action="save-prompt"
                onClick={() => void save("prompts",editing ? "PUT" : "POST",editing?.id,draft)}>保存模板</button>
              {editing && <button className="btn" onClick={() => edit()}>取消编辑</button>}
            </div>
          </section>
          {settings.prompts.map(p => <section className="settings-card" key={p.id} data-prompt={p.name}>
            <div className="settings-row">
              <strong>/{p.name} · {p.title}</strong>
              <button className="btn" data-action="insert-prompt" disabled={!activeSessionReady}
                onClick={() => { onInsertPrompt(p.content); onClose(); }}>插入</button>
              <button className="btn" data-action="edit-prompt" onClick={() => edit(p)}>编辑</button>
              <button className="btn btn-danger" data-action="delete-prompt"
                onClick={() => void save("prompts","DELETE",p.id)}>删除</button>
            </div>
            {p.description && <small>{p.description}</small>}
          </section>)}
        </>}
        {settings && tab === "secrets" && <>
          <p>密钥只写，保存在本机 SQLite 中，未加密。保存后仅显示键名和更新时间。仅向可信命令显式注入。</p>
          <section className="settings-card">
            <label>环境变量名<input name="key" placeholder="MY_DEPLOY_TOKEN" value={secretKey} maxLength={64}
              onChange={e => setSecretKey(e.target.value)} /></label>
            <label>密钥值<input name="value" ref={secretValue} type="password" autoComplete="off" /></label>
            <div className="settings-row">
              <button className="btn btn-primary" disabled={!secretKey} data-action="save-secret" onClick={() => {
                const value = secretValue.current!.value;
                secretValue.current!.value = "";
                void save("secrets","PUT",secretKey,{value});
              }}>新增或更新</button>
            </div>
          </section>
          {settings.secrets.map(s => <div key={s.key} className="settings-card" data-secret={s.key}>
            <div className="settings-row">
              <strong>{s.key}</strong><small>{new Date(s.updatedAt).toLocaleString()}</small>
              <button className="btn btn-danger" data-action="delete-secret"
                onClick={() => void save("secrets","DELETE",s.key)}>删除</button>
            </div>
          </div>)}
        </>}
        {tab === "keybindings" && <>
          <p>Windows / Linux 使用 Ctrl 代替 ⌘，Alt 代替 ⌥。⇧ 表示 Shift。</p>
          <table><tbody>{shortcuts.map(([key,label]) =>
            <tr key={key}><td>{label}</td><td><kbd>{key}</kbd></td></tr>)}</tbody></table>
        </>}
      </fieldset>
    </div>
  </div>;
}
