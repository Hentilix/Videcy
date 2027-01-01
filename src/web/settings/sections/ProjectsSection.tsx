import { useState } from "react";
import type { ProjectRecord, ProjectPinnedRef, ManagedWorktreeRecord } from "../../../core/types";
import { resource, useResource, SettingGroup, SettingText, SettingToggle, type SectionProps } from "../controls";
export function ProjectsSection({ open, path, ask, submit }: SectionProps) {
  const [query, search] = useState(""),
    [showHidden, toggleHidden] = useState(false),
    [draft, set] = useState<Partial<ProjectRecord>>({}),
    [notice, show] = useState("");
  const { data, reload, error } = useResource<{
    projects: ProjectRecord[];
    temporaryWorkspaces: string[];
    worktrees: ManagedWorktreeRecord[];
  }>("projects?q=" + encodeURIComponent(query));
  function write(suffix: string, method: string, body?: object) {
    submit(async () => {
      const result = await resource<{ removed?: string[]; skippedActive: string[]; skippedDirty: string[] }>(
        "projects" + suffix,
        { method, body: JSON.stringify(body) },
      );
      if (result.removed)
        show(
          "移除 " +
            result.removed.length +
            " · 活跃 " +
            result.skippedActive.length +
            " · 有变更或无法安全移除 " +
            result.skippedDirty.length,
        );
      reload();
      open();
    });
  }
  function edit(p?: Partial<ProjectRecord>) {
    set(p ?? {});
    open(p?.name ?? "注册项目");
  }
  if (path.length) {
    const refs = draft.pinnedRefs ?? [];
    function update(i: number, patch: Partial<ProjectPinnedRef>) {
      set({ ...draft, pinnedRefs: refs.map((r, index) => (index === i ? { ...r, ...patch } : r)) });
    }
    return (
      <SettingGroup title="本地项目">
        <label className="setting-row">
          目录
          <input
            disabled={!!draft.id}
            value={draft.path ?? ""}
            onChange={(e) => set({ ...draft, path: e.target.value })}
          />
        </label>
        <label className="setting-row">
          名称
          <input value={draft.name ?? ""} onChange={(e) => set({ ...draft, name: e.target.value })} />
        </label>
        <label className="setting-row">
          基础分支
          <input
            value={draft.baseBranch ?? ""}
            placeholder="继承 Git 设置"
            onChange={(e) => set({ ...draft, baseBranch: e.target.value })}
          />
        </label>
        <h3>置顶引用</h3>
        {refs.map((r, i) => (
          <div key={i} className="setting-row">
            <select value={r.kind} onChange={(e) => update(i, { kind: e.target.value as ProjectPinnedRef["kind"] })}>
              <option value="instruction">指令</option>
              <option value="file">相对文件路径</option>
              <option value="skill">技能名</option>
            </select>
            <textarea value={r.value} onChange={(e) => update(i, { value: e.target.value })} />
            <button
              className="btn"
              onClick={() => set({ ...draft, pinnedRefs: refs.filter((_, index) => index !== i) })}
            >
              移除
            </button>
          </div>
        ))}
        <button
          className="btn"
          onClick={() => set({ ...draft, pinnedRefs: [...refs, { kind: "instruction", value: "" }] })}
        >
          添加引用
        </button>
        <button
          className="btn"
          onClick={() =>
            write(draft.id ? "/" + draft.id : "", draft.id ? "PUT" : "POST", {
              path: draft.id ? undefined : draft.path,
              name: draft.name,
              baseBranch: draft.baseBranch,
              pinnedRefs: refs,
            })
          }
        >
          保存项目
        </button>
      </SettingGroup>
    );
  }
  return (
    <>
      <SettingGroup title="目录与 Worktree">
        <SettingText id="projects.defaultCwd" />
        <SettingText id="projects.worktreesDir" />
        <SettingToggle id="projects.autoWorktree" />
        <SettingToggle id="projects.autoCleanWorktrees" />
        <SettingToggle id="projects.showTemporaryProjects" />
        <button
          className="btn"
          onClick={() => ask("清理不活跃且干净的托管工作树？", () => write("/worktrees/cleanup", "POST"))}
        >
          清理工作树 ({data?.worktrees.length ?? 0})
        </button>
        {notice}
      </SettingGroup>
      <SettingGroup title="本地项目">
        {error && <p role="alert">{error}</p>}
        <div className="settings-toolbar">
          <input placeholder="搜索项目" value={query} onChange={(e) => search(e.target.value)} />
          <button className="btn" onClick={reload}>
            刷新
          </button>
          <button className="btn" onClick={() => edit()}>
            注册项目
          </button>
        </div>
        <label className="setting-row">
          显示隐藏项目
          <input type="checkbox" checked={showHidden} onChange={(e) => toggleHidden(e.target.checked)} />
        </label>
        {data && !data.projects.filter((p) => p.visible || showHidden).length && (
          <p className="settings-empty">暂无已注册项目</p>
        )}
        {data?.projects
          .filter((p) => p.visible || showHidden)
          .map((p) => (
            <div key={p.id}>
              <button className="btn btn-ghost row-title-btn" onClick={() => edit(p)}>
                {p.name}
              </button>{" "}
              <small className="settings-mono">
                {p.path} {!p.exists && "· 目录不存在"}
              </small>
              <div className="setting-row">
                {(["isDefault", "visible", "trusted"] as const).map((key, i) => (
                  <label key={key}>
                    <input
                      type="checkbox"
                      checked={p[key]}
                      onChange={() => write("/" + p.id, "PUT", { [key]: !p[key] })}
                    />
                    {["默认", "可见", "信任"][i]}
                  </label>
                ))}
                <button className="btn" onClick={() => write("/" + p.id + "/move-top", "POST")}>
                  置顶
                </button>
                <button className="btn" onClick={() => write("/" + p.id + "/open", "POST")}>
                  打开目录
                </button>
                <button
                  className="btn"
                  onClick={() => ask("仅移除项目记录，保留磁盘文件？", () => write("/" + p.id, "DELETE"))}
                >
                  移除
                </button>
              </div>
            </div>
          ))}
      </SettingGroup>
      {!!data?.temporaryWorkspaces.length && (
        <SettingGroup title="临时项目">
          {data.temporaryWorkspaces.map((p) => (
            <button className="btn btn-ghost row-title-btn" key={p} onClick={() => edit({ path: p })}>
              {p}
            </button>
          ))}
        </SettingGroup>
      )}
    </>
  );
}
