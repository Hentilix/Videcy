import { useState, useEffect, useRef, useContext } from "react";
import type { SettingsModalProps } from "../../SettingsModal";
import { type Ask, PreferenceContext, SettingGroup, useResource, resource, changedFields, SettingText, SettingToggle, SettingNumber } from "../controls";
import type { MemoryRecord } from "../../../core/types";
type SectionProps = Pick<SettingsModalProps, "activeWorkspace" | "activeSessionId" | "onResourceWrite"> & {
  gate:(name:string,content:React.ReactNode)=>React.ReactNode;
  ask: Ask;
  revision: number;
  setLoaded: React.Dispatch<React.SetStateAction<SettingsModalProps["resourceVersions"]>>;
  submit: (write: () => Promise<void>) => Promise<void>;
};

export function MemorySection({ gate, ask, activeWorkspace, submit, revision, setLoaded, onResourceWrite }: SectionProps) {
  const [version,refresh]=useState(0);
  const blank = {
    title: "",
    content: "",
    tags: "",
    scope: "global",
    workspacePath: activeWorkspace ?? "",
    pinned: false,
  };
  const [draft, setDraft] = useState(blank);
  const original = useRef(blank);
  const [editing, setEditing] = useState<string>();
  const [q, setQ] = useState("");
  const [scope, setScope] = useState("all");
  const [records, setRecords] = useState<MemoryRecord[]>([]);
  const [loadError, setLoadError] = useState("");
  useEffect(() => {
    let current = true;
    setLoadError("");
    resource<{ memories: MemoryRecord[] }>(
      "memories?" +
        new URLSearchParams({
          q,
          scope,
          ...(scope === "workspace" && activeWorkspace ? { workspacePath: activeWorkspace } : {}),
        }),
    )
      .then(
        (data) => {
          if (current) setRecords(data.memories);
        },
        (error) => {
          if (current) setLoadError(error.message);
        },
      )
      .finally(() => {
        if (current) setLoaded((prev) => ({ ...prev, memories: revision }));
      });
    return () => {
      current = false;
    };
  }, [q, scope, revision, activeWorkspace, version]);

  function edit(m?: MemoryRecord) {
    setEditing(m?.id);
    original.current = m
      ? {
          title: m.title,
          content: m.content,
          tags: m.tags.join(", "),
          scope: m.scope,
          workspacePath: m.workspacePath ?? activeWorkspace ?? "",
          pinned: m.pinned,
        }
      : blank;
    setDraft(original.current);
  }
  function write(method: string, id?: string, body?: object) {
    void submit(async () => {
      await onResourceWrite("memories", method, id, body);
      if (id === editing || id?.startsWith("?")) edit();
    });
  }
  function saveMemory() {
    const patch = editing ? changedFields(draft, original.current) : draft;
    write(editing ? "PUT" : "POST", editing, {
      ...patch,
      tags: patch.tags
        ?.split(/[,，]/)
        .map((t) => t.trim())
        .filter(Boolean),
      workspacePath:
        draft.scope === "global" ? undefined : patch.scope === "workspace" ? draft.workspacePath : patch.workspacePath,
    });
  }
  const query =
    "?" +
    new URLSearchParams({
      scope,
      ...(scope === "workspace" && activeWorkspace ? { workspacePath: activeWorkspace } : {}),
    });
  return (
    <>
      <SettingText id="memory.source" hint="builtin 或 mcp:服务器名" />
      <SettingToggle id="memory.enabled" />
      <SettingToggle id="memory.autoRetrieve" />
      <SettingNumber id="memory.maxRetrievedMemories" min={1} max={20} step={1} />
      <SettingNumber id="memory.maxChars" min={200} max={12000} step={1} />
      {gate("memory-maintenance",<Maintenance ask={ask} submit={submit} revision={revision} refresh={()=>refresh(n=>n+1)}/>)}
      <section className="settings-card">
        <div className="settings-row">
          <label>
            搜索记忆
            <input name="q" value={q} placeholder="标题、标签或正文" onChange={(e) => setQ(e.target.value)} />
          </label>
          <label>
            筛选范围
            <select name="filter" value={scope} onChange={(e) => setScope(e.target.value)}>
              <option value="all">全部</option>
              <option value="global">全局</option>
              <option value="workspace">工作区</option>
            </select>
          </label>
        </div>
        <div className="settings-row">
          <a download="memories.json" href={"/api/memories/export" + query}>
            导出 JSON
          </a>
          <button
            className="btn btn-danger"
            data-action="clear-memories"
            disabled={scope === "workspace" && !activeWorkspace}
            onClick={() =>
              ask(
                "清空" +
                  (scope === "all" ? "全部" : scope === "global" ? "全局" : activeWorkspace) +
                  "记忆？范围内未匹配搜索的记录也会删除。",
                () => write("DELETE", query),
              )
            }
          >
            清空范围
          </button>
        </div>
        {loadError && <div role="alert">{loadError}</div>}
      </section>
      <section className="settings-card">
        <h3>{editing ? "编辑记忆" : "新建记忆"}</h3>
        <label>
          标题
          <input
            name="title"
            maxLength={120}
            value={draft.title}
            onChange={(e) => setDraft({ ...draft, title: e.target.value })}
          />
        </label>
        <label>
          正文
          <textarea
            name="content"
            rows={4}
            maxLength={4000}
            value={draft.content}
            onChange={(e) => setDraft({ ...draft, content: e.target.value })}
          />
        </label>
        <div className="settings-row">
          <label>
            标签（逗号分隔）
            <input name="tags" value={draft.tags} onChange={(e) => setDraft({ ...draft, tags: e.target.value })} />
          </label>
          <label>
            作用域
            <select name="scope" value={draft.scope} onChange={(e) => setDraft({ ...draft, scope: e.target.value })}>
              <option value="global">全局</option>
              <option value="workspace">工作区</option>
            </select>
          </label>
        </div>
        {draft.scope === "workspace" && (
          <label>
            工作区路径
            <input
              name="workspacePath"
              value={draft.workspacePath}
              onChange={(e) => setDraft({ ...draft, workspacePath: e.target.value })}
            />
          </label>
        )}
        <div className="settings-row">
          <label className="settings-check">
            <input
              type="checkbox"
              name="pinned"
              checked={draft.pinned}
              onChange={(e) => setDraft({ ...draft, pinned: e.target.checked })}
            />
            永久置顶并始终召回
          </label>
          <button className="btn btn-primary" data-action="save-memory" onClick={saveMemory}>
            保存记忆
          </button>
          {editing && (
            <button className="btn" onClick={() => edit()}>
              取消编辑
            </button>
          )}
        </div>
      </section>
      {records.map((m) => (
        <section className="settings-card" data-memory={m.id} key={m.id}>
          <div className="settings-row">
            <strong>{m.title}</strong>
            <button className="btn" data-action="pin-memory" onClick={() => write("PUT", m.id, { pinned: !m.pinned })}>
              {m.pinned ? "取消置顶" : "置顶"}
            </button>
            <button className="btn" data-action="edit-memory" onClick={() => edit(m)}>
              编辑
            </button>
            <button
              className="btn btn-danger"
              data-action="delete-memory"
              onClick={() => ask("删除记忆「" + m.title + "」？", () => write("DELETE", m.id))}
            >
              删除
            </button>
          </div>
          <small>
            {m.pinned ? "永久" : "临时"} · {m.workspacePath ?? "全局"} · {m.tags.map((t) => "#" + t).join(" ")}
          </small>
          <pre>{m.content}</pre>
        </section>
      ))}
    </>
  );
}

function Maintenance({ ask, submit, refresh, revision }: Pick<SectionProps, "ask" | "submit" | "revision"> & { refresh: () => void }) {
  const base = "ext/memory-maintenance/";
  const { embeddingModel } = useContext(PreferenceContext)!.settings.memory;
  const vectors = useResource<{ count: number; total: number; pending: number }>(
    base + "embeddings/status?model=" + encodeURIComponent(embeddingModel) + "&revision=" + revision,
  );
  const archives = useResource<{
    archives: { id: string; title: string; reason: string; restoredAt: number | null }[];
  }>(base + "archives");
  const runs = useResource<{ runs: { id: string; at: number; count: number; purged: number }[] }>(
    base + "sleep/runs",
  );
  const [preview, set] = useState<{ title: string; reason: string }[]>();
  function post(path: string, body = {}) {
    return submit(async () => {
      const data = await resource<{ actions: { title: string; reason: string }[] }>(base + path, {
        method: "POST",
        body: JSON.stringify(body),
      });
      if (path === "sleep/preview") {
        set(data.actions);
        return;
      }
      set(undefined);
      vectors.reload();
      archives.reload();
      runs.reload();
      refresh();
    });
  }
  return (
    <>
      <SettingGroup title="增强召回">
        <SettingNumber id="memory.similarityThreshold" min={0} max={1} step={0.01} />
        <SettingToggle id="memory.queryRewriting" hint="由工具模型改写检索词，原始提问保持不变" />
        <SettingToggle id="memory.autoSummarize" hint="总结保存到当前工作区。未指定工具模型时使用本地摘录。" />
        <SettingText id="memory.memoryToolModel" hint="后端::模型，留空沿用通用工具模型" />
      </SettingGroup>
      <SettingGroup title="云端向量">
        <SettingToggle id="memory.embeddingEnabled" hint="启用后查询会发往向量服务，重建时发送记忆正文" />
        <SettingText id="memory.embeddingBaseUrl" hint="留空使用 OpenAI 官方 v1 服务" />
        <SettingText id="memory.embeddingModel" />
        <SettingText id="memory.embeddingApiKeySecret" hint="仅填写密钥中心的键名" />
        <SettingToggle id="memory.embeddingAllowLocalEndpoint" />
        {vectors.error}
        <div className="setting-row">
          {vectors.data && `索引 ${vectors.data.count} / ${vectors.data.total} · 待重建 ${vectors.data.pending}`}
          <button
            className="btn"
            onClick={() => ask("将记忆发送到向量服务并重建索引？", () => post("embeddings/rebuild"))}
          >
            重建向量
          </button>
        </div>
      </SettingGroup>
      <SettingGroup title="睡眠整理">
        <SettingToggle id="memory.sleepEnabled" />
        <SettingText id="memory.sleepTime" />
        <SettingToggle id="memory.sleepCrossChannelDedup" />
        <SettingNumber id="memory.sleepTempRetentionDays" min={1} max={3650} step={1} />
        <SettingNumber id="memory.sleepArchiveRetentionDays" min={1} max={3650} step={1} />
        <SettingNumber id="memory.sleepMergeThreshold" min={0.5} max={0.99} step={0.01} />
        <SettingToggle id="memory.sleepModelMergeEnabled" hint="需指定工具模型，将相似记忆发给模型判断" />
        <SettingNumber id="memory.sleepModelMergeMinScore" min={0.3} max={0.95} step={0.01} />
        <SettingNumber id="memory.sleepBatchSize" min={5} max={200} step={1} />
        <button className="btn" onClick={() => post("sleep/preview")}>
          预览整理
        </button>
        <button
          className="btn"
          onClick={() => ask("归档重复和过期临时记忆，并永久清除超期归档？", () => post("sleep/run"))}
        >
          立即整理
        </button>
        <a download="memories.json" href={"/api/" + base + "export"}>
          导出记忆
        </a>
        {preview && (
          <div>
            预计归档 {preview.length} 条
            {preview.map((a, i) => (
              <p key={i}>
                {a.title} · {a.reason === "duplicate" ? "重复" : "过期"}
              </p>
            ))}
          </div>
        )}
        {runs.error || archives.error}
        <details>
          <summary>整理历史</summary>
          {runs.data?.runs.map((r) => (
            <p key={r.id}>
              {new Date(r.at).toLocaleString()} · 归档 {r.count} · 清除 {r.purged}
            </p>
          ))}
        </details>
        {archives.data?.archives
          .filter((a) => !a.restoredAt)
          .map((a) => (
            <div className="setting-row" key={a.id}>
              {a.title} · {a.reason === "duplicate" ? "重复" : "过期"}
              <button className="btn" onClick={() => post("archives/restore", { id: a.id })}>
                恢复记忆
              </button>
            </div>
          ))}
      </SettingGroup>
    </>
  );
}
