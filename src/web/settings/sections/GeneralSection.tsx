import { LogFolder } from "./DataSection";
import { useContext, useEffect, useState } from "react";
import type { SettingsModalProps } from "../../SettingsModal";
import { PreferenceContext, SettingNumber, resource, SettingText, SettingGroup, SettingSelect, SettingToggle } from "../controls";

export function GeneralSection({
  backends,
  resetAll,
}: Pick<SettingsModalProps, "backends"> & { resetAll: () => void }) {
  const { settings } = useContext(PreferenceContext)!;
  const bridge = window.__VIDECY_DESKTOP__;
  const desktop = bridge?.isDesktop && ["windows", "win32"].includes(bridge.platform?.toLowerCase() ?? "");
  const [tray, setTray] = useState(true);
  useEffect(() => {
    if (desktop && bridge?.getCapabilities)
      bridge.getCapabilities().then(
        (c) => setTray(c.tray),
        (e) => setStatus(String(e)),
      );
  }, [bridge, desktop]);
  const [status, setStatus] = useState("");
  async function test() {
    setStatus("测试中…");
    try {
      const result = await resource<{ ok: boolean; error?: string; latencyMs: number }>(
        "settings/tool-model/test",
        {
          method: "POST",
          body: "{}",
        },
      );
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
                .filter((b) => b.kind === kind && !b.id.startsWith("ssh:"))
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
        <SettingSelect
          id="general.language"
          options={{ auto: "跟随系统", "zh-CN": "简体中文", "en-US": "English" }}
        />
        <SettingSelect
          id="general.translateTargetLanguage"
          options={{
            auto: "界面语言",
            "zh-CN": "中文",
            "en-US": "English",
            ja: "日本語",
            ko: "한국어",
            fr: "Français",
            de: "Deutsch",
            es: "Español",
          }}
        />
        <SettingToggle id="general.recapOnReturn" />
        <SettingNumber id="general.recapAwayMinutes" min={1} max={1440} step={1} />
        <SettingToggle id="general.autoResumeRateLimit" hint="HTTP 429 时按服务端建议退避，最多重试 3 次" />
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
        <SettingText id="models.titleInstructions" multiline />
        <SettingToggle id="models.autoUpdateTitle" />
        <SettingText id="models.visionFallbackModel" hint="主模型不支持视觉时转写图片" />
        <SettingToggle id="chat.acpIdleSleepEnabled" />
      </SettingGroup>
      <SettingGroup title="工具权限">
        <SettingSelect
          id="security.defaultToolMode"
          options={{ ask: "每次询问", auto: "自动", bypass: "跳过审批" }}
        />
        <SettingToggle id="security.highRiskOnly" hint="询问模式下允许普通文件写入和 git status" />
        <SettingToggle
          id="security.autoApproveTools"
          hint="开启后，即使选择每次询问，写文件和执行命令也无需确认。仅在可信工作区使用。"
        />
      </SettingGroup>
      <SettingGroup title="系统与日志">
        <SettingSelect
          id="system.windowsShell"
          options={{ auto: "自动 (cmd)", gitbash: "Git Bash", powershell: "PowerShell", cmd: "cmd" }}
        />
        <LogFolder />
      </SettingGroup>
      <SettingGroup title="桌面集成（Windows）">
        {!desktop && <p>Windows 桌面端专属，当前环境不可用。</p>}
        {desktop && !tray && <p>系统托盘不可用，窗口将保持可访问。</p>}
        <fieldset disabled={!desktop} style={{ border: 0, padding: 0, minWidth: 0 }}>
          <SettingToggle id="desktop.keepAwakeWhileRunning" />
          <SettingToggle id="desktop.launchAtLogin" />
          <fieldset
            style={{ border: 0, padding: 0, minWidth: 0 }}
            disabled={!tray || settings.desktop.hideTrayIcon}
          >
            <SettingToggle id="desktop.startMinimized" />
            <SettingToggle id="desktop.minimizeToTray" />
            <SettingToggle id="desktop.closeToTray" />
          </fieldset>
          <SettingToggle id="desktop.hideTrayIcon" hint="隐藏托盘时自动关闭隐藏启动和收起到托盘" />
          <SettingSelect id="desktop.appIcon" options={{ default: "曜石黑", slate: "岩灰" }} />
          <SettingSelect id="desktop.trayIconStyle" options={{ original: "原色", monochrome: "单色" }} />
        </fieldset>
      </SettingGroup>
      <button className="btn" data-action="reset-all" onClick={resetAll}>
        恢复全部偏好默认
      </button>
    </>
  );
}
