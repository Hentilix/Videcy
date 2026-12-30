import { useContext } from "react";
import {
  SettingGroup,
  SettingSelect,
  SettingNumber,
  SettingText,
  SettingToggle,
  SettingRow,
  PreferenceContext,
  resource,
  useResource,
  type SectionProps,
} from "../controls";

export function AppearanceSection({
  ask,
  submit,
  refresh,
}: Pick<SectionProps, "ask" | "submit"> & { refresh: () => void }) {
  const {
    settings: { ui },
    change,
  } = useContext(PreferenceContext)!;
  const { data, error, reload } = useResource<{ groups: { name: string; count: number; archivedCount: number }[] }>(
    "sessions/groups",
  );
  function write(name: string, newName?: string) {
    void submit(async () => {
      await resource("sessions/groups/" + encodeURIComponent(name), {
        method: newName === undefined ? "DELETE" : "PUT",
        body: JSON.stringify({ newName }),
      });
      reload();
      refresh();
    });
  }
  return (
    <>
      <SettingGroup title="界面">
        <SettingSelect
          id="general.theme"
          options={{ light: "浅色", "soft-dark": "柔和暗色", dark: "深色", system: "跟随系统" }}
        />
        <SettingSelect id="general.fontSize" options={{ sm: "小 · 14px", md: "中 · 15px", lg: "大 · 16px" }} />
        <SettingSelect id="general.density" options={{ compact: "紧凑", comfortable: "舒适", spacious: "宽松" }} />
      </SettingGroup>
      <SettingGroup title="对话">
        <SettingSelect id="ui.chatWidth" options={{ narrow: "窄", standard: "标准", wide: "宽", full: "全宽" }} />
        <SettingSelect
          id="ui.toolCardDefaultExpand"
          options={{ auto: "自动", always: "始终展开", never: "始终折叠" }}
        />
      </SettingGroup>
      <SettingGroup title="排版与功能">
        <SettingRow id="ui.visibleFeatures">
          <div className="feature-list">
            {Object.entries({
              board: "看板",
              plugins: "插件",
              sidechat: "旁聊",
              artifacts: "工作区",
              inspector: "检查器",
              outline: "目录",
            }).map(([key, label]) => (
              <label key={key}>
                <input
                  type="checkbox"
                  name={key}
                  checked={Reflect.get(ui.visibleFeatures, key)}
                  onChange={(e) =>
                    change("ui", { visibleFeatures: { ...ui.visibleFeatures, [key]: e.target.checked } })
                  }
                />
                {label}
              </label>
            ))}
          </div>
        </SettingRow>
        <SettingText id="ui.fontFamily" />
        <SettingText id="ui.codeFontFamily" />
        <SettingSelect id="ui.replyStyle" options={{ reading: "阅读", classic: "经典" }} />
        <SettingText id="ui.strongColor" hint="留空继承正文，或使用 accent、十六进制、RGB、HSL" />
        <SettingToggle id="ui.showEditDiffPreview" />
      </SettingGroup>
      <SettingGroup title="侧栏与标签">
        <SettingSelect id="ui.sidebarMode" options={{ project: "项目", simple: "平铺" }} />
        <SettingNumber id="ui.sidebarWidth" min={220} max={360} step={1} />
        <SettingNumber id="ui.projectRecentLimit" min={0} max={50} step={1} />
        <SettingSelect id="ui.projectThreadSort" options={{ recent: "最近更新", title: "标题" }} />
        <SettingToggle id="ui.foldLeadThreads" />
        <SettingToggle id="ui.showLeadChildrenInUnread" />
        {error && <p role="alert">{error}</p>}
        {data?.groups.map((g) => (
          <form
            key={g.name}
            className="setting-row"
            onSubmit={(e) => {
              e.preventDefault();
              write(g.name, (e.currentTarget.elements.namedItem("newName") as HTMLInputElement).value);
            }}
          >
            <input aria-label="标签名" name="newName" defaultValue={g.name} maxLength={80} required />
            <small>
              {g.count} 活跃 · {g.archivedCount} 归档
            </small>
            <button className="btn">重命名</button>
            <button
              type="button"
              className="btn"
              onClick={() => ask("清除标签 " + g.name + "？会话将保留。", () => write(g.name))}
            >
              删除
            </button>
          </form>
        ))}
      </SettingGroup>
      <SettingGroup title="代码与终端">
        <SettingText id="system.terminalShell" hint="可执行文件路径，留空使用系统默认 Shell"/>
        <SettingToggle id="ui.showLineNumbers" />
        <SettingToggle id="ui.wordWrap" />
        <SettingText id="ui.terminalFontFamily" />
        <SettingNumber id="ui.terminalFontSize" min={10} max={22} step={1} />
        <SettingToggle id="ui.confirmStopRunningTerminal" />
      </SettingGroup>
    </>
  );
}
