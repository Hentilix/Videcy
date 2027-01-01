import { useState, useContext } from "react";
import { presets, colorKeys, validTheme, isSafeCssColor } from "../../themes";
import type { CustomThemeDefinition } from "../../../core/types";
import type { SettingsModalProps } from "../../SettingsModal";
import { PreferenceContext, SettingSelect, SettingGroup, type SectionProps } from "../controls";
type Draft = Omit<CustomThemeDefinition, "updatedAt">;
export function ThemesSection({
  path,
  open,
  ask,
  submit,
  write,
}: SectionProps & { write: SettingsModalProps["onSectionChange"] }) {
  const {
    settings: { customThemes, themes },
    change,
  } = useContext(PreferenceContext)!;
  const all = [...presets, ...customThemes];
  const [query, setQuery] = useState("");
  const [draft, setDraft] = useState<Draft>();
  const [json, setJson] = useState("");
  const [jsonOpen, setJsonOpen] = useState(false);
  const [error, setError] = useState("");
  function edit(theme: Draft, existing = false) {
    setError("");
    setDraft(theme);
    open(existing ? theme.id : "新建方案");
  }
  if (path.length && draft) {
    const existing = customThemes.find((t) => t.id === path[0]);
    const { name, base, colors, id } = draft;
    return (
      <SettingGroup title="自定义配色">
        <label className="setting-row">
          名称
          <input
            name="themeName"
            maxLength={60}
            value={name}
            onChange={(e) => setDraft({ ...draft, name: e.target.value })}
          />
        </label>
        <label className="setting-row">
          基础模式
          <select value={base} onChange={(e) => setDraft({ ...draft, base: e.target.value as Draft["base"] })}>
            <option value="light">浅色</option>
            <option value="dark">深色</option>
          </select>
        </label>
        {colorKeys.map((key) => (
          <label key={key} className="setting-row">
            <span className="settings-toolbar">
              <i className="swatch" style={{ backgroundColor: isSafeCssColor(colors[key]) ? colors[key] : undefined }} />
              <code>{key}</code>
            </span>
            <input
              className="settings-mono"
              name={key}
              placeholder="继承基础色"
              value={colors[key] ?? ""}
              aria-invalid={!!colors[key] && !isSafeCssColor(colors[key])}
              onChange={(e) => {
                const next = { ...colors };
                if (e.target.value) next[key] = e.target.value;
                else delete next[key];
                setDraft({ ...draft, colors: next });
              }}
            />
          </label>
        ))}
        <div className="settings-toolbar" style={{ marginTop: 12 }}>
          <button
            className="btn btn-primary"
            disabled={!validTheme(draft)}
            onClick={() =>
              void submit(async () => {
                await write("custom-themes", existing ? "PUT" : "POST", existing?.id, {
                  name,
                  base,
                  colors,
                  ...(!existing && { id }),
                });
                open();
              })
            }
          >
            保存
          </button>
          <button className="btn" onClick={() => open()}>
            取消
          </button>
        </div>
      </SettingGroup>
    );
  }
  return (
    <>
      <SettingGroup title="明暗模式">
        {(["light", "dark"] as const).map((base) => (
          <SettingSelect key={base} id={base === "light" ? "themes.lightPreset" : "themes.darkPreset"}>
            {all
              .filter((t) => t.base === base)
              .map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
          </SettingSelect>
        ))}
      </SettingGroup>
      <SettingGroup
        title="配色方案"
        actions={
          <button className="btn" onClick={() => edit({ id: crypto.randomUUID(), name: "", base: "light", colors: {} })}>
            新建
          </button>
        }
      >
        <div className="settings-toolbar">
          <input type="search" placeholder="搜索配色" value={query} onChange={(e) => setQuery(e.target.value)} />
        </div>
        {all
          .filter((t) => (t.name + " " + t.id).toLowerCase().includes(query.toLowerCase()))
          .map((t) => {
            const field = t.base === "light" ? "lightPreset" : "darkPreset";
            const custom = customThemes.find((x) => x.id === t.id);
            return (
              <div className="setting-row" key={t.id} data-preset={t.id}>
                <button
                  className="btn btn-ghost row-title-btn"
                  aria-pressed={themes[field] === t.id}
                  onClick={() => change("themes", { [field]: t.id })}
                >
                  <i className="swatch" style={{ backgroundColor: t.colors.accent ?? (t.base === "dark" ? "#2997FF" : "#0066CC") }} /> {t.name}{" "}
                  {themes[field] === t.id ? "✓" : ""}
                </button>
                {custom && (
                  <div className="settings-toolbar">
                    <button className="btn" onClick={() => edit(custom, true)}>
                      编辑
                    </button>
                    <button
                      className="btn"
                      onClick={() => {
                        setJson(JSON.stringify(custom, null, 2));
                        setJsonOpen(true);
                      }}
                    >
                      导出 JSON
                    </button>
                    <button
                      className="btn btn-danger"
                      onClick={() =>
                        ask(
                          "删除 " + t.name + "？",
                          () => void submit(() => write("custom-themes", "DELETE", t.id, {})),
                        )
                      }
                    >
                      删除
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        <details
          className="settings-details"
          style={{ marginTop: 12 }}
          open={jsonOpen || !!error}
          onToggle={(e) => setJsonOpen(e.currentTarget.open)}
        >
          <summary>导入 / 导出 JSON</summary>
          <div className="settings-stack" style={{ marginTop: 8 }}>
            <textarea
              className="settings-mono"
              rows={6}
              aria-label="主题 JSON"
              placeholder="粘贴或复制主题 JSON"
              value={json}
              onChange={(e) => setJson(e.target.value)}
            />
            <div className="settings-toolbar">
              <button
                className="btn"
                onClick={() => {
                  let parsed;
                  try {
                    parsed = JSON.parse(json);
                  } catch (e) {
                    if (!(e instanceof SyntaxError)) throw e;
                    return setError("JSON 格式错误");
                  }
                  if (!validTheme(parsed)) return setError("主题字段或色值不合法");
                  edit({ ...parsed, id: all.some((t) => t.id === parsed.id) ? crypto.randomUUID() : parsed.id });
                }}
              >
                导入 JSON
              </button>
            </div>
            {error && <p role="alert">{error}</p>}
          </div>
        </details>
      </SettingGroup>
    </>
  );
}
