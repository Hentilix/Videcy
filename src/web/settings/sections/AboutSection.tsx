import { useEffect, useState } from "react";
import type { SystemAboutInfo } from "../../../core/types";

export function AboutSection({ shortcuts }: { shortcuts: () => void }) {
  const [info, setInfo] = useState<SystemAboutInfo>();
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/system/about", { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error("无法读取版本信息 · " + response.status);
        setInfo(await response.json());
      })
      .catch((err) => {
        if (!controller.signal.aborted) setError(String(err));
      });
    return () => controller.abort();
  }, []);
  if (!info) return error ? <div role="alert">{error}</div> : <div className="skeleton" />;
  return (
    <section className="setting-group">
      <h3>Videcy</h3>
      <div className="setting-row">
        版本 {info.version}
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
      <div className="setting-row">
        Bun<span>{info.bunVersion}</span>
      </div>
      <div className="setting-row">
        操作系统
        <span>
          {info.platform} · {info.arch}
        </span>
      </div>
      <div className="setting-row">
        宿主模式
        <span>
          {info.mode} · {info.hostname}
        </span>
      </div>
      <div className="setting-row">
        许可<span>{info.license}</span>
      </div>
      <div className="settings-row">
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
    </section>
  );
}
