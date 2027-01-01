import { useState } from "react";
import type { PersonNote } from "../../../core/types";
import { SettingGroup, resource, useResource, type SectionProps } from "../controls";
const base = "ext/people-notes/";
export default function PeopleSection({ submit, ask }: SectionProps) {
  const [q, search] = useState(""),
    [draft, set] = useState<Partial<PersonNote>>();
  const { data, error, reload } = useResource<{ people: PersonNote[] }>(base + "list?q=" + encodeURIComponent(q));
  const save = (action: string, body: object) =>
    submit(async () => {
      await resource(base + action, { method: action === "update" ? "PUT" : "POST", body: JSON.stringify(body) });
      set(undefined);
      reload();
    });
  if (draft)
    return (
      <SettingGroup title={draft.id ? "编辑联系人" : "新建联系人"}>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void save(draft.id ? "update" : "create", draft);
          }}
        >
          {(
            [
              ["name", "姓名"],
              ["role", "角色"],
              ["notes", "笔记"],
              ["aliases", "别名（逗号分隔）"],
              ["tags", "标签（逗号分隔）"],
            ] as const
          ).map(([key, label]) => (
            <label className="setting-row" key={key}>
              {label}
              <input
                required={key === "name"}
                defaultValue={String(draft[key] ?? "")}
                onChange={(e) =>
                  set({
                    ...draft,
                    [key]: ["tags", "aliases"].includes(key)
                      ? e.target.value
                          .split(",")
                          .map((s) => s.trim())
                          .filter(Boolean)
                      : e.target.value,
                  })
                }
              />
            </label>
          ))}
          <label className="setting-row">
            渠道身份（每行 渠道=用户 ID）
            <textarea
              className="settings-mono"
              defaultValue={Object.entries(draft.identities ?? {})
                .map((pair) => pair.join("="))
                .join("\n")}
              onChange={(e) =>
                set({
                  ...draft,
                  identities: Object.fromEntries(
                    e.target.value
                      .split("\n")
                      .filter(Boolean)
                      .map((line) => [line.split("=")[0].trim(), line.split("=").slice(1).join("=").trim()]),
                  ),
                })
              }
            />
          </label>
          <button className="btn">保存</button>
          <button type="button" className="btn" onClick={() => set(undefined)}>
            取消
          </button>
        </form>
      </SettingGroup>
    );
  return (
    <SettingGroup title="本地联系人">
      {error && <p role="alert">{error}</p>}
      <div className="settings-toolbar">
        <input placeholder="搜索姓名、角色或渠道身份" value={q} onChange={(e) => search(e.target.value)} />
        <button className="btn" onClick={() => set({})}>
          新建联系人
        </button>
      </div>
      {data && !data.people.length && <p className="settings-empty">暂无联系人</p>}
      {data?.people.map((p) => (
        <div className="setting-row" key={p.id}>
          <button className="btn btn-ghost row-title-btn" onClick={() => set(p)}>
            {p.name} · {p.role}
          </button>
          <span>{p.notes}</span>
          <button
            className="btn"
            onClick={() => ask("删除联系人 " + p.name + "？", () => save("delete", { id: p.id }))}
          >
            删除
          </button>
        </div>
      ))}
    </SettingGroup>
  );
}
