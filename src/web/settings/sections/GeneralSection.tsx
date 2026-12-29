import type { SettingsModalProps } from "../../SettingsModal";
import { SettingGroup, SettingSelect, SettingToggle } from "../controls";

export function GeneralSection({
  backends,
  resetAll,
}: Pick<SettingsModalProps, "backends"> & { resetAll: () => void }) {
  return (
    <>
      <SettingGroup title="新会话">
        <SettingSelect id="general.defaultBackendId">
          {["local", "api", "cli", "acp"].map((kind) => (
            <optgroup key={kind} label={kind}>
              {backends
                .filter((b) => b.kind === kind)
                .map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.available ? "● " : "○ "}
                    {b.name}
                  </option>
                ))}
            </optgroup>
          ))}
        </SettingSelect>
        <SettingToggle id="general.confirmSessionDelete" />
      </SettingGroup>
      <SettingGroup title="工具权限">
        <SettingSelect id="security.defaultToolMode" options={{ ask: "每次询问", auto: "自动", bypass: "跳过审批" }} />
        <SettingToggle
          id="security.autoApproveTools"
          hint="开启后，即使选择每次询问，写文件和执行命令也无需确认。仅在可信工作区使用。"
        />
      </SettingGroup>
      <button className="btn" data-action="reset-all" onClick={resetAll}>
        恢复全部偏好默认
      </button>
    </>
  );
}
