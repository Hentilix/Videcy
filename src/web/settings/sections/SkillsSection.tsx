import { useState } from "react";
import { SettingToggle, SettingNumber, SettingGroup, resource, useResource, type SectionProps } from "../controls";
const base = "ext/local-skills/";
type Skill = { name: string; description: string; source: string; enabled: boolean; path: string; sourceText: string };
export function SkillsSection({ path, open, ask, submit, sessionId }: SectionProps) {
  const suffix = "?sessionId=" + encodeURIComponent(sessionId ?? "");
  const { data, error, reload } = useResource<{ skills: Skill[] }>(base + "list" + suffix);
  const queue=useResource<{drafts:{name:string;id:string;sourceText:string}[]}>(base+"drafts"+suffix);
  const configs = useResource<{ configs: Record<string, { dirs?: string[]; disabledSkills?: string[] }> }>("plugins");
  const config = configs.data?.configs["user:local-skills"] ?? {};
  const [q, search] = useState(""),
    [target, setTarget] = useState(""),
    [info, show] = useState(""),
    [detail, set] = useState<Skill>();
  const post = (action: string, body = {}) =>
    submit(async () => {
      const result = await resource<{ path?: string; synced?: string[] }>(base + action, {
        method: "POST",
        body: JSON.stringify({ sessionId, ...body }),
      });
      queue.reload();
      show(action.startsWith("drafts/")?"已处理草稿":result.path ?? result.synced?.join(", ") ?? "已删除");
      reload();
    });
  const save = (patch: object) =>
    submit(async () => {
      await resource("plugins/user%3Alocal-skills/config", {
        method: "PUT",
        body: JSON.stringify({ config: { ...config, ...patch } }),
      });
      configs.reload();
      reload();
    });
  if (path.length && detail)
    return (
      <SettingGroup title={detail.path}>
        <pre style={{ whiteSpace: "pre-wrap" }}>{detail.sourceText}</pre>
      </SettingGroup>
    );
  return (
    <>
      <SettingGroup title="技能提炼">
        <SettingToggle id="skills.extractionEnabled" />
        <SettingNumber id="skills.minToolCalls" min={3} max={20} step={1}/>
        <SettingToggle id="skills.autoSave" hint="直接写入工作区，同名技能仍保留为草稿"/>
        {queue.error && <p role="alert">{queue.error}</p>}
        {queue.data?.drafts.map(d=><details className="settings-details" key={d.id}><summary>{d.name}</summary>
          <pre className="settings-pre">{d.sourceText}</pre>
          <div className="settings-toolbar" style={{ marginTop: 8 }}>
            <button className="btn" onClick={()=>post("drafts/approve",{id:d.id})}>批准写入</button>
            <button className="btn" onClick={()=>ask("丢弃草稿？",()=>post("drafts/dismiss",{id:d.id}))}>丢弃</button>
          </div>
        </details>)}
      </SettingGroup>
      <SettingGroup title="技能目录">
        {(error || configs.error) && <p role="alert">{error || configs.error}</p>}
        <form
          key={JSON.stringify(config.dirs)}
          onSubmit={(e) => {
            e.preventDefault();
            save({
              dirs: (e.currentTarget.elements.namedItem("dirs") as HTMLTextAreaElement).value
                .split("\n")
                .map((s) => s.trim())
                .filter(Boolean),
            });
          }}
        >
          <label className="setting-row">
            外部目录 · 每行一个
            <textarea name="dirs" defaultValue={config.dirs?.join("\n")} />
          </label>
          <button className="btn">保存目录</button>
        </form>
        <button className="btn" onClick={() => post("open-folder")}>
          打开目录
        </button>
        <label className="setting-row">
          外部 CLI 技能目录
          <input value={target} placeholder="~/.agents/skills" onChange={(e) => setTarget(e.target.value)} />
        </label>
        <button
          className="btn"
          disabled={!target}
          onClick={() => ask("同步并覆盖目标中的同名 SKILL.md？", () => post("sync-external", { target }))}
        >
          同步工作区技能
        </button>
        {info}
      </SettingGroup>
      <div className="settings-toolbar">
        <input placeholder="搜索技能" value={q} onChange={(e) => search(e.target.value)} />
        <button
          className="btn"
          onClick={() => {
            reload();
            configs.reload();
          }}
        >
          刷新
        </button>
      </div>
      {["workspace", "external"].map((source) => {
        const list =
          data?.skills.filter(
            (s) => s.source === source && (s.name + " " + s.description).toLowerCase().includes(q.toLowerCase()),
          ) ?? [];
        return (
          <SettingGroup key={source} title={source === "workspace" ? "工作区" : "外部"}>
            {data && !list.length && <p className="settings-empty">暂无{source === "workspace" ? "工作区" : "外部"}技能</p>}
            {list.map((s) => (
              <div className="setting-row" key={s.name}>
                <button
                  className="btn btn-ghost row-title-btn"
                  onClick={() =>
                    submit(async () => {
                      set(await resource<Skill>(base + "detail" + suffix + "&name=" + encodeURIComponent(s.name)));
                      open(s.name);
                    })
                  }
                >
                  {s.name}
                </button>
                <small>{s.description}</small>
                <button
                  className="btn"
                  onClick={() =>
                    save({
                      disabledSkills: s.enabled
                        ? [...(config.disabledSkills ?? []), s.name]
                        : config.disabledSkills?.filter((n) => n !== s.name),
                    })
                  }
                >
                  {s.enabled ? "禁用" : "启用"}
                </button>
                {source === "workspace" && (
                  <button
                    className="btn"
                    onClick={() => ask("删除工作区技能 " + s.name + "？", () => post("delete", { name: s.name }))}
                  >
                    删除
                  </button>
                )}
              </div>
            ))}
          </SettingGroup>
        );
      })}
    </>
  );
}
