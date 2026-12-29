import { useState, useEffect, useRef } from "react";
import type { SettingsModalProps } from "../../SettingsModal";
import { type Ask, resource, changedFields, SettingText, SettingToggle, SettingNumber } from "../controls";
import type { MemoryRecord } from "../../../core/types";
type SectionProps = Pick<SettingsModalProps, "activeWorkspace" | "activeSessionId" | "onResourceWrite"> & {
  ask: Ask;
  revision: number;
  setLoaded: React.Dispatch<React.SetStateAction<SettingsModalProps["resourceVersions"]>>;
  submit: (write: () => Promise<void>) => Promise<void>;
};

export function MemorySection({ ask, activeWorkspace, submit, revision, setLoaded, onResourceWrite }: SectionProps) {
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
  }, [q, scope, revision, activeWorkspace]);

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
