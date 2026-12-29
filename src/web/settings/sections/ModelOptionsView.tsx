import { useState } from "react";
import type { ProviderModelConfig } from "../../../core/types";
import type { Submit } from "../SettingsShell";

export function ModelOptionsView({
  model,
  save,
  submit,
}: {
  model: ProviderModelConfig;
  save: (m: ProviderModelConfig) => Promise<void>;
  submit: Submit;
}) {
  const [draft, set] = useState(model);
  const [extra, edit] = useState(JSON.stringify(model.extraBody ?? {}, null, 2));
  const labels = {
    inputPerMillion: "输入",
    outputPerMillion: "输出",
    cacheReadPerMillion: "缓存读取",
    cacheWritePerMillion: "缓存写入",
  };
  return (
    <section className="settings-card" data-model-options={model.id}>
      <label>
        显示名称
        <input
          name="modelName"
          maxLength={120}
          value={draft.name ?? ""}
          onChange={(e) => set({ ...draft, name: e.target.value || undefined })}
        />
      </label>
      <div className="settings-row">
        {(["vision", "tools", "reasoning"] as const).map((k) => (
          <label key={k}>
            {{ vision: "视觉", tools: "工具", reasoning: "推理" }[k]}
            <select
              name={k}
              value={String(draft.capabilities?.[k] ?? "")}
              onChange={(e) =>
                set({
                  ...draft,
                  capabilities: { ...draft.capabilities, [k]: e.target.value ? e.target.value === "true" : undefined },
                })
              }
            >
              <option value="">默认</option>
              <option value="true">支持</option>
              <option value="false">不支持</option>
            </select>
          </label>
        ))}
      </div>
      <div className="settings-row">
        {(["contextWindow", "maxOutputTokens"] as const).map((k) => (
          <label key={k}>
            {k === "contextWindow" ? "上下文窗口" : "最大输出"}
            <input
              type="number"
              name={k}
              value={draft[k] ?? ""}
              onChange={(e) => set({ ...draft, [k]: e.target.value ? Number(e.target.value) : undefined })}
            />
          </label>
        ))}
      </div>
      <h3>费用 · USD / 百万 Token</h3>
      <div className="settings-row">
        {(Object.keys(labels) as (keyof typeof labels)[]).map((k) => (
          <label key={k}>
            {labels[k]}
            <input
              name={k}
              type="number"
              min="0"
              step="any"
              value={draft.pricing?.[k] ?? ""}
              onChange={(e) =>
                set({
                  ...draft,
                  pricing: { ...draft.pricing, [k]: e.target.value ? Number(e.target.value) : undefined },
                })
              }
            />
          </label>
        ))}
      </div>
      <label>
        附加请求参数 · JSON
        <textarea name="extraBody" rows={5} value={extra} onChange={(e) => edit(e.target.value)} />
      </label>
      <button
        className="btn btn-primary"
        data-action="save-model"
        onClick={() => void submit(() => save({ ...draft, extraBody: JSON.parse(extra) }))}
      >
        保存模型选项
      </button>
    </section>
  );
}
