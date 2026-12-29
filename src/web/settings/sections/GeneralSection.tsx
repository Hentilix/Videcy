import { useState } from "react";
import type { SettingsModalProps } from "../../SettingsModal";
import { resource, SettingText, SettingGroup, SettingSelect, SettingToggle } from "../controls";

export function GeneralSection({
  backends,
  resetAll,
}: Pick<SettingsModalProps, "backends"> & { resetAll: () => void }) {
  const [status, setStatus] = useState("");
  async function test() {
    setStatus("测试中…");
    try {
      const result = await resource<{ ok: boolean; error?: string; latencyMs: number }>("settings/tool-model/test", {
        method: "POST",
        body: "{}",
      });
      setStatus(result.ok ? "连接成功 · " + result.latencyMs + " ms" : result.error!);
    } catch (error) {
      setStatus(String(error));
    }
  }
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
        <SettingSelect id="general.language" options={{auto:"跟随系统","zh-CN":"简体中文","en-US":"English"}}/>
        <SettingSelect id="general.translateTargetLanguage" options={{auto:"界面语言","zh-CN":"中文","en-US":"English",ja:"日本語",ko:"한국어",fr:"Français",de:"Deutsch",es:"Español"}}/>
        <SettingToggle id="general.autoResumeRateLimit" hint="HTTP 429 时按服务端建议退避，最多重试 3 次"/>
      </SettingGroup>
      <SettingGroup title="后台模型">
        <SettingText id="models.toolModel" hint="留空或 auto 跟随会话，可指定 后端::模型。" />
        <div className="settings-row">
          <button className="btn" data-action="test-tool-model" onClick={test}>
            测试工具模型
          </button>
          <small role="status">{status}</small>
        </div>
        <SettingSelect
          id="models.toolModelReasoning"
          options={{ default: "默认", low: "低", medium: "中", high: "高" }}
        />
        <SettingText id="models.titleInstructions" />
        <SettingToggle id="models.autoUpdateTitle" />
        <SettingText id="models.visionFallbackModel" hint="主模型不支持视觉时转写图片" />
        <SettingToggle id="chat.acpIdleSleepEnabled" />
      </SettingGroup>
      <SettingGroup title="工具权限">
        <SettingSelect id="security.defaultToolMode" options={{ ask: "每次询问", auto: "自动", bypass: "跳过审批" }} />
        <SettingToggle id="security.highRiskOnly" hint="询问模式下允许普通文件写入和 git status" />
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
