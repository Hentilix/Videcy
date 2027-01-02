import { PreferenceContext, SettingSelect, SettingGroup, resource } from "../controls";
import { useContext, useEffect, useState } from "react";
import type { SystemAboutInfo } from "../../../core/types";

export function AboutSection({ shortcuts }: { shortcuts: () => void }) {
  const { settings, change } = useContext(PreferenceContext)!;
  const [release, setRelease] = useState<SystemAboutInfo["latestRelease"]>();
  const [busy, setBusy] = useState(false);
  async function check() {
    setBusy(true);
    setError("");
    try {
      setRelease(await resource("system/check-update", { method: "POST", body: "{}" }));
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }
  const [info, setInfo] = useState<SystemAboutInfo>();
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/system/about", { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error("无法读取版本信息 · " + response.status);
        const result = await response.json();
        setInfo(result);
        setRelease(result.latestRelease);
      })
      .catch((err) => {
        if (!controller.signal.aborted) setError(String(err));
      });
    return () => controller.abort();
  }, []);
  if (!info) return error ? <div role="alert">{error}</div> : <div className="skeleton" />;
  return (
    <div className="settings-stack">
      <div className="setting-row">
        <div>
          <strong>Videcy</strong> <code className="settings-mono">{info.version}</code>
        </div>
        <button
          className="btn"
          data-action="copy-version"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(info.version);
              setCopied(true);
              setError("");
            } catch (err) {
              setError("复制失败 · " + String(err));
            }
          }}
        >
          {copied ? "已复制" : "复制版本号"}
        </button>
      </div>
      {error && <div role="alert">{error}</div>}
      <SettingGroup
        title="版本更新"
        actions={
          <button className="btn" disabled={busy} data-action="check-update" onClick={check}>
            {busy ? "检查中…" : "立即检查"}
          </button>
        }
      >
        <SettingSelect id="updates.checkFrequency" options={{ manual: "仅手动", daily: "每天", weekly: "每周" }} />
        {release && (
          <div className="setting-row settings-entry">
            <div className="settings-row">
              <strong>
                {settings.updates.skippedVersion === release.latestVersion
                  ? "已跳过"
                  : release.hasUpdate || release.skipped
                    ? "发现新版本"
                    : "已是最新版本"}
                {" · "}
                <code className="settings-mono">{release.latestVersion}</code>
              </strong>
              <a className="btn" href={release.releaseUrl} target="_blank" rel="noreferrer">
                前往发布页
              </a>
              {(release.hasUpdate || release.skipped) && (
                <button
                  className="btn"
                  data-action="skip-version"
                  onClick={() =>
                    change("updates", {
                      skippedVersion:
                        settings.updates.skippedVersion === release.latestVersion ? "" : release.latestVersion,
                    })
                  }
                >
                  {settings.updates.skippedVersion === release.latestVersion ? "取消跳过" : "跳过此版本"}
                </button>
              )}
            </div>
            {release.notes && <small>{release.notes}</small>}
          </div>
        )}
      </SettingGroup>
      <SettingGroup title="运行环境">
        <div className="setting-row">
          <span>Bun</span>
          <code className="settings-row-meta settings-mono">{info.bunVersion}</code>
        </div>
        <div className="setting-row">
          <span>操作系统</span>
          <code className="settings-row-meta settings-mono">
            {info.platform} · {info.arch}
          </code>
        </div>
        <div className="setting-row">
          <span>宿主模式</span>
          <code className="settings-row-meta settings-mono">
            {info.mode} · {info.hostname}
          </code>
        </div>
        <div className="setting-row">
          <span>许可</span>
          <code className="settings-row-meta settings-mono">{info.license}</code>
        </div>
      </SettingGroup>
      <div className="settings-toolbar">
        <a href={info.repoUrl} target="_blank" rel="noreferrer">
          GitHub 仓库
        </a>
        <a href={info.issuesUrl} target="_blank" rel="noreferrer">
          Issue 反馈
        </a>
        <button className="btn" data-action="view-keybindings" onClick={shortcuts}>
          查看快捷键
        </button>
      </div>
    </div>
  );
}
