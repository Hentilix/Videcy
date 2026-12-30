import { useContext, useState } from "react";
import type { ImageEndpoint } from "../../../core/types";
import {
  PreferenceContext,
  SettingGroup,
  SettingSelect,
  SettingRow,
  resource,
  useResource,
  type SectionProps,
} from "../controls";
const base = "ext/image-gen/";
export default function ImageGenSection({ submit, ask }: SectionProps) {
  const {
    settings: { imageGen: s, secrets },
    change,
  } = useContext(PreferenceContext)!;
  const { data, error } = useResource<{ models: ImageEndpoint[]; ratios: string[] }>(base + "models");
  const [draft, set] = useState<ImageEndpoint>();
  const [editing, edit] = useState(false);
  const [prompt, write] = useState(""),
    [image, show] = useState("");
  const official = data?.models.slice(0, 2) ?? [];
  const models = [...official, ...s.customEndpoints];

  function remove(id: string) {
    change("imageGen", {
      customEndpoints: s.customEndpoints.filter((e) => e.id !== id),
      ...(s.defaultModel === id && { defaultModel: "" }),
    });
  }
  if (draft)
    return (
      <SettingGroup title="生图端点">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!editing && models.some((e) => e.id === draft.id)) {
              void submit(async () => {
                throw Error("端点名称已存在");
              });
              return;
            }
            change("imageGen", {
              customEndpoints: [...s.customEndpoints.filter((e) => e.id !== draft.id), draft],
            });
            set(undefined);
          }}
        >
          <label className="setting-row">
            端点名称
            <input
              required
              disabled={editing}
              pattern="[-A-Za-z0-9_.]+"
              value={draft.id}
              onChange={(e) => set({ ...draft, id: e.target.value })}
            />
          </label>
          <label className="setting-row">
            协议
            <select
              value={draft.protocol}
              onChange={(e) => set({ ...draft, protocol: e.target.value as ImageEndpoint["protocol"] })}
            >
              <option value="openai">OpenAI Images</option>
              <option value="gemini">Gemini Image</option>
            </select>
          </label>
          <label className="setting-row">
            服务根地址
            <input
              required
              type="url"
              placeholder="https://…/v1"
              value={draft.baseUrl}
              onChange={(e) => set({ ...draft, baseUrl: e.target.value })}
            />
          </label>
          <label className="setting-row">
            模型 ID
            <input required value={draft.model} onChange={(e) => set({ ...draft, model: e.target.value })} />
          </label>
          <label className="setting-row">
            密钥名称
            <select value={draft.apiKeySecret} onChange={(e) => set({ ...draft, apiKeySecret: e.target.value })}>
              <option value="">无需认证</option>
              {secrets.map((k) => (
                <option key={k.key}>{k.key}</option>
              ))}
            </select>
          </label>
          <label className="setting-row">
            允许本机回环地址
            <input
              type="checkbox"
              checked={draft.allowLocalEndpoint}
              onChange={(e) => set({ ...draft, allowLocalEndpoint: e.target.checked })}
            />
          </label>
          <button className="btn">保存端点</button>
          <button className="btn" type="button" onClick={() => set(undefined)}>
            取消
          </button>
        </form>
      </SettingGroup>
    );
  const selected = models.find((m) => m.id === s.defaultModel);
  return (
    <>
      <SettingGroup title="图像生成">
        {error}
        <SettingSelect
          id="imageGen.defaultModel"
          hint={selected?.apiKeySecret ? "使用密钥 " + selected.apiKeySecret : undefined}
        >
          <option value="">请选择</option>
          {models.map((m) => (
            <option key={m.id} value={m.id}>
              {m.id} · {m.model}
            </option>
          ))}
        </SettingSelect>
        <SettingSelect id="imageGen.aspectRatio">
          {data?.ratios.map((r) => (
            <option key={r}>{r}</option>
          ))}
        </SettingSelect>
        <SettingRow id="imageGen.customEndpoints">
          <button
            className="btn"
            disabled={s.customEndpoints.length >= 20}
            onClick={() => {
              edit(false);
              set({
                id: "",
                model: "",
                protocol: "openai",
                baseUrl: "",
                allowLocalEndpoint: false,
                apiKeySecret: "",
              });
            }}
          >
            添加端点
          </button>
        </SettingRow>
        {s.customEndpoints.map((e) => (
          <div className="setting-row" key={e.id}>
            <button
              className="btn"
              onClick={() => {
                edit(true);
                set(e);
              }}
            >
              {e.id} · {e.model}
            </button>
            <button className="btn" onClick={() => ask("删除端点 " + e.id + "？", () => remove(e.id))}>
              删除
            </button>
          </div>
        ))}
      </SettingGroup>
      <SettingGroup title="测试生图">
        <label className="setting-row">
          提示词
          <textarea value={prompt} onChange={(e) => write(e.target.value)} />
        </label>
        <button
          className="btn"
          disabled={!selected || !prompt.trim()}
          onClick={() =>
            ask("调用生图服务可能产生费用，确认生成？", () =>
              submit(async () => {
                show("");
                const result = await resource<{ image: string }>(base + "test", {
                  method: "POST",
                  body: JSON.stringify({ prompt }),
                });
                show(result.image);
              }),
            )
          }
        >
          生成测试图像
        </button>
        {image && <img src={image} style={{ maxWidth: "100%" }} alt="生图结果" />}
      </SettingGroup>
    </>
  );
}
