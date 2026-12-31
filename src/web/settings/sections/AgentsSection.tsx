import { useState } from "react";
import type { AgentPreset } from "../../../core/types";
import {
  resource,
  useResource,
  SettingGroup,
  SettingNumber,
  SettingText,
  SettingSelect,
  SettingToggle,
  type SectionProps,
} from "../controls";
const url = "agents/presets";
const effort = { low: "低", medium: "中", high: "高" };
export function AgentsSection({
  backends,
  path,
  open,
  submit,
  ask,
}: SectionProps & { backends: { id: string; name: string }[] }) {
  const { data, error, reload } = useResource<{ presets: AgentPreset[] }>(url);
  const [draft, set] = useState<AgentPreset>();
  function edit(p?: AgentPreset) {
    set(p ?? { id: "", name: "", instructions: "", enabled: true });
    open(p?.name ?? "新建专家");
  }
  function write(method: string, suffix = "", body?: object) {
    void submit(async () => {
      await resource(url + suffix, { method, body: JSON.stringify(body) });
      reload();
      open();
    });
  }
  const options = backends.map((b) => (
    <option value={b.id} key={b.id}>
      {b.name}
    </option>
  ));
  if (path.length && draft) {
    const { builtin, useCount, updatedAt, createdAt, ...fields } = draft;
    return (
      <SettingGroup title="专家配置">
        {(["id", "name", "role", "description", "goodAt", "model", "instructions"] as const).map((key, i) => (
          <label className="setting-row" key={key}>
            {["ID", "名称", "角色", "简介", "擅长", "模型", "指令"][i]}
            <textarea
              disabled={!!createdAt && key === "id"}
              rows={key === "instructions" ? 6 : 1}
              value={fields[key] ?? ""}
              onChange={(e) => set({ ...draft, [key]: e.target.value })}
            />
          </label>
        ))}
        <label className="setting-row">
          后端
          <select value={draft.backendId ?? ""} onChange={(e) => set({ ...draft, backendId: e.target.value })}>
            <option value="">不限</option>
            {options}
          </select>
        </label>
        <label className="setting-row">
          推理强度
          <select
            value={draft.reasoningEffort ?? ""}
            onChange={(e) =>
              set({ ...draft, reasoningEffort: (e.target.value || undefined) as AgentPreset["reasoningEffort"] })
            }
          >
            <option value="">继承</option>
            {Object.entries(effort).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
        </label>
        {(["enabled", "isolated"] as const).map((k) => (
          <label className="setting-row" key={k}>
            {k === "enabled" ? "启用" : "隔离记忆"}
            <input type="checkbox" checked={!!draft[k]} onChange={(e) => set({ ...draft, [k]: e.target.checked })} />
          </label>
        ))}
        <button
          className="btn"
          onClick={() =>
            write(createdAt ? "PUT" : "POST", createdAt ? "/" + draft.id : "", {
              ...fields,
              reasoningEffort: fields.reasoningEffort ?? null,
            })
          }
        >
          保存专家
        </button>
      </SettingGroup>
    );
  }
  return (
    <>
      <SettingGroup title="团队与编排">
        <SettingToggle id="agents.enabled" />
        <SettingToggle id="agents.subAgentsEnabled" />
        <SettingNumber id="agents.maxToolRounds" min={1} max={32} step={1} />
        <SettingNumber id="agents.maxWorkersPerLead" min={1} max={16} step={1} />
        <SettingSelect id="agents.workerReasoningEffort" options={{ inherit: "继承", ...effort }} />
        <SettingSelect id="agents.codingAgentBackendId">
          <option value="">继承</option>
          {options}
        </SettingSelect>
        <SettingText id="agents.externalEditor" hint="auto、vscode、cursor、zed 或可执行文件路径" />
      </SettingGroup>
      <SettingGroup title="专家花名册">
        {error}
        <div className="settings-row">
          <button className="btn" onClick={() => edit()}>
            新建专家
          </button>
          <button className="btn" onClick={() => ask("重置内置专家？", () => write("POST", "/restore-builtins"))}>
            恢复内置
          </button>
        </div>
        {data?.presets.map((p) => (
          <div className="setting-row" key={p.id}>
            <button className="btn btn-ghost row-title-btn" onClick={() => edit(p)}>
              {p.name}
            </button>
            <small>
              {p.enabled ? "已启用" : "已停用"} · 使用 {p.useCount} 次
            </small>
            <button className="btn" onClick={() => ask("删除 " + p.name + "？", () => write("DELETE", "/" + p.id))}>
              删除
            </button>
          </div>
        ))}
      </SettingGroup>
    </>
  );
}
