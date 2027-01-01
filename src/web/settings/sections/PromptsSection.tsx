import { useState } from "react";
import type { PromptTemplate } from "../../../core/types";
import { extractPromptVariables, resolvePromptTemplate } from "../../../core/settings-schema";
import type { SettingsModalProps } from "../../SettingsModal";
import type { Submit } from "../SettingsShell";
import { SettingGroup } from "../controls";

export function PromptsSection({
  prompts,
  submit,
  onSectionChange,
  activeSessionReady,
  onInsertPrompt,
  onClose,
  activeSessionId,
  activeWorkspace,
  template,
  setTemplate,
}: Pick<
  SettingsModalProps,
  "onSectionChange" | "activeSessionReady" | "onInsertPrompt" | "onClose" | "activeSessionId" | "activeWorkspace"
> & {
  prompts: PromptTemplate[];
  submit: Submit;
  template?: PromptTemplate;
  setTemplate: (prompt: PromptTemplate) => void;
}) {
  const [editing, setEditing] = useState<PromptTemplate>();
  const [draft, setDraft] = useState({ name: "", title: "", description: "", content: "" });
  const [values, setValues] = useState<Record<string, string>>({});
  function edit(prompt?: PromptTemplate) {
    setEditing(prompt);
    setDraft({
      name: prompt?.name ?? "",
      title: prompt?.title ?? "",
      description: prompt?.description ?? "",
      content: prompt?.content ?? "",
    });
  }

  function save(method: "PUT" | "POST" | "DELETE", id?: string, body?: object) {
    void submit(async () => {
      await onSectionChange("prompts", method, id, body);
      if (method !== "DELETE" || editing?.id === id) edit();
    });
  }
  function saveDraft() {
    if (!editing) return save("POST", undefined, draft);
    // The original public draft may contain redactions. Never write unchanged fields back.
    const patch = {
      ...(draft.name !== editing.name && { name: draft.name }),
      ...(draft.title !== editing.title && { title: draft.title }),
      ...(draft.description !== (editing.description ?? "") && { description: draft.description || null }),
      ...(draft.content !== editing.content && { content: draft.content }),
    };
    if (!Object.keys(patch).length) return edit();
    save("PUT", editing.id, patch);
  }
  function insert(text: string) {
    onInsertPrompt(text);
    onClose();
  }
  function prepare(prompt: PromptTemplate) {
    const names = extractPromptVariables(prompt.content);
    if (!names.length) return insert(prompt.content);
    const today = new Date();
    const date = [today.getFullYear(), today.getMonth() + 1, today.getDate()]
      .map((n) => String(n).padStart(2, "0"))
      .join("-");
    const defaults: Record<string, string> = { cwd: activeWorkspace ?? "", date };
    setValues(Object.fromEntries(names.map((name) => [name, Object.hasOwn(defaults, name) ? defaults[name] : ""])));
    setTemplate(prompt);
    if (names.includes("branch"))
      void submit(async () => {
        const query = new URLSearchParams(activeSessionId ? { sessionId: activeSessionId } : {});
        const response = await fetch("/api/ext/workspace-artifacts/changes?" + query);
        if (!response.ok) throw new Error("分支读取失败，请手动填写");
        const { branch } = await response.json();
        if (branch) setValues((previous) => ({ ...previous, branch }));
      });
  }
  if (template) {
    const preview = resolvePromptTemplate(template.content, values);
    return (
      <div className="settings-stack" data-settings-subview="prompt-vars">
        <SettingGroup title={template.title}>
          <div className="settings-grid">
            {Object.entries(values).map(([name, value]) => (
              <label key={name}>
                <code>{"{{" + name + "}}"}</code>
                <input
                  className="settings-mono"
                  name={name}
                  value={value}
                  onChange={(e) => setValues({ ...values, [name]: e.target.value })}
                />
              </label>
            ))}
          </div>
        </SettingGroup>
        <SettingGroup
          title="预览"
          actions={
            <button
              className="btn btn-primary"
              data-action="confirm-insert-prompt"
              disabled={!activeSessionReady}
              onClick={() => insert(preview)}
            >
              插入对话
            </button>
          }
        >
          <pre className="settings-pre">{preview}</pre>
        </SettingGroup>
      </div>
    );
  }
  return (
    <div className="settings-stack">
      <SettingGroup title={editing ? "编辑模板" : "新建模板"}>
        <div className="settings-stack">
          <div className="settings-grid">
            <label>
              命令名
              <input
                className="settings-mono"
                name="name"
                placeholder="review"
                value={draft.name}
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
              />
            </label>
            <label>
              标题
              <input
                name="title"
                maxLength={80}
                value={draft.title}
                onChange={(e) => setDraft({ ...draft, title: e.target.value })}
              />
            </label>
          </div>
          <label>
            描述（可选）
            <input
              name="description"
              maxLength={160}
              value={draft.description}
              onChange={(e) => setDraft({ ...draft, description: e.target.value })}
            />
          </label>
          <label>
            正文
            <textarea
              className="settings-mono"
              rows={4}
              name="content"
              maxLength={16000}
              value={draft.content}
              onChange={(e) => setDraft({ ...draft, content: e.target.value })}
            />
          </label>
          <div className="settings-toolbar">
            <button className="btn btn-primary" data-action="save-prompt" onClick={saveDraft}>
              保存模板
            </button>
            {editing && (
              <button className="btn" onClick={() => edit()}>
                取消编辑
              </button>
            )}
          </div>
        </div>
      </SettingGroup>
      <SettingGroup title="已保存模板">
        {!prompts.length && <p className="settings-empty">暂无提示词模板</p>}
        {prompts.map((p) => (
          <div className="setting-row" key={p.id} data-prompt={p.name}>
            <div>
              <div className="settings-toolbar">
                <code>/{p.name}</code>
                <strong>{p.title}</strong>
                {extractPromptVariables(p.content).map((name) => (
                  <code className="settings-status settings-mono" key={name}>
                    {"{{" + name + "}}"}
                  </code>
                ))}
              </div>
              {p.description && <small>{p.description}</small>}
            </div>
            <div className="settings-toolbar">
              <button
                className="btn"
                data-action="insert-prompt"
                disabled={!activeSessionReady}
                onClick={() => prepare(p)}
              >
                插入
              </button>
              <button className="btn" data-action="edit-prompt" onClick={() => edit(p)}>
                编辑
              </button>
              <button className="btn btn-danger" data-action="delete-prompt" onClick={() => save("DELETE", p.id)}>
                删除
              </button>
            </div>
          </div>
        ))}
      </SettingGroup>
    </div>
  );
}
