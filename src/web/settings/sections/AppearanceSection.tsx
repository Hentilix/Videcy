import { SettingGroup, SettingSelect } from "../controls";

export function AppearanceSection() {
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
    </>
  );
}
