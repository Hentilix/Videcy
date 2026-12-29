import { useState } from "react";
import { resource, SettingGroup, SettingText, SettingSelect, SettingToggle, type SectionProps } from "../controls";
export function GitSection({ sessionId, submit, ask }: SectionProps) {
  const [notice, show] = useState("");
  return (
    <>
      <SettingGroup title="提交">
        <SettingSelect
          id="git.commitMessageLanguage"
          options={{ en: "English", zh: "简体中文", "zh-TW": "繁體中文", ja: "日本語", ko: "한국어" }}
        />
        <SettingText id="git.commitInstructions" />
        <SettingToggle id="git.appendVidecyBadge" />
        <SettingToggle id="git.pushAfterCommit" hint="推送当前 HEAD，不强制覆盖远程历史" />
      </SettingGroup>
      <SettingGroup title="仓库与工作树">
        <SettingText id="git.defaultRemote" />
        <SettingText id="git.defaultBaseBranch" />
        <SettingText id="git.branchPrefix" />
        <SettingSelect
          id="git.ignoreMode"
          options={{ exclude: ".git/info/exclude", gitignore: ".gitignore", off: "不写入" }}
        />
        <button
          className="btn"
          disabled={!sessionId}
          onClick={() =>
            ask("将快照忽略规则应用至当前项目？", () =>
              submit(async () => {
                const r = await resource<{ changed: boolean }>("ext/workspace-artifacts/apply-ignore", {
                  method: "POST",
                  body: JSON.stringify({ sessionId }),
                });
                show(r.changed ? "已写入" : "无需更改");
              }),
            )
          }
        >
          应用忽略规则
        </button>
        {notice}
      </SettingGroup>
    </>
  );
}
