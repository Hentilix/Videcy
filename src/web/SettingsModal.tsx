import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { MemoryRecord, LifecycleHookRecord, HookLogRecord, GeneralSettings, PromptTemplate, ProviderConfigPatch, ProviderStatusView, PublicSettingsSnapshot } from "../core/types";

export interface SettingsModalProps {
  activeSessionId?: string | null;
  activeWorkspace?: string;
  resourceVersions: { memories: number; hooks: number };
  onResourceWrite: (section: "memories" | "hooks", method: string, id?: string, body?: object) => Promise<void>;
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
  memory: "Memory",
  hooks: "Hooks",
  keybindings: "Keybindings",
};

const shortcuts = [
  ["⌘⇧K", "任务看板 (Board)"],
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
  activeSessionId, activeWorkspace, resourceVersions, onResourceWrite, settings, loadError, onRetry, savingProviders, backends, activeSessionReady, onClose,
  onGeneralChange, onSectionChange, onInsertPrompt,
}: SettingsModalProps) {
  const [tab, setTab] = useState<keyof typeof tabs>("general");
  const [saving, setBusy] = useState(false);
  const [loaded, setLoaded] = useState(resourceVersions);
  const busy = saving || (tab === "memory" && loaded.memories !== resourceVersions.memories)
    || (tab === "hooks" && loaded.hooks !== resourceVersions.hooks);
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
        {settings && tab === "memory" && <MemorySettings setLoaded={setLoaded} revision={resourceVersions.memories} onResourceWrite={onResourceWrite} activeWorkspace={activeWorkspace} submit={submit}/>}
        {settings && tab === "hooks" && <HookSettings setLoaded={setLoaded} revision={resourceVersions.hooks} onResourceWrite={onResourceWrite} activeWorkspace={activeWorkspace} activeSessionId={activeSessionId} submit={submit}/>}
        {tab === "keybindings" && <>
          <p>Windows / Linux 使用 Ctrl 代替 ⌘，Alt 代替 ⌥。⇧ 表示 Shift。</p>
          <table><tbody>{shortcuts.map(([key,label]) =>
            <tr key={key}><td>{label}</td><td><kbd>{key}</kbd></td></tr>)}</tbody></table>
        </>}
      </fieldset>
    </div>
  </div>;
}

type SectionProps = Pick<SettingsModalProps,"activeWorkspace"|"activeSessionId"|"onResourceWrite"> & {
  revision: number;
  setLoaded: React.Dispatch<React.SetStateAction<SettingsModalProps["resourceVersions"]>>;
  submit: (write:()=>Promise<void>)=>Promise<void>;
};

async function resource<T>(path:string):Promise<T> {
  const response = await fetch("/api/"+path);
  const data = await response.json();
  if(!response.ok) throw new Error(data.error);
  return data;
}

// Only submit changes relative to the draft the user opened. A prior dialog's write may finish mid-edit.
function changedFields<T extends Record<string,string|boolean>>(draft:T, original:T): Partial<T> {
  return Object.fromEntries(Object.entries(draft).filter(([key,value])=>value!==original[key])) as Partial<T>;
}

function MemorySettings({activeWorkspace,submit,revision,setLoaded,onResourceWrite}:SectionProps) {
  const blank = {title:"",content:"",tags:"",scope:"global",workspacePath:activeWorkspace ?? "",pinned:false};
  const [draft,setDraft]=useState(blank);
  const original=useRef(blank);
  const [editing,setEditing]=useState<string>();
  const [q,setQ]=useState("");
  const [scope,setScope]=useState("all");
  const [records,setRecords]=useState<MemoryRecord[]>([]);
  const [loadError,setLoadError]=useState("");
  useEffect(()=>{
    let current=true;
    setLoadError("");
    resource<{memories:MemoryRecord[]}>("memories?"+new URLSearchParams({q,scope})).then(
      data=>{if(current) setRecords(data.memories);},
      error=>{if(current) setLoadError(error.message);}
    ).finally(()=>{if(current) setLoaded(prev=>({...prev,memories:revision}));});
    return ()=>{current=false;};
  },[q,scope,revision]);

  function edit(m?:MemoryRecord) {
    setEditing(m?.id);
    original.current=m ? {title:m.title,content:m.content,tags:m.tags.join(", "),scope:m.scope,
      workspacePath:m.workspacePath ?? activeWorkspace ?? "",pinned:m.pinned} : blank;
    setDraft(original.current);
  }
  function write(method:string,id?:string,body?:object) {
    void submit(async()=>{
      await onResourceWrite("memories",method,id,body);
      if(id===editing) edit();
    });
  }
  function saveMemory() {
    const patch = editing ? changedFields(draft,original.current) : draft;
    write(editing?"PUT":"POST",editing,{
      ...patch,
      tags:patch.tags?.split(/[,，]/).map(t=>t.trim()).filter(Boolean),
      workspacePath:draft.scope==="global" ? undefined : patch.scope==="workspace" ? draft.workspacePath : patch.workspacePath,
    });
  }
  return <>
    <section className="settings-card">
      <div className="settings-row">
        <label>搜索记忆<input name="q" value={q} placeholder="标题、标签或正文" onChange={e=>setQ(e.target.value)} /></label>
        <label>筛选范围<select name="filter" value={scope} onChange={e=>setScope(e.target.value)}>
          <option value="all">全部</option><option value="global">全局</option><option value="workspace">工作区</option>
        </select></label>
      </div>
      {loadError && <div role="alert">{loadError}</div>}
    </section>
    <section className="settings-card">
      <h3>{editing ? "编辑记忆":"新建记忆"}</h3>
      <label>标题<input name="title" maxLength={120} value={draft.title} onChange={e=>setDraft({...draft,title:e.target.value})}/></label>
      <label>正文<textarea name="content" rows={4} maxLength={4000} value={draft.content}
        onChange={e=>setDraft({...draft,content:e.target.value})}/></label>
      <div className="settings-row">
        <label>标签（逗号分隔）<input name="tags" value={draft.tags} onChange={e=>setDraft({...draft,tags:e.target.value})}/></label>
        <label>作用域<select name="scope" value={draft.scope} onChange={e=>setDraft({...draft,scope:e.target.value})}>
          <option value="global">全局</option><option value="workspace">工作区</option>
        </select></label>
      </div>
      {draft.scope==="workspace" && <label>工作区路径<input name="workspacePath" value={draft.workspacePath}
        onChange={e=>setDraft({...draft,workspacePath:e.target.value})}/></label>}
      <div className="settings-row">
        <label className="settings-check"><input type="checkbox" name="pinned" checked={draft.pinned}
          onChange={e=>setDraft({...draft,pinned:e.target.checked})}/>置顶并始终召回</label>
        <button className="btn btn-primary" data-action="save-memory" onClick={saveMemory}>保存记忆</button>
        {editing && <button className="btn" onClick={()=>edit()}>取消编辑</button>}
      </div>
    </section>
    {records.map(m=><section className="settings-card" data-memory={m.id} key={m.id}>
      <div className="settings-row">
        <strong>{m.title}</strong>
        <button className="btn" data-action="pin-memory" onClick={()=>write("PUT",m.id,{pinned:!m.pinned})}>{m.pinned?"取消置顶":"置顶"}</button>
        <button className="btn" data-action="edit-memory" onClick={()=>edit(m)}>编辑</button>
        <button className="btn btn-danger" data-action="delete-memory" onClick={()=>write("DELETE",m.id)}>删除</button>
      </div>
      <small>{m.workspacePath ?? "全局"} · {m.tags.map(t=>"#"+t).join(" ")}</small>
      <pre>{m.content}</pre>
    </section>)}
  </>;
}

function HookSettings({activeWorkspace,activeSessionId,submit,revision,setLoaded,onResourceWrite}:SectionProps) {
  const blank={name:"",event:"before_run",actionType:"inject_prompt",workspaceFilter:"",command:"",promptText:"",timeoutMs:"5000",enabled:true};
  const [draft,setDraft]=useState(blank);
  const original=useRef(blank);
  const [editing,setEditing]=useState<string>();
  const [hooks,setHooks]=useState<LifecycleHookRecord[]>([]);
  const [logs,setLogs]=useState<HookLogRecord[]>([]);
  const [loadError,setLoadError]=useState("");
  const [reload,refresh]=useState(0);
  useEffect(()=>{
    let current=true;
    setLoadError("");
    Promise.all([
      resource<{hooks:LifecycleHookRecord[]}>("hooks"),
      resource<{logs:HookLogRecord[]}>("hooks/logs?limit=20"),
    ]).then(([records,recent])=>{
      if (!current) return;
      setHooks(records.hooks);
      setLogs(recent.logs);
    },error=>{if(current) setLoadError(error.message);})
      .finally(()=>{if(current) setLoaded(prev=>({...prev,hooks:revision}));});
    return ()=>{current=false;};
  },[revision,reload]);
  function edit(h?:LifecycleHookRecord) {
    setEditing(h?.id);
    original.current=h ? {name:h.name,event:h.event,actionType:h.actionType,workspaceFilter:h.workspaceFilter ?? "",
      promptText:h.promptText ?? "",command:h.command ?? "",timeoutMs:String(h.timeoutMs),enabled:h.enabled} : blank;
    setDraft(original.current);
  }
  function write(method:string,id?:string,body?:object) {
    void submit(async()=>{
      await onResourceWrite("hooks",method,id,body);
      if(id===editing) edit();
    });
  }
  const inject=draft.actionType==="inject_prompt";
  function saveHook() {
    const patch = editing ? changedFields(draft,original.current) : draft;
    write(editing?"PUT":"POST",editing,{
      ...patch, timeoutMs:patch.timeoutMs===undefined ? undefined : Number(patch.timeoutMs),
      command:inject ? undefined : patch.command,
      promptText:inject ? patch.promptText : undefined,
    });
  }
  return <>
    <section className="settings-card">
      {loadError && <div role="alert">{loadError}</div>}
      <h3>{editing?"编辑钩子":"新建钩子"}</h3>
      <label>名称<input name="name" value={draft.name} maxLength={120} onChange={e=>setDraft({...draft,name:e.target.value})}/></label>
      <div className="settings-row">
        <label>触发事件<select name="event" value={draft.event} onChange={e=>setDraft({...draft,event:e.target.value,
          actionType:e.target.value==="before_run"?draft.actionType:"command"})}>
          <option value="before_run">运行前</option><option value="after_run">运行后</option>
          <option value="session_created">创建会话后</option><option value="after_compact">压缩后</option>
        </select></label>
        <label>动作<select name="actionType" value={draft.actionType} onChange={e=>setDraft({...draft,actionType:e.target.value})}>
          <option value="inject_prompt" disabled={draft.event!=="before_run"}>注入提示词</option>
          <option value="command">执行命令</option>
        </select></label>
      </div>
      <label>工作区目录（含子目录）<input name="workspaceFilter" value={draft.workspaceFilter} placeholder="留空匹配全部工作区"
        onChange={e=>setDraft({...draft,workspaceFilter:e.target.value})}/></label>
      {inject ? <label>提示词<textarea name="promptText" value={draft.promptText} rows={4} maxLength={8000}
        onChange={e=>setDraft({...draft,promptText:e.target.value})}/></label> :
        <label>命令 · 以本机权限运行，仅填写可信命令<textarea name="command" value={draft.command} rows={3} maxLength={2000}
          onChange={e=>setDraft({...draft,command:e.target.value})}/></label>}
      <div className="settings-row">
        <label>超时（毫秒）<input type="number" name="timeoutMs" min={100} max={15000} value={draft.timeoutMs}
          onChange={e=>setDraft({...draft,timeoutMs:e.target.value})}/></label>
        <label className="settings-check"><input type="checkbox" name="enabled" checked={draft.enabled}
          onChange={e=>setDraft({...draft,enabled:e.target.checked})}/>启用</label>
        <button className="btn btn-primary" data-action="save-hook" onClick={saveHook}>保存钩子</button>
        {editing && <button className="btn" onClick={()=>edit()}>取消编辑</button>}
      </div>
    </section>
    {hooks.map(h=><section className="settings-card" data-hook={h.id} key={h.id}>
      <div className="settings-row">
        <strong>{h.name}</strong>
        <button className="btn" data-action="toggle-hook" onClick={()=>write("PUT",h.id,{enabled:!h.enabled})}>{h.enabled?"停用":"启用"}</button>
        <button className="btn" data-action="test-hook" onClick={()=>write("POST",h.id+"/test",{
          sessionId:activeSessionId,workspacePath:activeWorkspace})}>测试触发</button>
        <button className="btn" data-action="edit-hook" onClick={()=>edit(h)}>编辑</button>
        <button className="btn btn-danger" data-action="delete-hook" onClick={()=>write("DELETE",h.id)}>删除</button>
      </div>
      <small>{h.event} · {h.actionType} · {h.workspaceFilter ?? "全部工作区"}</small>
    </section>)}
    <section className="settings-card" data-hook-logs="">
      <div className="settings-row"><strong>最近执行日志</strong>
        <button className="btn" data-action="refresh-logs" onClick={()=>refresh(n=>n+1)}>刷新</button></div>
      {!logs.length && <small>暂无执行记录</small>}
      {logs.map(l=><div key={l.id}>
        <div className="settings-row"><span className="pill" data-status={l.status}>{l.status}</span>
          <strong>{l.hookName}</strong><small>{new Date(l.createdAt).toLocaleString()} · 退出码 {l.exitCode ?? "—"} · {l.durationMs} ms</small></div>
        {l.output && <pre>{l.output}</pre>}
      </div>)}
    </section>
  </>;
}
