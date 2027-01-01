import {t} from "./i18n";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { RemoteHostRecord, SessionRecord, SessionUpdatePatch } from "../core/types";
import type { ArtifactTab } from "./ArtifactPanel";
import { Icon } from "./icons";
import { projectName } from "./Sidebar";

declare global {
  interface Window {
    __VIDECY_DESKTOP__?: {
      isDesktop?:boolean;
      platform?:string;
      getCapabilities?():Promise<{tray:boolean}>;
      syncSettings?(settings:import("../core/types").DesktopSettings):Promise<void>;
      openPath?(path:string):Promise<void>;
      pickDirectory?():Promise<string>;
      minimize(): void | Promise<void>;
      toggleMaximize(): void | Promise<void>;
      close(): void | Promise<void>;
    };
  }
}
export type RightPanel = "none" | "outline" | "inspector" | "sidechat" | { kind: "artifacts"; tab: ArtifactTab };
const labels = {
  favorite: "收藏",
  pin: "固定",
  "message-count": "消息数量",
  outline: "对话目录",
  "run-action": "运行动作",
  files: "文件",
  changes: "变更",
  commit: "提交",
  terminal: "终端",
  browser: "浏览器",
  artifacts: "产物",
  sidechat: "旁聊",
};
type Item = keyof typeof labels;
const priority: Item[] = [
  "artifacts",
  "browser",
  "commit",
  "run-action",
  "outline",
  "terminal",
  "changes",
  "files",
  "sidechat",
];
const storageKey = "videcy:toolbar-hidden";
type Props = {
  features:import("../core/types").VisibleFeaturesConfig;lang:import("../core/types").UiLanguage;
  remoteHostName?: string;
  remoteHostStatus?: RemoteHostRecord["status"];
  session: SessionRecord | null;
  count: number;
  locked: boolean;
  collapsed: boolean;
  toggleSidebar: () => void;
  panel: RightPanel;
  setPanel: (panel: RightPanel) => void;
  patch: (patch: SessionUpdatePatch) => void;
  actions: ReactNode;
  extras: ReactNode;
  branchBadge?: ReactNode;
  reportError: (err: unknown) => void;
};
export function TopBar({
  features,lang,session: s,remoteHostName,remoteHostStatus,
  count,
  locked,
  collapsed,
  toggleSidebar,
  panel,
  setPanel,
  patch,
  actions,
  extras,
  branchBadge,
  reportError,
}: Props) {
  const desktop = window.__VIDECY_DESKTOP__;
  const [hidden, setHidden] = useState(
    () => typeof localStorage !== "undefined" && localStorage.getItem(storageKey) === "true",
  );
  const [width, setWidth] = useState(1200);
  const ref = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(ref.current!);
    return () => observer.disconnect();
  }, []);
  function visibility(value: boolean) {
    localStorage.setItem(storageKey, String(value));
    setHidden(value);
  }
  const overflow = priority.slice(0, Math.max(0, Math.ceil((758 + (collapsed ? 28 : 0) - width) / 28)));
  function toggle(item: Item) {
    if (!s) return;
    if (item === "favorite") return patch({ favorite: !s.favorite });
    if (item === "pin") return patch({ pinned: !s.pinnedAt });
    if (item === "sidechat" || item === "outline") return setPanel(panel === item ? "none" : item);
    if (item === "message-count" || item === "run-action") return;
    const tab = item === "browser" ? "preview" : item === "artifacts" ? "files" : item;
    setPanel(
      typeof panel === "object" && (panel.tab === tab || item === "artifacts") ? "none" : { kind: "artifacts", tab },
    );
  }
  function itemButton(item: Item, menu = false) {
    if((item==="sidechat"||item==="outline")?!features[item]:priority.includes(item)&&!features.artifacts)return null;
    const label=t(lang,item,{count});
    const active =
      item === "favorite"
        ? s?.favorite
        : item === "pin"
          ? !!s?.pinnedAt
          : typeof panel === "object"
            ? panel.tab === (item === "browser" ? "preview" : item)
            : panel === item;
    if (item === "message-count")
      return (
        <span key={item} data-toolbar-item={item} title={label} aria-label={label}>
          <Icon name={item} />
          {count}
        </span>
      );
    return (
      <button
        key={item}
        data-toolbar-item={menu ? undefined : item}
        data-overflow-item={menu ? item : undefined}
        title={label}
        aria-label={label}
        className={item + "-toggle"}
        aria-expanded={item === "artifacts" ? typeof panel === "object" : !!active}
        data-active={!!active}
        disabled={!s || ((item === "favorite" || item === "pin") && locked)}
        popoverTarget={item === "run-action" ? "run-options" : undefined}
        onClick={(e) => {
          if (menu) e.currentTarget.closest<HTMLElement>("[popover]")?.hidePopover();
          toggle(item);
        }}
      >
        <Icon name={item} />
        {menu && label}
      </button>
    );
  }
  const items = (Object.keys(labels) as Item[]).filter((k) => !overflow.includes(k));
  async function maximize() {
    if (desktop) await desktop.toggleMaximize();
    else if (document.fullscreenElement) await document.exitFullscreen();
    else await document.documentElement.requestFullscreen();
  }
  const windowControls = (
    <div data-toolbar-item="window-controls" data-desktop={desktop ? "true" : "false"}>
      <button
        disabled={!desktop}
        title={desktop ? "最小化" : "由系统窗口栏控制"}
        onClick={() => void Promise.resolve(desktop?.minimize()).catch(reportError)}
      >
        <Icon name="min" />
      </button>
      <button title={desktop ? "最大化或还原" : "切换全屏"} onClick={() => void maximize().catch(reportError)}>
        <Icon name="max" />
      </button>
      <button
        disabled={!desktop}
        title={desktop ? "关闭" : "由系统窗口栏控制"}
        onClick={() => void Promise.resolve(desktop?.close()).catch(reportError)}
      >
        <Icon name="close" />
      </button>
    </div>
  );
  return (
    <header ref={ref} className="topbar">
      {collapsed && (
        <button className="sidebar-toggle" title="展开侧栏" onClick={toggleSidebar}>
          <Icon name="sidebar" />
        </button>
      )}
      <div className="breadcrumb">
        <span title={s?.remoteHostId ? (remoteHostName ?? "远程")+" · "+s.remoteCwd : s?.cwd}>
          {s?.remoteHostId && <i className="remote-host-dot" data-status={remoteHostStatus ?? "unknown"} />}
          {s?.remoteHostId ? (remoteHostName ?? "远程")+" · "+s.remoteCwd : s ? projectName(s) : "对话"}
        </span> /{" "}
        <strong title={s?.title}>{s?.title ?? "新建聊天"}</strong>
        {branchBadge}
      </div>
      {hidden ? (
        <>
          <button data-action="restore-toolbar" onClick={() => visibility(false)}>
            显示工具栏
          </button>
          {desktop && windowControls}
        </>
      ) : (
        <div className="toolbar">
          <div>{items.filter((k) => Object.keys(labels).indexOf(k) < 5).map((k) => itemButton(k))}</div>
          <div>
            {items.filter((k) => Object.keys(labels).indexOf(k) >= 5).map((k) => itemButton(k))}
            <button data-toolbar-item="more-tabs" title="更多标签页" popoverTarget="more-tabs">
              <Icon name="more" />
            </button>
          </div>
          {windowControls}
        </div>
      )}
      <div
        id="more-tabs"
        popover="auto"
        className="floating-menu"
        onClick={(e) => {
          if ((e.target as Element).closest("button") && !(e.target as Element).closest("[data-overflow-item]"))
            e.currentTarget.hidePopover?.();
        }}
      >
        {overflow.map((k) => itemButton(k, true))}
        <button
          disabled={!s}
          onClick={() => {
            void fetch("/api/system/open-editor", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ sessionId: s?.id }),
            }).then(async response => {
              if (!response.ok) throw new Error((await response.json()).error);
            }).catch(reportError);
          }}
        >
          在编辑器中打开
        </button>
        {extras}
        <button onClick={() => visibility(true)}>隐藏工具栏</button>
      </div>
      <div id="run-options" popover="auto" className="floating-menu">
        {actions}
      </div>
    </header>
  );
}
