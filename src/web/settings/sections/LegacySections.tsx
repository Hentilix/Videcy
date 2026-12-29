import { useEffect, useRef, useState } from "react";
import type { MemoryRecord, LifecycleHookRecord, HookLogRecord, ProviderConfigPatch, ProviderStatusView, SendShortcut } from "../../../core/types";
import type { SettingsModalProps } from "../../SettingsModal";
import { SendShortcutSelect } from "../controls";

const shortcuts = [
  ["⌘⇧K", "任务看板 (Board)"],
  ["⌘K", "命令面板"], ["⌘,", "设置中心"], ["⌘⇧F", "搜索历史消息"], ["⌘B", "切换侧边栏"],
  ["⌘⌥⇧A", "切换主题"], ["⌘⇧I", "上下文检查器"], ["⌘⇧E", "工作区文件"],
  ["⌘⌥S", "侧边问答 (Side Chat)"], ["⌘⇧Enter", "运行中立即插队 (Steer)"],
  ["⌘S", "暂存或恢复草稿"], ["⌘⇧P", "收藏或取消收藏"], ["Enter", "发送消息"],
  ["Shift+Enter", "换行"], ["@", "补全工作区文件"], ["/", "补全模板或输入命令"],
  ["↑ / ↓", "选择候选项"], ["Enter / Tab", "插入补全内容"], ["Esc", "关闭最上层弹窗或取消编辑"],
];

export function ProviderCard({provider, saving, save}: {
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

export function KeybindingsSection({shortcut}:{shortcut:SendShortcut}) {
  return <>
    <SendShortcutSelect/>
    <p>Windows / Linux 使用 Ctrl 代替 ⌘，Alt 代替 ⌥。⇧ 表示 Shift。</p>
    <table><tbody>{shortcuts.map(([key,label]) => {
      const binding = shortcut === "enter" ? key : label === "发送消息" ? "⌘Enter" : label === "换行" ? "Enter / Shift+Enter" : key;
      return <tr key={label}><td>{label}</td><td><kbd>{binding}</kbd></td></tr>;
    })}</tbody></table>
  </>;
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

export function MemorySettings({activeWorkspace,submit,revision,setLoaded,onResourceWrite}:SectionProps) {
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

export function HookSettings({activeWorkspace,activeSessionId,submit,revision,setLoaded,onResourceWrite}:SectionProps) {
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
