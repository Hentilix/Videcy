import { useEffect, useLayoutEffect, useState, type ReactNode } from "react";
import type { RemoteHostRecord, SessionRecord, SessionRunSnapshot, SessionUpdatePatch } from "../core/types";
import { Icon, type IconName } from "./icons";

export const pathBasename = (cwd: string) => cwd.split(/[\\/]/).filter(Boolean).pop();
export const projectName = (s: SessionRecord) => s.groupName?.trim() || pathBasename(s.remoteCwd || s.cwd) || "对话";
export function collectRecentDirectories(
  sessions: SessionRecord[], remoteHostId: string | undefined, excludeCwd?: string, fallbackCwd?: string, limit = 5,
): string[] {
  if (limit <= 0) return [];
  const recent = new Set<string>();
  for (const s of sessions.filter(s => s.remoteHostId === remoteHostId).sort((a,b) => b.updatedAt - a.updatedAt)) {
    const cwd = remoteHostId ? s.remoteCwd : s.cwd;
    if (cwd && cwd !== excludeCwd) recent.add(cwd);
    if (recent.size >= limit) break;
  }
  const dirs = [...recent];
  if (fallbackCwd && fallbackCwd !== excludeCwd && !recent.has(fallbackCwd)) {
    if (dirs.length === limit) dirs.pop();
    dirs.push(fallbackCwd);
  }
  return dirs;
}
const VISIBLE_LIMIT = 4;
function relativeTime(time: number, now: number) {
  const minutes = Math.floor((now - time) / 60000);
  return minutes < 1
    ? "刚刚"
    : minutes < 60
      ? minutes + "m"
      : minutes < 1440
        ? Math.floor(minutes / 60) + "h"
        : Math.floor(minutes / 1440) + "d";
}
type Props = {
  collapseTitle: string;
  ui:import("../core/types").UiSettings;onWidth:(width:number)=>void;
  pendingDeleteId?: string | null;
  onConfirmDelete?: (id:string)=>void;
  onCancelDelete?: ()=>void;
  sessions: SessionRecord[];
  activeId: string | null;
  busy: boolean;
  locked: (id: string) => boolean;
  runs: Record<string, SessionRunSnapshot>;
  reading: string | null;
  online: boolean;
  hostname: string;
  remoteHosts: RemoteHostRecord[];
  selectedRemoteHostId?: string;
  remoteCwdDraft: string;
  recentRemoteCwds?: string[];
  setRemoteCwd: (value:string) => void;
  selectHost: (host?:RemoteHostRecord) => void;
  manageHosts: () => void;
  select: (id: string) => void;
  create: (project?: SessionRecord) => void;
  patch: (id: string, p: SessionUpdatePatch) => void;
  remove: (id: string) => void;
  edit: (s: SessionRecord, field: "title" | "groupName") => void;
  editor: (id: string) => ReactNode;
  filters: ReactNode;
  filtered: boolean;
  footer: ReactNode;
  widgets: ReactNode;
  clearSearch: () => void;
  toggle: () => void;
  back?: () => void;
  forward?: () => void;
};
export function Sidebar(p: Props) {
  const [openMenu, setOpenMenu] = useState<{ id: string; top: number; left: number } | null>(null);
  useLayoutEffect(() => {
    if (!openMenu) return;
    const menu = document.querySelector<HTMLElement>(".session-actions.is-open");
    if (!menu) { setOpenMenu(null); return; }
    const trigger = menu.parentElement!.querySelector<HTMLButtonElement>(".session-more-btn")!;
    const list = menu.closest(".session-list")!;
    const close = () => setOpenMenu(null);
    function outside(e: Event) {
      if (!menu!.contains(e.target as Node) && !trigger.contains(e.target as Node)) close();
    }
    function escape(e: KeyboardEvent) {
      if (e.key === "Escape") { close(); trigger.focus(); }
    }
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", escape);
    list.addEventListener("scroll", close);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("keydown", escape);
      list.removeEventListener("scroll", close);
      window.removeEventListener("resize", close);
    };
  }, [openMenu, p.pendingDeleteId, p.editor]);
  const [more, setMore] = useState<Record<string, boolean>>({});
  const selectedHost = p.remoteHosts.find(h=>h.id===p.selectedRemoteHostId);
  const deviceName = selectedHost?.name ?? p.hostname;
  function closeDevices() { document.getElementById("device-info")?.hidePopover?.(); }
  const simple = p.ui.sidebarMode === "simple";
  const limit = simple ? 0 : p.ui.projectRecentLimit;
  const [onlyUnread,filterUnread]=useState(false);
  const isUnread=(s:SessionRecord)=>s.unread && (p.ui.showLeadChildrenInUnread || !(s.workerRole||s.parentSessionId));
  const unread=p.sessions.filter(isUnread);
  const sorted = (onlyUnread?unread:[...p.sessions]).sort(
    (a, b) =>
      (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0) ||
      (p.ui.projectThreadSort === "title" ? a.title.localeCompare(b.title) : b.updatedAt - a.updatedAt),
  );
  const [search, setSearch] = useState(false);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [expandedChildren, setExpanded] = useState<Record<string, boolean>>({});
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60000);
    return () => clearInterval(timer);
  }, []);
  const byId = new Map(p.sessions.map((s) => [s.id, s]));
  const children = new Map<string, SessionRecord[]>(),
    groups = new Map<string, SessionRecord[]>();
  function parent(s: SessionRecord) {
    if(onlyUnread||!p.ui.foldLeadThreads)return;
    return byId.get(s.parentSessionId ?? "") ?? byId.get(s.branch?.parentId ?? "");
  }
  for (const s of sorted) {
    const owner = parent(s);
    const map = owner ? children : groups;
    const key = owner?.id ?? (simple?"all":projectName(s));
    if (!map.has(key)) map.set(key, []);
    map.get(key)!.push(s);
  }
  // A nested selection can require more than one ancestor to stay expanded.
  const requiredOpen: Record<string, boolean> = {};
  let current = byId.get(p.pendingDeleteId ?? p.activeId ?? "");
  while (current) {
    const owner = parent(current);
    if (!owner) break;
    if (children.get(owner.id)!.indexOf(current) >= VISIBLE_LIMIT) requiredOpen[owner.id] = true;
    current = owner;
  }
  useLayoutEffect(() => {
    if (!current) return;
    const group = projectName(current);
    setCollapsed((prev) => (prev[group] === true ? { ...prev, [group]: false } : prev));
    if (Object.keys(requiredOpen).length) setExpanded((prev) => ({ ...prev, ...requiredOpen }));
  }, [p.sessions, p.activeId, p.pendingDeleteId,p.ui.foldLeadThreads,p.ui.sidebarMode]);

  function row(s: SessionRecord, depth: number, order: number) {
    const busy = p.locked(s.id);
    const editor = p.editor(s.id);
    const menuOpen = openMenu?.id === s.id && !editor && !p.pendingDeleteId;
    const run = p.runs[s.id];
    const buttons: [string, IconName, string, () => void][] = [
      ["favorite", "favorite", s.favorite ? "取消收藏" : "收藏", () => p.patch(s.id, { favorite: !s.favorite })],
      ["pin", "pin", s.pinnedAt ? "取消固定" : "固定", () => p.patch(s.id, { pinned: !s.pinnedAt })],
      ["rename", "edit", "重命名", () => p.edit(s, "title")],
      ["group", "files", "分组", () => p.edit(s, "groupName")],
      ["archive", "archive", s.archivedAt ? "恢复" : "归档", () => p.patch(s.id, { archived: !s.archivedAt })],
      ["delete", "delete", "删除", () => p.remove(s.id)],
    ];
    return (
      <div
        key={s.id}
        style={{ order, paddingLeft: 10 + Math.min(depth, 3) * 14 }}
        data-session-id={s.id}
        data-menu-open={menuOpen}
        data-backend={s.backendId}
        data-group={s.groupName}
        className={"session-item" + (s.id === p.activeId ? " active" : "") + (p.busy ? " disabled" : "")}
        title={s.title}
        role="button"
        tabIndex={p.busy ? -1 : 0}
        aria-disabled={p.busy}
        onClick={() => !p.busy && p.select(s.id)}
        onKeyDown={(e) => {
          if (e.target === e.currentTarget && ["Enter", " "].includes(e.key)) {
            e.preventDefault();
            if (!p.busy) p.select(s.id);
          }
        }}
      >
        {p.pendingDeleteId===s.id ? <div data-confirm-delete={s.id} onClick={e=>e.stopPropagation()}>
          删除会话？
          <button className="btn" data-action="cancel-delete" onClick={p.onCancelDelete}>取消</button>
          <button className="btn btn-danger" data-action="confirm-delete" disabled={busy}
            onClick={()=>p.onConfirmDelete?.(s.id)}>删除</button>
        </div> : <>
        {children.has(s.id) && <Icon name="down" />}
        {s.pinnedAt && <Icon name="pin" />}
        {s.favorite && <Icon name="favorite" />}
        {(run?.running || p.reading === s.id) && <span className="session-run-dot" title="运行中" />}
        <span className="session-title" title={s.title}>
          {s.title}
        </span>
        {isUnread(s) && <span className="session-unread-dot" aria-label="未读" />}
        {s.remoteHostId && <small className="session-remote-tag">{p.remoteHosts.find(h=>h.id===s.remoteHostId)?.name ?? "远程"}</small>}
        {s.workerRole && <small className="session-worker-tag">{s.workerRole}</small>}
        {!!run?.queue.length && <span className="session-queue-badge">+{run.queue.length}</span>}
        <div className="session-trailing">
          <time>{relativeTime(s.updatedAt, now)}</time>
          <button type="button" className="session-more-btn" data-action="session-menu"
            title="更多操作" aria-label="更多操作" aria-haspopup="menu" aria-expanded={menuOpen} disabled={busy}
            onClick={e => {
              e.stopPropagation();
              if (menuOpen) { setOpenMenu(null); return; }
              const rect = e.currentTarget.getBoundingClientRect();
              const menu = e.currentTarget.parentElement!.nextElementSibling!.getBoundingClientRect();
              const top = rect.bottom + 4 + menu.height <= window.innerHeight - 4
                ? rect.bottom + 4 : Math.max(4, rect.top - menu.height - 4);
              setOpenMenu({ id: s.id, top, left: Math.max(4, rect.right - menu.width) });
            }}><Icon name="more" /></button>
        </div>
        <div className={"session-actions" + (menuOpen ? " is-open" : "")} role="menu"
          style={menuOpen ? { top: openMenu.top, left: openMenu.left } : undefined}
          onClick={(e) => e.stopPropagation()}>
          {buttons.map(([action, icon, title, click]) => (
            <button
              key={action}
              data-action={action}
              title={title}
              aria-label={title}
              disabled={busy}
              role="menuitem"
              onClick={() => { setOpenMenu(null); click(); }}
            >
              <Icon name={icon} /><span>{title}</span>
            </button>
          ))}
        </div>
        {editor}
        </>}
      </div>
    );
  }
  function tree(roots: SessionRecord[]) {
    const rows = new Map<string, ReactNode>();
    const toggles: ReactNode[] = [];
    let order = 0;
    function visit(s: SessionRecord, depth: number) {
      rows.set(s.id, row(s, depth, order++));
      const list = children.get(s.id) ?? [];
      const open = requiredOpen[s.id] || expandedChildren[s.id];
      (open ? list : list.slice(0, VISIBLE_LIMIT)).forEach((c) => visit(c, depth + 1));
      if (list.length > VISIBLE_LIMIT)
        toggles.push(
          <button
            key={s.id + "-toggle"}
            style={{ order: order++, paddingLeft: 24 + depth * 14 }}
            className="show-children"
            data-parent-id={s.id}
            aria-expanded={!!open}
            disabled={requiredOpen[s.id]}
            title={requiredOpen[s.id] ? "切换会话后可收起" : undefined}
            onClick={() => setExpanded((prev) => ({ ...prev, [s.id]: !open }))}
          >
            {open ? "收起" : "显示全部（还有 " + (list.length - VISIBLE_LIMIT) + " 条）"}
          </button>,
        );
    }
    roots.forEach((s) => visit(s, 0));
    // Preserve recency order for keyboard traversal, with project hierarchy in visual order.
    return (
      <div className="session-tree">
        {sorted.map((s) => rows.get(s.id))}
        {toggles}
      </div>
    );
  }
  return (
    <aside className="sidebar" data-sidebar-mode={p.ui.sidebarMode}>
      <div className="sidebar-resize" role="separator" aria-label="调整侧栏宽度" onPointerDown={e=>e.currentTarget.setPointerCapture(e.pointerId)}
       onPointerMove={e=>{if(e.currentTarget.hasPointerCapture(e.pointerId))document.documentElement.style.setProperty("--sidebar-width",Math.max(220,Math.min(360,e.clientX))+"px")}}
       onPointerCancel={()=>document.documentElement.style.setProperty("--sidebar-width",p.ui.sidebarWidth+"px")}
       onPointerUp={e=>p.onWidth(Math.max(220,Math.min(360,Math.round(e.clientX))))}/>
      <div className="sidebar-tools">
        <button className="sidebar-toggle" title={p.collapseTitle} onClick={p.toggle}>
          <Icon name="sidebar" />
        </button>
        <button title="后退" disabled={!p.back || p.busy} onClick={p.back}>
          <Icon name="back" />
        </button>
        <button title="前进" disabled={!p.forward || p.busy} onClick={p.forward}>
          <Icon name="forward" />
        </button>
        <button
          title="搜索会话"
          data-action="search"
          aria-expanded={search || p.filtered}
          onClick={() => {
            if (p.filtered) p.clearSearch();
            setSearch(!search && !p.filtered);
          }}
        >
          <Icon name="search" />
        </button>
        <button data-action="new-session" title="新建聊天" disabled={p.busy} onClick={() => p.create()}>
          <Icon name="edit" />
        </button>
      </div>
      <button className="device" popoverTarget="device-info">
        <Icon name="device" />
        {selectedHost ? "远程" : "本机"} · <span title={deviceName}>{deviceName}</span>
        <i className={(selectedHost ? selectedHost.status==="online" : p.online) ? "online" : ""} />
        <Icon name="down" />
      </button>
      <div id="device-info" className="floating-menu" popover="auto">
        <button aria-pressed={!selectedHost} onClick={()=>{p.selectHost();closeDevices()}}>
          <i className="remote-host-dot" data-status={p.online?"online":"offline"}/>本机 · {p.hostname}
        </button>
        {p.remoteHosts.map(host=><button key={host.id} aria-pressed={host.id===selectedHost?.id} onClick={()=>p.selectHost(host)}>
          <i className="remote-host-dot" data-status={host.status}/>{host.name}
        </button>)}
        {selectedHost && <>
          <div className="menu-divider" role="separator" />
          <label>远程工作目录
            <input aria-label="远程工作目录" value={p.remoteCwdDraft} onChange={e=>p.setRemoteCwd(e.target.value)}/>
          </label>
          {!!p.recentRemoteCwds?.length && <div className="device-recent-cwds">
            {p.recentRemoteCwds.map(cwd =>
              <button key={cwd} title={cwd} onClick={() => p.setRemoteCwd(cwd)}><Icon name="files" /><span>{cwd}</span></button>
            )}
          </div>}
          <button className="btn btn-primary device-create-btn" disabled={p.busy} onClick={()=>{closeDevices();p.create()}}>在此主机新建会话</button>
        </>}
        <div className="menu-divider" role="separator" />
        <button onClick={()=>{closeDevices();p.manageHosts()}}>管理远程主机…</button>
        {p.widgets}
      </div>
      {(onlyUnread||unread.length>0)&&<button className="btn btn-ghost" aria-pressed={onlyUnread} onClick={()=>filterUnread(!onlyUnread)}>
        {onlyUnread?"返回全部":"未读"} · {unread.length}
      </button>}
      {(search || p.filtered) && p.filters}
      <div className="session-list">
        {[...groups].map(([name, roots]) => (
          <section key={name}>
            {!simple&&<div className="group-heading">
              <button
                title={roots[0].remoteCwd ?? roots[0].cwd}
                aria-expanded={collapsed[name] !== true}
                onClick={() => setCollapsed((prev) => ({ ...prev, [name]: prev[name] !== true }))}
              >
                <Icon name={collapsed[name] === true ? "forward" : "files"} />
                <span>{name}</span>
                <span className="group-count">{roots.length}</span>
              </button>
              <button title="在此项目中新建聊天" disabled={p.busy} onClick={() => p.create(roots[0])}>
                <Icon name="plus" />
              </button>
            </div>}
            {(simple||collapsed[name]!==true)&&<>
            {tree(!limit||more[name]||roots.length<=limit?roots:roots.filter((s,i)=>i<limit||s.id===current?.id))}
            {limit>0&&roots.length>limit&&<button className="btn btn-ghost" data-project-more={name} onClick={()=>setMore(prev=>({...prev,[name]:!prev[name]}))}>{more[name]?"收起":"显示全部 "+roots.length}</button>}
            </>}
          </section>
        ))}
        {!sorted.length && !p.busy && <div className="session-empty">没有匹配的会话</div>}
      </div>
      <footer>{p.footer}</footer>
    </aside>
  );
}
